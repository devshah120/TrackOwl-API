import Device from '../models/Device.js';
import Notification from '../models/Notification.js';
import { isConfigured as traccarConfigured, sendCustomCommand } from './traccarAdmin.js';

// Detects and repairs a tracker that is stuck replaying one batch of records.
//
// The failure: a Teltonika unit keeps a queue of unsent records and resends
// the oldest batch until the server acknowledges it. Occasionally a unit stops
// honouring the acknowledgement — it resends the same batch forever, every
// new record queues up behind it, and the map freezes on an old position while
// the unit still looks "online". Seen on an FMB920 in Nov 2026: 14 records
// from five days earlier resent every minute, 7,350 times.
//
// Detection: every packet forwarded by Traccar is checked for being a
// duplicate (routes/traccar.js). A run of consecutive duplicates with no new
// packet in between, lasting long enough, is a stuck unit. A healthy unit
// replaying its buffer after a reconnect produces a few duplicates and then
// new data, which resets the run.
//
// Repair, one step at a time, each only if the previous one did not help:
//   1. `deleterecords` — drop the stuck queue (those records are already
//      stored here; that is why they are duplicates).
//   2. `cpureset`      — restart the unit.
//   3. give up and tell the owner the unit needs hands-on attention.
// Commands go through Traccar's API and are queued for the unit's next
// connection. Any new packet resets everything and, if the owner was told
// about the problem, tells them it is fixed.

// How long a run of duplicates must last, and how many it must contain, before
// the unit counts as stuck.
const STUCK_AFTER_MS = 15 * 60 * 1000;
const STUCK_MIN_DUPLICATES = 100;

// How long to wait after each repair step before trying the next.
const STEP_WAIT_MS = 20 * 60 * 1000;

// After giving up, how long before trying the whole sequence again.
const RETRY_AFTER_GIVE_UP_MS = 12 * 60 * 60 * 1000;

// Free-text commands differ between makes; these are Teltonika's.
const REPAIR_COMMANDS = { teltonika: ['deleterecords', 'cpureset'] };

const subjectOf = (device) => device.name || device.uniqueId;

const notify = (device, doc) => {
  if (!device.owner) return Promise.resolve();
  return Notification.findOneAndUpdate(
    { owner: device.owner, dedupeKey: doc.dedupeKey },
    {
      $setOnInsert: {
        owner: device.owner,
        type: 'alert',
        category: 'device_health',
        vehicle: subjectOf(device),
        createdAt: new Date(),
        read: false,
        ...doc
      }
    },
    { upsert: true, setDefaultsOnInsert: true }
  ).catch((error) => {
    if (error.code !== 11000) console.error('[stuck-tracker] notification failed:', error.message);
  });
};

/**
 * Record one duplicate packet and, when the unit has been stuck long enough,
 * take the next repair step. Never throws — ingestion must not fail over this.
 */
export const noteDuplicate = async (deviceId) => {
  try {
    const now = new Date();
    const device = await Device.findOneAndUpdate(
      { _id: deviceId },
      { $inc: { 'stuck.duplicates': 1 }, $min: { 'stuck.since': now } },
      { new: true }
    ).lean();
    if (!device) return;

    const stuck = device.stuck || {};
    if ((stuck.duplicates || 0) < STUCK_MIN_DUPLICATES) return;
    if (now - new Date(stuck.since) < STUCK_AFTER_MS) return;

    const step = stuck.step || 0;
    const lastStepAt = stuck.stepAt ? new Date(stuck.stepAt).getTime() : 0;
    const commands = REPAIR_COMMANDS[device.reportedProtocol] || [];
    const canCommand = Boolean(device.traccarId && traccarConfigured());

    let nextStep = step;
    if (step === 0) nextStep = 1;
    else if (now - lastStepAt < STEP_WAIT_MS) return;
    else if (step <= commands.length && canCommand) nextStep = step + 1;
    else if (step <= commands.length) nextStep = commands.length + 1; // cannot command it: go straight to telling the owner
    else if (now - lastStepAt >= RETRY_AFTER_GIVE_UP_MS) nextStep = 1;
    else return;

    const command = commands[nextStep - 1];
    const willCommand = Boolean(command && canCommand);

    // Claim the step atomically: a stuck unit sends its whole batch at once,
    // and only one of those packets may act.
    const claimed = await Device.updateOne(
      { _id: device._id, 'stuck.step': stuck.step ?? null, 'stuck.stepAt': stuck.stepAt ?? null },
      // `attention` tells the UI nothing more is being tried. A unit with no
      // repair commands (a phone) reaches that on step 1, so `step` alone
      // cannot say it.
      { $set: { 'stuck.step': nextStep, 'stuck.stepAt': now, 'stuck.attention': !willCommand } }
    );
    if (claimed.modifiedCount !== 1) return;

    const subject = subjectOf(device);
    const lastFix = device.lastPosition?.fixTime ? new Date(device.lastPosition.fixTime) : null;
    const lastFixText = lastFix ? ` Its last real position is from ${lastFix.toISOString().slice(0, 16).replace('T', ' ')} UTC.` : '';

    // Step 1 always tells the owner what is going on, whether or not it can
    // also act on it.
    if (nextStep === 1) {
      await notify(device, {
        severity: 'warning',
        title: 'Tracker stuck',
        message: `${subject} is connected but keeps resending old data, so its position on the map is out of date.${lastFixText}${
          canCommand && commands.length ? ' TrackOwl is trying to fix it automatically.' : ''
        }`,
        dedupeKey: `stuck:${device._id}:${new Date(stuck.since).getTime()}`
      });
    }

    if (willCommand) {
      try {
        await sendCustomCommand(device.traccarId, command);
        console.warn(`[stuck-tracker] ${device.uniqueId} stuck — sent "${command}" (step ${nextStep})`);
      } catch (error) {
        console.error(`[stuck-tracker] ${device.uniqueId} "${command}" failed:`, error.message);
      }
      return;
    }

    // Out of automatic steps.
    console.warn(`[stuck-tracker] ${device.uniqueId} still stuck — needs attention`);
    await notify(device, {
      severity: 'critical',
      title: 'Tracker needs attention',
      message: `${subject} is still resending old data${canCommand && commands.length ? ' after an automatic reset' : ''}. ` +
        (device.deviceType === 'phone'
          ? 'Open the tracking app on the phone, check that location is switched on and allowed for the app, and restart it.'
          : 'Check it in person: give it a clear view of the sky, check its power, and update its firmware.'),
      dedupeKey: `stuck-giveup:${device._id}:${new Date(stuck.since).getTime()}`
    });
  } catch (error) {
    console.error('[stuck-tracker] check failed:', error.message);
  }
};

/**
 * A new (non-duplicate) packet arrived: the unit is not stuck. Clears the run
 * and, if the owner had been told it was stuck, tells them it recovered.
 * `before` is the device as it was before this packet.
 */
export const noteFreshPacket = async (before) => {
  try {
    const stuck = before?.stuck;
    if (!stuck?.duplicates && !stuck?.step) return;
    await Device.updateOne({ _id: before._id }, { $unset: { stuck: '' } });
    if (stuck.step) {
      await notify(before, {
        severity: 'info',
        title: 'Tracker recovered',
        message: `${subjectOf(before)} is sending new data again.`,
        dedupeKey: `stuck-ok:${before._id}:${new Date(stuck.since).getTime()}`
      });
    }
  } catch (error) {
    console.error('[stuck-tracker] reset failed:', error.message);
  }
};
