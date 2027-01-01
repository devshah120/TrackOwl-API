import express from 'express';
import BillingTrip from '../models/BillingTrip.js';
import Notification from '../models/Notification.js';
import User from '../models/User.js';
import { protect, requirePermission } from '../middleware/auth.js';
import { auditCreate, auditUpdate, auditDelete, recordAudit } from '../utils/audit.js';
import { RECEIPT_MODES } from '../models/Invoice.js';
import { BILL_TO, billingPartyOf } from '../utils/billingParty.js';
import { summarisePayments, statusFromPayments, SETTLED_WITHIN } from '../utils/lrPayments.js';
import { streamPdf } from '../utils/pdf.js';
import { drawTaxInvoice, drawGoodsDeclaration } from '../utils/documents.js';
import { drawLorryReceipts } from '../utils/lrDocuments.js';
import { profileForDocuments } from '../utils/company.js';
import { createTripForLr, updateTripForLr, cancelTripForLr, moveRouteForLr } from '../services/lrTripSync.js';

const router = express.Router();

const ownedBy = (req) => ({ owner: req.accountId });

const str = (v) => String(v ?? '').trim();
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// Nested blocks are rebuilt wholesale rather than merged key-by-key, so a PUT
// that omits a sub-field clears it — matching how the edit form submits the
// whole party/goods block at once.
const partyFields = (p = {}) => ({
  name: str(p.name),
  gst: str(p.gst),
  address: str(p.address),
  contact: str(p.contact)
});

// A { name, lat, lng } picked on the map. Returns null for anything that isn't
// a usable coordinate, so a half-filled place can never be stored and later
// drawn as a point in the sea. Mirrors cleanPlace() in routes/trips.js.
const cleanPlace = (place) => {
  if (!place || typeof place !== 'object') return null;
  const name = str(place.name);
  const lat = Number(place.lat);
  const lng = Number(place.lng);
  if (!name || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { name, lat, lng };
};

// An ObjectId reference sent by the client, or null to clear it. Anything
// malformed is treated as "not provided" rather than throwing a cast error
// that would fail the whole save.
const objectId = (v) => (/^[a-f\d]{24}$/i.test(String(v ?? '')) ? String(v) : null);

const buildBillingFields = (body) => {
  const fields = {};
  if (body.truck !== undefined) fields.truck = str(body.truck);
  if (body.lr !== undefined) fields.lr = str(body.lr);
  if (body.bill !== undefined) fields.bill = str(body.bill);
  if (body.partyName !== undefined) fields.partyName = str(body.partyName);
  if (body.status !== undefined) fields.status = body.status;
  if (body.amount !== undefined) fields.amount = Number(body.amount);
  if (body.date !== undefined) fields.date = body.date;
  if (body.documents && typeof body.documents === 'object') {
    fields.documents = {
      tax: Boolean(body.documents.tax),
      lr: Boolean(body.documents.lr),
      goods: Boolean(body.documents.goods)
    };
  }

  if (body.fromLocation !== undefined) fields.fromLocation = str(body.fromLocation);
  if (body.toLocation !== undefined) fields.toLocation = str(body.toLocation);

  // Map-picked coordinates behind From/To. Sent as null by a caller that has
  // cleared the pin, which unsets the field rather than leaving a stale point.
  if (body.originPlace !== undefined) {
    fields.originPlace = cleanPlace(body.originPlace) || undefined;
  }
  if (body.destinationPlace !== undefined) {
    fields.destinationPlace = cleanPlace(body.destinationPlace) || undefined;
  }
  // Intermediate stops between originPlace and destinationPlace, in travel
  // order. Same drop-bad-entries behaviour as cleanPlace above.
  if (body.stops !== undefined) {
    const cleaned = Array.isArray(body.stops) ? body.stops.map(cleanPlace).filter(Boolean) : [];
    fields.stops = cleaned.length ? cleaned : undefined;
  }
  if (body.tripRoute !== undefined) fields.tripRoute = objectId(body.tripRoute);
  if (body.device !== undefined) fields.device = objectId(body.device);
  if (body.invoiceNo !== undefined) fields.invoiceNo = str(body.invoiceNo);
  if (body.gstPayableBy !== undefined) fields.gstPayableBy = body.gstPayableBy;
  if (body.lrCharges !== undefined) fields.lrCharges = num(body.lrCharges);
  if (body.gstRate !== undefined) fields.gstRate = num(body.gstRate);
  if (body.references && typeof body.references === 'object') {
    const r = body.references;
    fields.references = {
      deliveryNote: str(r.deliveryNote),
      paymentTerms: str(r.paymentTerms),
      supplierRef: str(r.supplierRef),
      otherRef: str(r.otherRef),
      buyerOrderNo: str(r.buyerOrderNo),
      buyerOrderDate: str(r.buyerOrderDate),
      despatchDocNo: str(r.despatchDocNo),
      deliveryNoteDate: str(r.deliveryNoteDate),
      despatchedThrough: str(r.despatchedThrough),
      destination: str(r.destination),
      termsOfDelivery: str(r.termsOfDelivery)
    };
  }
  if (body.loadingDate !== undefined) fields.loadingDate = body.loadingDate || undefined;
  if (body.deliveryDate !== undefined) fields.deliveryDate = body.deliveryDate || undefined;

  if (body.consignor && typeof body.consignor === 'object') {
    fields.consignor = partyFields(body.consignor);
  }
  if (body.consignee && typeof body.consignee === 'object') {
    fields.consignee = partyFields(body.consignee);
  }
  if (BILL_TO.includes(body.billTo)) fields.billTo = body.billTo;
  if (body.billingParty && typeof body.billingParty === 'object') {
    fields.billingParty = partyFields(body.billingParty);
  }
  if (body.goods && typeof body.goods === 'object') {
    fields.goods = {
      description: str(body.goods.description),
      quantity: num(body.goods.quantity),
      unit: str(body.goods.unit),
      weight: num(body.goods.weight),
      weightUnit: str(body.goods.weightUnit) || 'Kg',
      declaredValue: num(body.goods.declaredValue),
      freightRate: num(body.goods.freightRate)
    };
  }
  if (body.driver && typeof body.driver === 'object') {
    fields.driver = {
      name: str(body.driver.name),
      mobile: str(body.driver.mobile),
      licenseNumber: str(body.driver.licenseNumber)
    };
  }
  if (body.payment && typeof body.payment === 'object') {
    fields.payment = {
      method: str(body.payment.method),
      advance: num(body.payment.advance),
      balance: num(body.payment.balance),
      notes: str(body.payment.notes)
    };
  }

  return fields;
};

// An LR as the screens get it, with what is owed worked out here rather than in
// the browser.
const withSummary = (lr) => {
  const plain = lr.toObject ? lr.toObject() : lr;
  return { ...plain, paymentSummary: summarisePayments(plain) };
};

// GET /api/billing-trips — the caller's billing trips, newest first.
router.get('/', protect, requirePermission('billing', 'read'), async (req, res) => {
  try {
    const billingTrips = await BillingTrip.find(ownedBy(req)).sort({ date: -1 });
    res.json({ success: true, billingTrips: billingTrips.map(withSummary) });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to fetch billing trips' });
  }
});

// How a billing trip names itself in the trail. The LR number is what the
// paperwork is filed under, so it leads where there is one; otherwise the party
// and vehicle identify it.
const billingLabel = (t) =>
  t?.lr ? `LR ${t.lr}` : `${t?.partyName || 'Unknown party'} (${t?.truck || '—'})`;

// How payments were recorded before they had their own endpoint: the amount
// received, sent as `amount`, which overwrote the freight. A browser tab left
// open across the update still sends this.
const isOldPaymentRequest = (fields) => Object.keys(fields).sort().join() === 'amount,status';

const notifyPaid = (req, lr) =>
  Notification.create({
    owner: req.accountId,
    type: 'event',
    title: 'Trip Completed',
    message: `Payment recorded for ${lr.partyName} (${lr.truck}) — ₹${summarisePayments(lr).total.toLocaleString('en-IN')}`,
    vehicle: lr.truck
  }).catch((err) => console.error('[billing] notification failed:', err.message));

// POST /api/billing-trips — create a billing trip for the caller, and the
// operational trip behind it when the plan includes Trip Management.
router.post('/', protect, requirePermission('billing', 'create'), async (req, res) => {
  try {
    const fields = buildBillingFields(req.body || {});
    if (fields.billTo) fields.partyName = billingPartyOf(fields).name;
    if (!fields.truck || !fields.partyName || !fields.date || !Number.isFinite(fields.amount)) {
      return res.status(400).json({ success: false, error: 'Truck, party name, date, and amount are required' });
    }

    const autoTrip = !req.subscription || Boolean(req.subscription.modules?.includes('trip_management'));
    const billingTrip = await BillingTrip.create({ ...fields, autoTrip, owner: req.accountId });

    Notification.create({
      owner: req.accountId,
      type: 'event',
      title: 'Trip Added',
      message: `Trip for ${billingTrip.partyName} (${billingTrip.truck}) added — ₹${billingTrip.amount.toLocaleString()}`,
      vehicle: billingTrip.truck
    }).catch((err) => console.error('[billing] notification failed:', err.message));

    await auditCreate(req, {
      entity: 'billing_trip',
      doc: billingTrip,
      label: billingLabel(billingTrip)
    });

    const { trip, warnings } = autoTrip
      ? await createTripForLr(req, billingTrip)
      : { trip: null, warnings: [] };

    res.status(201).json({ success: true, billingTrip: withSummary(billingTrip), trip, warnings });
  } catch (error) {
    console.error('[billing] create failed:', error.message);
    res.status(500).json({ success: false, error: 'Failed to create billing trip' });
  }
});

// PUT /api/billing-trips/:id — edit the LR. Payments have their own endpoints below.
router.put('/:id', protect, requirePermission('billing', 'update'), async (req, res) => {
  try {
    const fields = buildBillingFields(req.body || {});
    if (isOldPaymentRequest(fields)) {
      return res.status(409).json({
        success: false,
        error: 'This page is out of date. Refresh it, then record the payment again.'
      });
    }
    // The whole record, not just the status: this read is both the paid-transition
    // check and the "before" side of the audit diff.
    const before = await BillingTrip.findOne({ _id: req.params.id, ...ownedBy(req) });
    if (!before) return res.status(404).json({ success: false, error: 'Billing trip not found' });

    // Renaming the party that pays, or changing which one does, renames `partyName`.
    const edited = { ...before.toObject(), ...fields };
    if (edited.billTo) fields.partyName = billingPartyOf(edited).name;

    // Recorded payments outrank the status picked on the form, and a changed
    // freight can settle or reopen the LR.
    if (before.payments.length) {
      fields.status = statusFromPayments({ ...before.toObject(), ...fields });
    }

    const billingTrip = await BillingTrip.findOneAndUpdate(
      { _id: req.params.id, ...ownedBy(req) },
      { $set: fields },
      { new: true, runValidators: true }
    );

    if (fields.status === 'Paid' && before.status !== 'Paid') notifyPaid(req, billingTrip);

    await auditUpdate(req, {
      entity: 'billing_trip',
      before,
      after: billingTrip,
      fields,
      label: billingLabel(billingTrip)
    });

    const { trip, warnings } = await updateTripForLr(req, before, billingTrip);
    warnings.push(...(await moveRouteForLr(req, before, billingTrip)));

    res.json({ success: true, billingTrip: withSummary(billingTrip), trip, warnings });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to update billing trip' });
  }
});

// POST /api/billing-trips/:id/payments — record money received. Never touches
// the freight, so neither the printed documents nor the linked trip change.
router.post('/:id/payments', protect, requirePermission('billing', 'update'), async (req, res) => {
  try {
    const lr = objectId(req.params.id) && (await BillingTrip.findOne({ _id: req.params.id, ...ownedBy(req) }));
    if (!lr) return res.status(404).json({ success: false, error: 'LR not found' });

    const body = req.body || {};
    const amount = Math.round(num(body.amount) * 100) / 100;
    if (!(amount > 0)) return res.status(400).json({ success: false, error: 'Enter an amount greater than zero' });

    const date = body.date ? new Date(body.date) : new Date();
    if (Number.isNaN(date.getTime())) return res.status(400).json({ success: false, error: 'Enter a valid payment date' });

    const { balance } = summarisePayments(lr);
    if (balance <= SETTLED_WITHIN) {
      return res.status(409).json({ success: false, error: 'This LR is already fully paid' });
    }
    if (amount > balance + SETTLED_WITHIN) {
      return res.status(400).json({ success: false, error: `₹${amount} is more than the ₹${balance} still due on this LR` });
    }

    // The same amount twice within two minutes is usually a double click.
    const twin = lr.payments.find((p) => p.amount === amount && Date.now() - new Date(p.createdAt).getTime() < 2 * 60 * 1000);
    if (twin && !body.confirmDuplicate) {
      return res.status(409).json({
        success: false,
        duplicate: true,
        error: `A payment of ₹${amount} was just recorded. Submit again only if this is a second payment.`
      });
    }

    const previousStatus = lr.status;
    lr.payments.push({
      date,
      amount,
      mode: RECEIPT_MODES.includes(body.mode) ? body.mode : 'Cash',
      createdBy: req.user._id,
      createdByName: req.user.name || ''
    });
    lr.status = statusFromPayments(lr.toObject());
    await lr.save();

    const updated = withSummary(lr);
    if (lr.status === 'Paid' && previousStatus !== 'Paid') notifyPaid(req, lr);

    await recordAudit(req, {
      entity: 'billing_trip',
      entityId: lr._id,
      entityLabel: billingLabel(lr),
      action: 'update',
      summary: `Payment of ₹${amount} received on ${billingLabel(lr)} — balance ₹${updated.paymentSummary.balance}`,
      changes: [
        { field: 'payments', label: 'Payment', from: null, to: amount },
        { field: 'balance', label: 'Balance', from: balance, to: updated.paymentSummary.balance }
      ]
    });

    res.status(201).json({ success: true, billingTrip: updated });
  } catch (error) {
    console.error('[billing] payment failed:', error.message);
    res.status(500).json({ success: false, error: 'Failed to record payment' });
  }
});

// DELETE /api/billing-trips/:id/payments/:paymentId — remove one entered by mistake.
router.delete('/:id/payments/:paymentId', protect, requirePermission('billing', 'update'), async (req, res) => {
  try {
    const lr = objectId(req.params.id) && (await BillingTrip.findOne({ _id: req.params.id, ...ownedBy(req) }));
    if (!lr) return res.status(404).json({ success: false, error: 'LR not found' });
    const payment = lr.payments.id(req.params.paymentId);
    if (!payment) return res.status(404).json({ success: false, error: 'Payment not found' });

    const { amount } = payment;
    payment.deleteOne();
    lr.status = statusFromPayments(lr.toObject());
    await lr.save();

    await recordAudit(req, {
      entity: 'billing_trip',
      entityId: lr._id,
      entityLabel: billingLabel(lr),
      action: 'update',
      summary: `Payment of ₹${amount} removed from ${billingLabel(lr)}`,
      changes: [{ field: 'payments', label: 'Payment', from: amount, to: null }]
    });

    res.json({ success: true, billingTrip: withSummary(lr) });
  } catch (error) {
    console.error('[billing] payment delete failed:', error.message);
    res.status(500).json({ success: false, error: 'Failed to remove payment' });
  }
});

// GET /api/billing-trips/:id/documents/:kind.pdf — render one of the three
// documents for a trip. Auth rides in the query string rather than a header
// because the browser navigates to this URL directly to trigger the download.
const DOCUMENTS = {
  lr: { draw: drawLorryReceipts, prefix: 'Lorry-Receipt', pdf: { autoFirstPage: false } },
  invoice: { draw: drawTaxInvoice, prefix: 'Tax-Invoice' },
  goods: { draw: drawGoodsDeclaration, prefix: 'Goods-Declaration' }
};

router.get('/:id/documents/:kind', protect, requirePermission('billing', 'read'), async (req, res) => {
  const kind = String(req.params.kind).replace(/\.pdf$/, '');
  const document = DOCUMENTS[kind];
  if (!document) {
    return res.status(404).json({ success: false, error: 'Unknown document type' });
  }

  try {
    const trip = await BillingTrip.findOne({ _id: req.params.id, ...ownedBy(req) });
    if (!trip) return res.status(404).json({ success: false, error: 'Billing trip not found' });

    // Company details come from the Company master where one is set up,
    // falling back to the User profile for accounts that have not filled it in.
    // Resolved from the account owner, so a staff seat prints the same document.
    const accountOwner = (await User.findById(req.accountId)) || req.user;
    const profile = await profileForDocuments(accountOwner);

    // Slashes in an LR number would break the Content-Disposition filename.
    const ref = String(trip.lr || trip.bill || trip._id).replace(/[^\w.-]+/g, '-');
    streamPdf(res, `${document.prefix}-${ref}.pdf`, (doc) => {
      document.draw(doc, trip.toObject(), profile);
    }, document.pdf);
  } catch (error) {
    console.error('[billing] document render failed:', error.message);
    // A failure mid-stream cannot be turned into JSON — headers are already out.
    if (res.headersSent) return res.end();
    res.status(500).json({ success: false, error: 'Failed to generate document' });
  }
});

// DELETE /api/billing-trips/:id — remove one of the caller's billing trips.
//
// Refused while it has payments: they count in the cash flow, so deleting the LR
// would quietly change past months. The check is part of the delete itself, so a
// payment recorded at the same moment cannot be lost.
router.delete('/:id', protect, requirePermission('billing', 'delete'), async (req, res) => {
  try {
    const billingTrip = await BillingTrip.findOneAndDelete({
      _id: req.params.id,
      ...ownedBy(req),
      'payments.0': { $exists: false }
    });
    if (!billingTrip) {
      const kept = await BillingTrip.findOne({ _id: req.params.id, ...ownedBy(req) });
      if (!kept) return res.status(404).json({ success: false, error: 'Billing trip not found' });
      return res.status(409).json({
        success: false,
        error: `${billingLabel(kept)} has payments recorded, so it cannot be deleted. Remove them first with the ₹ button, then delete it.`
      });
    }

    await auditDelete(req, {
      entity: 'billing_trip',
      doc: billingTrip,
      label: billingLabel(billingTrip)
    });

    const { trip, warnings } = await cancelTripForLr(req, billingTrip);

    res.json({ success: true, message: 'Billing trip removed', trip, warnings });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to delete billing trip' });
  }
});

export default router;
