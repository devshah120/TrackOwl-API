import TripOrder from '../models/TripOrder.js';
import BillingTrip from '../models/BillingTrip.js';
import Customer from '../models/Customer.js';
import Truck from '../models/Truck.js';
import Driver from '../models/Driver.js';
import Trip from '../models/Trip.js';
import Device from '../models/Device.js';
import { applyTotals } from './tripFinance.js';
import { createWithTripNumber } from './tripNumber.js';
import { validateVehicleAssignment, validateDriverAssignment } from './tripAssignment.js';
import { buildChecklist, cleanStop } from '../utils/tripOrderFields.js';
import { CARGO_UNITS, TERMINAL_STATUSES, TRIP_STATUS_LABELS } from '../utils/tripOrders.js';
import { billingPartyOf } from '../utils/billingParty.js';
import { auditCreate, auditUpdate, recordAudit } from '../utils/audit.js';

// Raises the operational trip (TripOrder) behind a new LR, and keeps it in step
// when the LR is edited.
//
// Why this exists
// ---------------
// The office enters a job once, on the LR form. Finance, the dashboard, the
// reports and the driver app all read TripOrder, so without this an LR's
// freight never reached any of them.
//
// The rules it holds to
// ---------------------
//   1. It never fails the LR. The paperwork is what the user asked to save; a
//      trip that could not be written comes back as a warning.
//
//   2. Only LRs saved since this was introduced get a trip (`autoTrip` on the
//      LR). Editing an older LR must not add revenue to a month already
//      reported.
//
//   3. An edit carries over only what actually changed on the LR, so work done
//      on the trip itself — expenses, extra revenue lines, a reassigned
//      vehicle — is left alone. On the money side it touches only the lines it
//      wrote, identified by `lrKey`.
//
//   4. Vehicles and drivers go through the same checks as an assignment made by
//      hand. A blocked one is left unassigned and reported, never overridden.
//
//   5. A closed or cancelled trip is locked, and one already on the road keeps
//      its vehicle, driver, route and load.

// Whether the vehicle is still in the yard, so the plan may still change. A trip
// on hold is judged by where it was held: it may be stopped halfway there.
const hasNotLeft = (trip) =>
  ['draft', 'planned', 'assigned', 'ready'].includes(
    trip.status === 'on_hold' ? trip.heldFrom || 'planned' : trip.status
  );

const KG_PER_UNIT = { kg: 1, quintal: 100, ton: 1000, tonne: 1000, tonnes: 1000 };

const str = (v) => String(v ?? '').trim();
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const iso = (d) => (d ? new Date(d).toISOString() : null);

// Plates are typed as "MH-01-AB-1234", "MH 01 AB 1234" or "MH01AB1234".
const plate = (v) => str(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
const digits = (v) => str(v).replace(/\D/g, '').slice(-10);
const same = (a, b) => str(a).toLowerCase() === str(b).toLowerCase();

const lrName = (lr) => (lr.lr ? `LR ${lr.lr}` : 'the LR');

// Place names arrive as "Mumbai, Maharashtra"; trip lists and invoices print
// the city on its own.
const asLocation = (place, typedName, party = {}) => {
  const name = str(place?.name) || str(typedName);
  return {
    name,
    city: name.split(',')[0].trim(),
    contactName: str(party.name),
    contactPhone: str(party.contact),
    lat: place?.lat ?? null,
    lng: place?.lng ?? null
  };
};

const asCargo = (goods = {}) => {
  const unit = goods.unit === 'Ton' ? 'Tonnes' : goods.unit;
  const perUnit = KG_PER_UNIT[str(goods.weightUnit).toLowerCase()] ?? 1;
  return {
    description: str(goods.description),
    quantity: Math.max(0, Number(goods.quantity) || 0),
    unit: CARGO_UNITS.includes(unit) ? unit : 'Boxes',
    weightKg: Math.max(0, (Number(goods.weight) || 0) * perUnit)
  };
};

// Everything the trip takes from an LR, grouped by what has to change together.
// Comparing two of these is how an edit finds what moved.
export const projectLr = (lr) => ({
  tripDate: iso(lr.date),
  schedule: { pickup: iso(lr.loadingDate), delivery: iso(lr.deliveryDate) },
  references: { lr: str(lr.lr), invoice: str(lr.invoiceNo), po: str(lr.references?.buyerOrderNo) },
  party: { name: str(lr.partyName), gst: billingPartyOf(lr).gst.toUpperCase() },
  route: {
    pickup: asLocation(lr.originPlace, lr.fromLocation, lr.consignor),
    destination: asLocation(lr.destinationPlace, lr.toLocation, lr.consignee),
    stops: (lr.stops || []).map((s) => asLocation(s))
  },
  cargo: asCargo(lr.goods),
  vehicle: plate(lr.truck),
  driver: {
    name: str(lr.driver?.name),
    mobile: digits(lr.driver?.mobile),
    license: str(lr.driver?.licenseNumber)
  },
  freight: money(lr.amount),
  lrCharges: money(lr.lrCharges),
  gstRate: Number(lr.gstRate) || 0
});

// The groups that differ between two projections. No `before` means a new LR,
// where everything is new.
export const changedGroups = (before, after) =>
  new Set(
    Object.keys(after).filter(
      (key) => !before || JSON.stringify(before[key]) !== JSON.stringify(after[key])
    )
  );

// Sets, adds or removes one of the revenue lines this module owns.
const writeLine = (trip, lrKey, line) => {
  const existing = trip.revenue.find((l) => l.lrKey === lrKey);
  if (!(line.amount > 0)) {
    if (existing) existing.deleteOne();
  } else if (existing) {
    existing.set(line);
  } else {
    trip.revenue.push({ ...line, lrKey });
  }
};

const lineAmount = (trip, lrKey) => trip.revenue.find((l) => l.lrKey === lrKey)?.amount || 0;

// Freight, LR charges and GST, on the same basis as the printed tax invoice
// (utils/documents.js): GST is charged on freight plus LR charges.
//
// GST is worked out from the lines on the trip rather than from the LR, so it
// stays right when the freight line was edited on the trip.
export const applyMoney = (trip, lr, changed) => {
  if (!['freight', 'lrCharges', 'gstRate'].some((k) => changed.has(k))) return;

  // Freight carries no description: the trip shows its category, and an invoice
  // raised from the trip fills in "Freight — <route>".
  if (changed.has('freight')) writeLine(trip, 'freight', { category: 'freight', amount: lr.freight });
  if (changed.has('lrCharges')) {
    writeLine(trip, 'lr_charges', { category: 'other', description: 'LR charges', amount: lr.lrCharges });
  }
  const taxable = lineAmount(trip, 'freight') + lineAmount(trip, 'lr_charges');
  writeLine(trip, 'gst', {
    category: 'tax',
    description: `GST ${lr.gstRate}%`,
    amount: money((taxable * lr.gstRate) / 100)
  });
};

// The customer master record for the LR's party, by name or GSTIN. Two
// customers that fit equally well count as no match: the wrong customer on a
// trip is worse than none.
const findCustomer = async (accountId, party) => {
  if (!party.name && !party.gst) return null;
  const customers = await Customer.find({ owner: accountId }).select('name legalName gstin status').lean();

  const byName = customers.filter((c) => party.name && (same(c.name, party.name) || same(c.legalName, party.name)));
  const byGst = customers.filter((c) => party.gst && same(c.gstin, party.gst));
  const byBoth = byName.filter((c) => byGst.includes(c));
  return [byBoth, byName, byGst].find((list) => list.length === 1)?.[0] || null;
};

const findTruck = async (accountId, vehicle) => {
  if (!vehicle) return null;
  const trucks = await Truck.find({ owner: accountId }).select('number').lean();
  return trucks.find((t) => plate(t.number) === vehicle) || null;
};

const findDriver = async (accountId, driver) => {
  if (!driver.name && !driver.mobile && !driver.license) return null;
  const drivers = await Driver.find({ owner: accountId }).select('name mobile licenseNumber').lean();

  const byMobile = drivers.filter((d) => driver.mobile && digits(d.mobile) === driver.mobile);
  const byLicense = drivers.filter((d) => driver.license && same(d.licenseNumber, driver.license));
  const byName = drivers.filter((d) => driver.name && same(d.name, driver.name));
  return [byMobile, byLicense, byName].find((list) => list.length === 1)?.[0] || null;
};

const setStatus = (trip, to, { req, reason }) => {
  const from = trip.isNew ? '' : trip.status;
  trip.status = to;
  trip.statusHistory.push({ from, to, by: req.user?._id || null, byName: req.user?.name || '', reason });
  trip.events.push({
    eventType: 'status_change',
    severity: to === 'cancelled' ? 'warning' : 'info',
    message: from
      ? `Status changed from ${TRIP_STATUS_LABELS[from]} to ${TRIP_STATUS_LABELS[to]} — ${reason}`
      : `Trip created as ${TRIP_STATUS_LABELS[to]} — ${reason}`,
    createdBy: req.user?._id || null
  });
};

const applyCustomer = async (trip, lr, { accountId, changed, warnings }) => {
  // Retried on later edits while the trip has none, so adding the party to the
  // customer list and re-saving the LR is enough to link them.
  if (!changed.has('party') && trip.customer) return;
  const customer = await findCustomer(accountId, lr.party);
  const usable = customer && customer.status !== 'Blacklisted';
  trip.customer = usable ? customer._id : null;
  if (usable || !changed.has('party')) return;
  warnings.push(
    customer
      ? `${customer.name} is blacklisted, so the trip was saved without a customer.`
      : `"${lr.party.name}" was not found in Customers, so the trip has no customer. Add them, then save the LR again.`
  );
};

// Puts the LR's vehicle and driver on the trip where the assignment rules allow
// it. Returns whether either one moved.
const applyAssignment = async (trip, lr, raw, { accountId, changed, warnings }) => {
  const before = `${trip.truck}|${trip.driver}`;
  const excludeTripId = trip.isNew ? null : trip._id;

  // A trip that has none is retried on any edit: the reason it was blocked (an
  // expired document, another trip) may have been cleared since.
  if (changed.has('vehicle') || !trip.truck) {
    trip.truck = null;
    trip.vehicleNumber = str(raw.truck);
    const match = await findTruck(accountId, lr.vehicle);
    const check = match
      ? await validateVehicleAssignment(match._id, { accountId, cargo: trip.cargo, excludeTripId })
      : null;
    if (check?.ok) {
      trip.truck = match._id;
      trip.vehicleNumber = check.detail.truck.number;
      if (!trip.start?.at) trip.start.odometer = check.detail.truck.odometer ?? null;
    } else if (changed.has('vehicle')) {
      warnings.push(
        `Vehicle ${str(raw.truck)} was not assigned to the trip: ${check ? check.blockers.join('; ') : 'it is not in your Vehicles list'}.`
      );
    }
  }

  if (changed.has('driver') || !trip.driver) {
    trip.driver = null;
    trip.driverName = lr.driver.name;
    const match = await findDriver(accountId, lr.driver);
    const check = match ? await validateDriverAssignment(match._id, { accountId, excludeTripId }) : null;
    if (check?.ok) {
      trip.driver = match._id;
      trip.driverName = check.detail.driver.name;
    } else if (changed.has('driver') && lr.driver.name) {
      warnings.push(
        `Driver ${lr.driver.name} was not assigned to the trip: ${check ? check.blockers.join('; ') : 'they are not in your Drivers list'}.`
      );
    }
  }

  return before !== `${trip.truck}|${trip.driver}`;
};

const applyRoute = (trip, lr) => {
  trip.pickup = lr.route.pickup;
  trip.destination = lr.route.destination;
  trip.stops = lr.route.stops.map((location, i) => cleanStop({ stopType: 'via', location }, i));
  trip.tripType = trip.stops.length ? 'multi_stop' : 'one_way';
};

// Writes every changed group onto the trip. Shared by create and edit, which
// differ only in what counts as changed.
const applyLr = async (trip, raw, { accountId, changed, warnings, canReplan }) => {
  const lr = projectLr(raw);

  if (changed.has('tripDate')) trip.tripDate = raw.date;
  if (changed.has('references')) {
    trip.consignment.lrNumber = lr.references.lr;
    trip.consignment.invoiceNumber = lr.references.invoice;
    trip.customerReferences.po = lr.references.po;
  }
  await applyCustomer(trip, lr, { accountId, changed, warnings });
  applyMoney(trip, lr, changed);
  applyTotals(trip);

  if (!canReplan) return false;

  if (changed.has('schedule')) {
    trip.pickupPlannedAt = raw.loadingDate || null;
    trip.destinationExpectedAt = raw.deliveryDate || null;
  }
  if (changed.has('route')) applyRoute(trip, lr);
  // Before the vehicle, whose capacity is checked against the load.
  if (changed.has('cargo')) trip.cargo = [lr.cargo];
  return applyAssignment(trip, lr, raw, { accountId, changed, warnings });
};

const linkToLr = (lr, trip) =>
  BillingTrip.updateOne({ _id: lr._id, owner: lr.owner }, { $set: { tripOrder: trip._id } });

const summary = (trip) => ({ _id: trip._id, tripNumber: trip.tripNumber, status: trip.status });

const createTrip = async (req, lr) => {
  const accountId = req.accountId;
  const warnings = [];

  const trip = new TripOrder({
    owner: accountId,
    billingTrip: lr._id,
    route: lr.tripRoute || null,
    createdBy: req.user?._id || null,
    checklist: buildChecklist([], [], req.user?._id || null)
  });

  await applyLr(trip, lr, { accountId, changed: changedGroups(null, projectLr(lr)), warnings, canReplan: true });

  // The planned distance was already worked out for the map route.
  if (lr.tripRoute) {
    const route = await Trip.findOne({ _id: lr.tripRoute, owner: accountId }).select('distanceKm durationMin').lean();
    trip.plannedKm = route?.distanceKm ?? null;
    trip.plannedMinutes = route?.durationMin ?? null;
  }

  // Never a draft: finance leaves drafts out, and an LR means the job is real.
  setStatus(trip, trip.truck && trip.driver ? 'assigned' : 'planned', { req, reason: `from ${lrName(lr)}` });

  await createWithTripNumber(accountId, (tripNumber) => {
    trip.tripNumber = tripNumber;
    return trip.save();
  });
  await linkToLr(lr, trip);

  await auditCreate(req, {
    entity: 'trip_order',
    doc: trip,
    label: trip.tripNumber,
    fields: ['tripNumber', 'tripDate', 'tripType', 'status', 'customer', 'vehicleNumber', 'driverName', 'pickup', 'destination', 'plannedKm'],
    summary: `Trip ${trip.tripNumber} created automatically from ${lrName(lr)}`
  });

  return { trip: summary(trip), warnings };
};

// Called after a new LR is saved.
export const createTripForLr = async (req, lr) => {
  try {
    return await createTrip(req, lr);
  } catch (error) {
    console.error('[lr-trip] create failed:', error.message);
    return {
      trip: null,
      warnings: ['The LR was saved, but its trip could not be created. Open the LR and save it again to retry.']
    };
  }
};

// Called after an LR is edited, with the record as it was and as it is now.
export const updateTripForLr = async (req, before, lr) => {
  const none = { trip: null, warnings: [] };
  if (!lr.autoTrip) return none; // an LR from before this feature

  try {
    const accountId = req.accountId;
    const trip = await TripOrder.findOne(
      lr.tripOrder ? { _id: lr.tripOrder, owner: accountId } : { billingTrip: lr._id, owner: accountId }
    );
    if (!trip) {
      // Linked once and gone now means somebody deleted the trip on purpose.
      // Never linked means creating it failed, and this is the retry.
      return lr.tripOrder ? none : await createTrip(req, lr);
    }
    if (!lr.tripOrder) await linkToLr(lr, trip);

    const changed = changedGroups(projectLr(before), projectLr(lr));

    if (TERMINAL_STATUSES.includes(trip.status)) {
      return {
        trip: summary(trip),
        warnings: changed.size
          ? [`Trip ${trip.tripNumber} is ${TRIP_STATUS_LABELS[trip.status].toLowerCase()}, so this change was made on the LR only.`]
          : []
      };
    }

    const warnings = [];
    const canReplan = hasNotLeft(trip);
    const previous = trip.toObject();

    const reassigned = await applyLr(trip, lr, { accountId, changed, warnings, canReplan });

    if (canReplan && changed.has('route')) {
      // The LR form does not re-plan the map route on an edit, so the distance
      // on file belongs to the old one.
      trip.plannedKm = null;
      trip.plannedMinutes = null;
    }
    if (!canReplan && ['schedule', 'route', 'cargo', 'vehicle', 'driver'].some((k) => changed.has(k))) {
      warnings.push(`Trip ${trip.tripNumber} has already left, so its vehicle, driver, route, dates and goods were not changed.`);
    }

    if (reassigned) {
      const ready = Boolean(trip.truck && trip.driver);
      if (ready && trip.status === 'planned') setStatus(trip, 'assigned', { req, reason: `${lrName(lr)} was edited` });
      if (!ready && ['assigned', 'ready'].includes(trip.status)) {
        setStatus(trip, 'planned', { req, reason: `${lrName(lr)} was edited` });
      }
    }

    if (trip.isModified()) {
      await trip.save();
      await auditUpdate(req, {
        entity: 'trip_order',
        before: previous,
        after: trip,
        fields: {
          tripDate: 1, status: 1, customer: 1, vehicleNumber: 1, driverName: 1, pickup: 1, destination: 1,
          pickupPlannedAt: 1, destinationExpectedAt: 1, 'consignment.lrNumber': 1, 'totals.revenue': 1
        },
        label: trip.tripNumber,
        summary: `Trip ${trip.tripNumber} updated from ${lrName(lr)}`
      });
    }

    return { trip: summary(trip), warnings };
  } catch (error) {
    console.error('[lr-trip] update failed:', error.message);
    return { trip: null, warnings: ['The LR was saved, but its trip could not be updated to match.'] };
  }
};

// Called after an LR is edited. Trip Routes follows a tracker, not a truck, so a
// new truck on the LR has to move the map route to its own. Covers every LR with
// a route, including those too old to have a trip. Returns warnings.
export const moveRouteForLr = async (req, before, lr) => {
  if (!lr.tripRoute || plate(before.truck) === plate(lr.truck)) return [];

  try {
    const owner = req.accountId;
    const route = await Trip.findOne({ _id: lr.tripRoute, owner }).select('device status origin.name destination.name');
    if (!route || route.status === 'cancelled' || String(route.device) === String(lr.device)) return [];
    if (route.status !== 'planned') {
      return ['This trip has already started on Trip Routes, so that page still shows the old truck.'];
    }

    const device = lr.device ? await Device.findOne({ _id: lr.device, owner }).select('_id') : null;
    if (!device) return [`${lr.truck} has no GPS tracker, so Trip Routes still shows the old truck.`];

    const previous = route.toObject();
    route.device = device._id;
    await route.save();
    await auditUpdate(req, {
      entity: 'trip',
      before: previous,
      after: route,
      fields: { device: 1 },
      label: `${route.origin.name} → ${route.destination.name}`,
      summary: `Map route moved from ${before.truck} to ${lr.truck} with ${lrName(lr)}`
    });
    return [];
  } catch (error) {
    console.error('[lr-trip] route move failed:', error.message);
    return ['The LR was saved, but Trip Routes still shows the old truck.'];
  }
};

// Called after an LR is deleted. A trip that never left and has no money spent
// on it is cancelled, which takes its freight back out of the figures; anything
// further along really happened, and is left for the office to decide on.
export const cancelTripForLr = async (req, lr) => {
  const none = { trip: null, warnings: [] };
  if (!lr.autoTrip) return none;

  try {
    const trip = await TripOrder.findOne({ billingTrip: lr._id, owner: req.accountId });
    if (!trip || TERMINAL_STATUSES.includes(trip.status)) return none;

    if (!hasNotLeft(trip) || trip.expenses.length || trip.driverMoney.length) {
      return {
        trip: summary(trip),
        warnings: [`Trip ${trip.tripNumber} was kept because it has already left or has expenses or driver payments on it. Its freight still counts in Finance.`]
      };
    }

    const from = trip.status;
    trip.heldFrom = null;
    setStatus(trip, 'cancelled', { req, reason: `${lrName(lr)} was deleted` });
    await trip.save();

    await recordAudit(req, {
      entity: 'trip_order',
      entityId: trip._id,
      action: 'update',
      entityLabel: trip.tripNumber,
      summary: `Trip ${trip.tripNumber} cancelled because ${lrName(lr)} was deleted`,
      changes: [{ field: 'status', label: 'Status', from: TRIP_STATUS_LABELS[from], to: TRIP_STATUS_LABELS.cancelled }]
    });

    return { trip: summary(trip), warnings: [] };
  } catch (error) {
    console.error('[lr-trip] cancel failed:', error.message);
    return { trip: null, warnings: ['The LR was deleted, but its trip could not be cancelled.'] };
  }
};
