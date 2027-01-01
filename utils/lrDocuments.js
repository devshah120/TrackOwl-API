import { tickBox, signatureMark, INR, fmtDate } from './pdf.js';
import { drawLorryReceipt, qtyOf, weightOf } from './documents.js';
import { billToOf, billingPartyOf } from './billingParty.js';

// The Lorry Receipt in the format and number of copies the company picked in
// Settings → LR Format. Each layout below reproduces a printed LR book, so a
// box the app has no data for (S.O. No., LC No., Hamali...) is still drawn and
// left blank to be filled in by hand.

const A4 = { w: 595, h: 842 };

// ---------------------------------------------------------------------------
// Drawing helpers
// ---------------------------------------------------------------------------

// Writes `text` inside a w×h area, shrinking it until it fits and cutting it
// with an ellipsis only once it is at its smallest. `single` keeps it to one
// line. Anything falsy prints nothing, so callers can write `value && label`.
const put = (doc, text, x, y, w, h, opts = {}) => {
  const value = String(text || '').trim();
  if (!value) return;
  const {
    font = 'Helvetica', size = 8, min = 5, align = 'left', valign = 'center',
    color = '#000', underline = false, single = false
  } = opts;

  doc.font(font);
  let s = size;
  const fits = () => {
    doc.fontSize(s);
    return single
      ? doc.widthOfString(value) <= w
      : doc.heightOfString(value, { width: w }) <= h;
  };
  while (!fits() && s - 0.25 >= min) s -= 0.25;

  const line = doc.currentLineHeight(true);
  const height = single ? line : Math.min(doc.heightOfString(value, { width: w }), h);
  const top = valign === 'top' ? y : y + Math.max((h - height) / 2, 0);
  doc.fillColor(color).text(value, x, top, {
    width: w + 0.5, height: height + 0.5, align, underline, ellipsis: true
  });
  doc.fillColor('#000');
};

const rect = (doc, x, y, w, h, { fill, stroke = '#000', line = 0.8 } = {}) => {
  doc.lineWidth(line).rect(x, y, w, h);
  if (fill) doc.fillAndStroke(fill, stroke);
  else doc.stroke(stroke);
  doc.fillColor('#000');
};

const rule = (doc, x1, y1, x2, y2, { stroke = '#000', line = 0.8 } = {}) =>
  doc.lineWidth(line).moveTo(x1, y1).lineTo(x2, y2).stroke(stroke);

const logoMark = (doc, user, x, y, w, h) => {
  const base64 = user.logo?.split(',')[1];
  if (!base64) return;
  try {
    doc.image(Buffer.from(base64, 'base64'), x, y, { fit: [w, h], align: 'center', valign: 'center' });
  } catch {
    // A corrupt logo must not take the whole document down.
  }
};

// ---------------------------------------------------------------------------
// What the boxes hold
// ---------------------------------------------------------------------------

const MASS_UNITS = /^(kgs?|tons?|tonnes?|quintals?)$/i;

const fieldsOf = (trip, user) => {
  const settings = user.lr || {};
  const showFreight = settings.showFreight !== false;
  const money = (n) => (showFreight && Number(n) ? INR(n) : '');

  // The form's quantity is either a package count ("40 Boxes") or the load
  // itself ("24 Ton"); only the first is a number of articles.
  const byMass = MASS_UNITS.test(trip.goods?.unit || '');
  const freight = Number(trip.amount) || 0;
  const lrCharges = Number(trip.lrCharges) || 0;
  const advance = Number(trip.payment?.advance) || 0;
  const party = (p, fallbackName) => ({
    name: p?.name || fallbackName || '', address: p?.address || '', gst: p?.gst || ''
  });

  return {
    settings,
    showFreight,
    money,
    articles: byMass ? '' : qtyOf(trip),
    packages: byMass ? '' : trip.goods?.quantity || '',
    packing: byMass ? '' : trip.goods?.quantity ? trip.goods.unit : '',
    weight: weightOf(trip) || (byMass ? qtyOf(trip) : ''),
    rate: money(trip.goods?.freightRate),
    freight,
    lrCharges,
    advance,
    // An advance is taken off the last line, which then says what it is.
    totalLabel: showFreight && advance ? 'Balance' : 'Total',
    advanceText: money(advance) && `(-) ${money(advance)}`,
    consignor: party(trip.consignor),
    consignee: party(trip.consignee, trip.partyName),
    invoiceNo: trip.invoiceNo || trip.bill || '',
    address: [user.address, user.city].filter(Boolean).join(', '),
    phones: user.phones?.length ? user.phones : [user.mobile].filter(Boolean)
  };
};

// ---------------------------------------------------------------------------
// Boxed — grey headed goods consignment note, half a page tall, so two copies
// share one A4 sheet.
// ---------------------------------------------------------------------------
const BOXED_W = 547;
const BOXED_H = 378;

const drawBoxed = (doc, trip, user, copy, y0) => {
  const f = fieldsOf(trip, user);
  const x0 = (A4.w - BOXED_W) / 2;
  const grey = '#d6d6d6';
  const bold = 'Helvetica-Bold';

  // Column edges.
  const right = x0 + BOXED_W;
  const side = x0 + 432; // the narrow column down the right
  const toX = x0 + 402; // the "TO" strip
  const cellAt = (x, y, x2, h, text, opts = {}) => {
    rect(doc, x, y, x2 - x, h, { fill: opts.fill });
    put(doc, text, x + 4, y + 2, x2 - x - 8, h - 4, { font: bold, size: 7.5, ...opts });
  };

  // Copy name.
  let y = y0;
  cellAt(x0, y, right, 17, copy || 'CONSIGNEE / DRIVER / CONSIGNOR / RECORD COPY',
    { fill: grey, align: 'right', size: 7.5, single: true });
  y += 17;

  // Company, beside the driver block.
  rect(doc, x0, y, toX - x0, 30, { fill: '#7d7d7d' });
  const logoW = user.logo ? 34 : 0;
  if (logoW) logoMark(doc, user, x0 + 4, y + 2, logoW - 4, 26);
  const nameW = f.settings.tagline ? 220 - logoW : toX - x0 - logoW - 12;
  put(doc, user.company || 'Transport Company', x0 + 6 + logoW, y + 3, nameW, 24,
    { font: bold, size: 18, min: 9, color: '#fff' });
  put(doc, f.settings.tagline && `(${f.settings.tagline})`, x0 + 234, y + 3, toX - x0 - 240, 24,
    { font: bold, size: 8.5, align: 'center' });
  rect(doc, x0, y + 30, toX - x0, 21, { fill: grey });
  put(doc, [f.address && `H/O Address : ${f.address}`, f.phones.length && `Mobile : ${f.phones.join(', ')}`]
    .filter(Boolean).join('\n'), x0 + 4, y + 31, toX - x0 - 8, 19, { font: bold, size: 7, color: '#1f3f66' });

  rect(doc, toX, y, right - toX, 51);
  [['Driver Name:', trip.driver?.name], ['Phone:', trip.driver?.mobile], ['Licence no.:', trip.driver?.licenseNumber]]
    .forEach(([label, value], i) => {
      const ly = y + 3 + i * 15.5;
      put(doc, label, toX + 5, ly, 50, 13, { font: bold, size: 6.5, single: true });
      put(doc, value, toX + 55, ly, right - toX - 60, 13, { size: 7.5, single: true });
      rule(doc, toX + 5, ly + 13.5, right - 5, ly + 13.5, { line: 0.5 });
    });
  y += 51;

  // Registration numbers.
  cellAt(x0, y, x0 + 110, 20, user.panNumber && `PAN NO. ${user.panNumber}`, { fill: grey, single: true });
  cellAt(x0 + 110, y, x0 + 270, 20, f.settings.transporterId && `Transporter Id : ${f.settings.transporterId}`,
    { fill: grey, align: 'center', single: true });
  cellAt(x0 + 270, y, toX, 20, user.gstNumber && `GSTIN: ${user.gstNumber}`,
    { fill: grey, align: 'center', single: true });
  cellAt(toX, y, right, 20, `Date:  ${fmtDate(trip.date)}`, { size: 8, single: true });
  y += 20;

  rect(doc, x0, y, BOXED_W, 17);
  put(doc, `Invoice No.  ${f.invoiceNo}`, x0 + 4, y + 2, 300, 13, { font: bold, size: 9, single: true });
  put(doc, 'E-Way Bill No.', x0 + 325, y + 2, 75, 13, { font: bold, size: 9, single: true });
  y += 17;

  // Consignor, consignee, and the note's own number on the right.
  const partyH = 42;
  [['CONSIGNOR', f.consignor], ['CONSIGNEE', f.consignee]].forEach(([label, p], i) => {
    const py = y + i * partyH;
    cellAt(x0, py, x0 + 108, partyH, label, { fill: grey, size: 9.5, underline: true, single: true });
    rect(doc, x0 + 108, py, toX - x0 - 108, partyH);
    const px = x0 + 114;
    const pw = toX - px - 6;
    put(doc, p.name, px, py + 2, pw, 13, { font: bold, size: 9, align: 'center', single: true });
    put(doc, p.address, px, py + 15, pw, 14, { size: 6.5, align: 'center' });
    put(doc, `GSTIN: ${p.gst || '-'}`, px, py + 29, pw, 11, { size: 8, align: 'center', single: true });
  });
  rect(doc, toX, y, side - toX, partyH * 2, { fill: grey });
  const midX = (toX + side) / 2;
  const midY = y + partyH;
  put(doc, 'TO', toX, midY - 8, side - toX, 16, { font: bold, size: 12, align: 'center', single: true });
  [midY - 28, midY + 12].forEach((ay) => {
    doc.lineWidth(2.5).moveTo(midX, ay).lineTo(midX, ay + 10).stroke('#4a7ebb');
    doc.polygon([midX - 5, ay + 9], [midX + 5, ay + 9], [midX, ay + 17]).fill('#4a7ebb');
  });
  doc.fillColor('#000');

  let sy = y;
  const sideCell = (h, text, opts = {}) => {
    cellAt(side, sy, right, h, text, { align: 'center', ...opts });
    sy += h;
  };
  sideCell(26, 'GOODS CONSIGNMENT NOTE', { size: 8 });
  sideCell(14, 'G.C. No.', { underline: true, single: true });
  sideCell(23, trip.lr, { size: 11, single: true });
  sideCell(21, 'Vehicle No.', { underline: true, single: true });
  y += partyH * 2;

  // Goods and freight.
  const c = [x0, x0 + 55, x0 + 197, x0 + 268, x0 + 334, side];
  const headH = 25;
  cellAt(c[0], y, c[1], headH, 'No. Of Articles', { size: 7, align: 'center' });
  cellAt(c[1], y, c[2], headH, 'Nature Of Goods Said To Contain', { size: 7, align: 'center' });
  cellAt(c[2], y, c[3], headH, 'Quantity', { size: 7, align: 'center' });
  cellAt(c[3], y, c[4], headH, `Rate Per ${trip.goods?.unit || 'Kg'}`, { size: 7, align: 'center', single: true });
  cellAt(c[4], y, c[5], headH, 'FREIGHT', { size: 8, align: 'center', underline: true });
  sideCell(headH, trip.truck, { size: 9, single: true });
  y += headH;

  const rowH = 21;
  const rows = [
    [f.rate, f.money(f.freight)],
    ['Advance', f.advanceText],
    ['L.R. Charge', f.money(f.lrCharges)],
    ['Hamali', ''],
    [f.totalLabel, f.money(f.freight + f.lrCharges - f.advance)]
  ];
  const bodyH = rowH * 4;
  cellAt(c[0], y, c[1], bodyH, f.articles, { align: 'center' });
  cellAt(c[1], y, c[2], bodyH, trip.goods?.description, { size: 8.5 });
  cellAt(c[2], y, c[3], bodyH, f.weight, { align: 'center' });
  // With the amounts hidden, a strip beside them says who is billed.
  const amountEnd = f.showFreight ? c[5] : c[5] - 30;
  rows.forEach(([label, value], i) => {
    cellAt(c[3], y + i * rowH, c[4], rowH, label, { size: 7, align: 'center', single: true });
    cellAt(c[4], y + i * rowH, amountEnd, rowH, value, { size: 8, align: 'center', single: true });
  });
  if (!f.showFreight) {
    rect(doc, amountEnd, y, c[5] - amountEnd, rowH * 5);
    const cx = (amountEnd + c[5]) / 2;
    const cy = y + rowH * 2.5;
    doc.save().rotate(90, { origin: [cx, cy] });
    put(doc, 'T. B. B.', cx - 45, cy - 8, 90, 16, { font: bold, size: 12, align: 'center', single: true });
    doc.restore();
  }
  cellAt(c[0], y + bodyH, c[2], rowH, 'LC No:', { single: true });
  cellAt(c[2], y + bodyH, c[3], rowH, 'LC Date:', { size: 7, single: true });

  // GST payer, then the signature down to the foot of the note.
  const foot = y0 + BOXED_H;
  rect(doc, side, y, right - side, 58);
  put(doc, 'G.S.T. Payable By.', side + 4, y + 2, right - side - 8, 11, { font: bold, size: 7, align: 'center', single: true });
  ['Consignor', 'Consignee', 'Transporter'].forEach((who, i) => {
    const ty = y + 15 + i * 14;
    put(doc, who, side + 16, ty, 56, 10, { font: bold, size: 7, single: true });
    tickBox(doc, side + 80, ty, 9, trip.gstPayableBy === who);
  });
  rect(doc, side, y + 58, right - side, foot - y - 58);
  signatureMark(doc, user, side, y + 60, right - side, foot - y - 80);
  put(doc, `For, ${user.company || ''}`, side + 4, foot - 18, right - side - 8, 14,
    { font: bold, size: 9, min: 6, align: 'center' });

  y += rowH * 5;
  const placeH = (foot - y) / 2;
  cellAt(x0, y, c[3], placeH, `LOADING FROM: ${trip.fromLocation || ''}`, {});
  cellAt(x0, y + placeH, c[3], placeH, `DELIVERY AT: ${trip.toLocation || ''}`, {});
  rect(doc, c[3], y, side - c[3], foot - y);
  put(doc, 'Declaration:', c[3] + 4, y + 2, 100, 9, { font: bold, size: 7, single: true });
  put(doc, f.settings.terms ||
    '1) We are not liable for any losses due to accident of any kind.\n' +
    '2) Insurance of goods is under the scope of consignor/consignee.\n' +
    '3) Consignor/consignee is liable for consequences arising out of incorrect declaration of goods.',
  c[3] + 4, y + 11, side - c[3] - 8, foot - y - 13, { size: 6, min: 3.5, valign: 'top' });

  rect(doc, x0, y0, BOXED_W, BOXED_H, { line: 1.4 });
};

// ---------------------------------------------------------------------------
// Ruled — consignment note with underlined fields and the full list of charges.
// ---------------------------------------------------------------------------
const drawRuled = (doc, trip, user, copy) => {
  const f = fieldsOf(trip, user);
  const bold = 'Helvetica-Bold';
  const x = 38;
  const w = A4.w - x * 2;
  const right = x + w;

  put(doc, user.panNumber && `PAN NO : ${user.panNumber}`, x, 20, 160, 12, { font: bold, size: 7.5, single: true });
  put(doc, user.gstNumber && `GST NO : ${user.gstNumber}`, x, 33, 160, 12, { font: bold, size: 7.5, single: true });
  put(doc, f.settings.hsnCode && `HSN CODE-${f.settings.hsnCode}`, right - 160, 20, 160, 12,
    { font: bold, size: 7.5, align: 'right', single: true });
  if (f.settings.jurisdiction) {
    put(doc, `Subject to ${f.settings.jurisdiction} Jurisdiction`, x + 165, 20, w - 330, 12,
      { font: bold, size: 7.5, align: 'center', single: true });
    rule(doc, A4.w / 2 - 76, 32, A4.w / 2 + 76, 32, { line: 0.5 });
  }
  put(doc, copy, x + 165, 34, w - 330, 12, { font: bold, size: 9, align: 'center', single: true });

  logoMark(doc, user, x, 50, 62, 58);
  const nameX = user.logo ? x + 66 : x;
  const nameW = w - (nameX - x) * 2;
  put(doc, user.company || 'Transport Company', nameX, 47, nameW, 22,
    { font: bold, size: 17, min: 10, align: 'center', color: '#0072ce', single: true });
  put(doc, f.settings.tagline, nameX, 68, nameW, 11, { size: 8, align: 'center', single: true });
  put(doc, f.address, nameX, 79, nameW, 20, { font: bold, size: 9, align: 'center' });
  put(doc, f.phones.length && `Mob :- ${f.phones.join(', ')}`, nameX, 100, nameW, 13,
    { font: bold, size: 9, align: 'center', single: true });

  rule(doc, x, 116, right, 116, { line: 0.5 });
  put(doc, 'CONSIGNMENT NOTE', x, 117, w, 12, { font: bold, size: 9, align: 'center', single: true });
  rule(doc, x, 130, right, 130, { line: 0.5 });

  // "Label: value" over a ruled line.
  const field = (label, value, fx, fy, labelW, end, opts = {}) => {
    put(doc, label, fx, fy, labelW, 13, { font: bold, size: 8.5, single: true });
    put(doc, value, fx + labelW + 2, fy, end - fx - labelW - 4, 13, { font: bold, size: 8.5, single: true, ...opts });
    rule(doc, fx + labelW, fy + 14, end, fy + 14, { line: 0.5 });
  };
  field('C.N. NO.', trip.lr, x, 133, 42, x + 196);
  // A place picked on the map is a whole address, so these two may take two lines.
  field('From :', trip.fromLocation, x, 149, 34, x + 196, { single: false });
  field('Truck No.:', trip.truck, x, 165, 48, x + 196);
  rule(doc, x + 212, 134, x + 334, 134, { line: 0.5 });
  put(doc, "AT OWNER'S RISK", x + 212, 135, 122, 14, { font: bold, size: 9.5, align: 'center', single: true });
  rule(doc, x + 212, 149, x + 334, 149, { line: 0.5 });
  field('Invoice No. :', f.invoiceNo, x + 200, 165, 58, x + 352);
  field('Date :', fmtDate(trip.date), x + 356, 133, 32, right, { align: 'center' });
  field('To :', trip.toLocation, x + 356, 149, 24, right, { align: 'center', single: false });
  field('S.O. No.:', '', x + 356, 165, 42, right);

  const partyLines = (label, p, py) => {
    put(doc, label, x, py, 56, 13, { font: bold, size: 8.5, single: true });
    [p.name, p.address, p.gst && `GSTIN: ${p.gst}`].forEach((value, i) => {
      put(doc, value, x + 60, py + i * 15, w - 60, 13, { size: 9, min: 6, single: true });
      rule(doc, x + 58, py + i * 15 + 14, right, py + i * 15 + 14, { line: 0.5 });
    });
  };
  partyLines('Consignor', f.consignor, 184);
  partyLines('Consignee', f.consignee, 229);
  field('Delivery At', trip.references?.destination || trip.toLocation, x, 274, 58, right,
    { font: 'Helvetica', size: 9 });

  // Goods table with the charges down the right.
  const top = 296;
  const c = [x, x + 48, x + 223, x + 297, x + 369, x + 427, right];
  const cellAt = (cx, cy, cx2, h, text, opts = {}) => {
    rect(doc, cx, cy, cx2 - cx, h);
    put(doc, text, cx + 4, cy + 2, cx2 - cx - 8, h - 4, { font: bold, size: 8, align: 'center', ...opts });
  };
  cellAt(c[0], top, c[1], 32, 'No. Of Articles', { size: 7 });
  cellAt(c[1], top, c[2], 32, 'PARTICULARS', { size: 8.5 });
  cellAt(c[2], top, c[4], 16, 'Weight');
  cellAt(c[2], top + 16, c[3], 16, 'Actual');
  cellAt(c[3], top + 16, c[4], 16, 'Charged');
  cellAt(c[4], top, c[5], 32, 'RATE', { size: 8.5 });
  cellAt(c[5], top, c[6], 16, 'Freight');
  cellAt(c[5], top + 16, c[6], 16, 'Rs.');

  const body = top + 32;
  cellAt(c[2], body, c[3], 28, f.weight, { single: true });
  cellAt(c[3], body, c[4], 28, '');
  cellAt(c[4], body, c[5], 28, f.rate, { size: 7.5, single: true });
  cellAt(c[5], body, c[6], 28, f.showFreight ? f.money(f.freight) : 'TBB', { single: true });

  const payer = billToOf(trip) === 'Other' ? billingPartyOf(trip).name : billToOf(trip);
  const charges = [
    ['Gross Freight', f.money(f.freight)],
    ['Crane Charge'],
    ['RTO Charge'],
    ['Weighment'],
    ['Extra KM Run'],
    ['L.R. / Other Charge', f.money(f.lrCharges)],
    ['Detention Charge'],
    ['Crossing'],
    ['Rate Difference']
  ];
  const rowH = 12.5;
  let y = body + 28;
  charges.forEach(([label, value]) => {
    cellAt(c[2], y, c[5], rowH, label, { size: 7.5, align: 'left', single: true });
    cellAt(c[5], y, c[6], rowH, value, { size: 8, align: 'right', single: true });
    y += rowH;
  });
  cellAt(c[2], y, c[5], 14, `Payable by :  ${payer}`, { size: 7.5, align: 'left', single: true });
  cellAt(c[5], y, c[6], 14, '');
  y += 14;
  cellAt(c[2], y, c[5], 14, 'Total :', { size: 8, align: 'right', single: true });
  cellAt(c[5], y, c[6], 14, f.money(f.freight + f.lrCharges), { size: 8.5, align: 'right', single: true });
  y += 14;

  rect(doc, c[0], body, c[1] - c[0], y - body);
  put(doc, f.articles, c[0] + 3, body + 4, c[1] - c[0] - 6, 30, { font: bold, size: 8, align: 'center', valign: 'top' });
  rect(doc, c[1], body, c[2] - c[1], y - body);
  put(doc, trip.goods?.description, c[1] + 4, body + 4, c[2] - c[1] - 8, y - body - 30,
    { font: bold, size: 8.5, align: 'center', valign: 'top' });
  put(doc, copy, c[1] + 4, y - 22, c[2] - c[1] - 8, 16, { font: bold, size: 9, single: true });
  rect(doc, c[0], top, w, y - top, { line: 1.3 });

  // Terms and signature.
  const footH = 124;
  rect(doc, x, y, w, footH, { line: 1.3 });
  put(doc, 'IMPORTANT :', x + 6, y + 5, 80, 11, { font: bold, size: 8.5, single: true });
  rule(doc, x + 4, y + 18, x + 88, y + 18, { line: 0.5 });
  put(doc, f.settings.terms ||
    "1) Goods carried on owner's risk and as per terms & conditions given overleaf.\n" +
    '2) We are not responsible for leakage and damage of oil & liquid articles.\n' +
    '3) Contents not checked. Contents not weighed.\n' +
    '4) This is a computer generated copy.',
  x + 6, y + 23, 362, footH - 27, { size: 8, min: 5, valign: 'top' });
  put(doc, `For, ${user.company || ''}`, x + 374, y + 5, w - 380, 18,
    { font: bold, size: 9.5, min: 6.5, align: 'center' });
  signatureMark(doc, user, x + 374, y + 24, w - 380, footH - 46);
  put(doc, user.signature?.signatoryName, x + 374, y + footH - 27, w - 380, 10, { size: 7.5, align: 'center', single: true });
  put(doc, '( Authorised Signatory )', x + 374, y + footH - 17, w - 380, 12,
    { font: 'Helvetica-Oblique', size: 8, align: 'center', single: true });
};

// ---------------------------------------------------------------------------
// Landscape — red consignment note, one copy to a landscape A4 page.
// ---------------------------------------------------------------------------
const RED = '#c8202f';
const TINT = '#f6d9dc';

const drawLandscape = (doc, trip, user, copy) => {
  const f = fieldsOf(trip, user);
  const bold = 'Helvetica-Bold';
  const x = 24;
  const y0 = 24;
  const w = A4.h - x * 2;
  const h = A4.w - y0 * 2;
  const right = x + w;
  const box = (bx, by, bw, bh, opts) => rect(doc, bx, by, bw, bh, { stroke: RED, ...opts });
  const line = (x1, y1, x2, y2) => rule(doc, x1, y1, x2, y2, { stroke: RED, line: 0.7 });
  // Printed wording is red; what the trip fills in is black.
  const red = (text, tx, ty, tw, th, opts) => put(doc, text, tx, ty, tw, th, { color: RED, ...opts });

  // Header.
  red(user.panNumber && `PAN No. ${user.panNumber}`, x + 8, y0 + 6, 200, 13, { font: bold, size: 10, single: true });
  red(f.settings.jurisdiction && `Subject to ${f.settings.jurisdiction} jurisdiction`, x + 220, y0 + 6, w - 440, 13,
    { size: 9, align: 'center', underline: true, single: true });
  red(f.phones.map((p) => `M. : ${p}`).join('\n'), right - 158, y0 + 6, 150, 26,
    { font: bold, size: 10, align: 'right', valign: 'top' });
  logoMark(doc, user, x + 12, y0 + 24, 96, 76);
  red(user.company || 'Transport Company', x + 116, y0 + 24, w - 232, 38,
    { font: 'Times-Bold', size: 34, min: 16, align: 'center', single: true });
  if (f.settings.tagline) {
    box(x + 130, y0 + 64, w - 260, 20, { fill: RED });
    put(doc, f.settings.tagline.toUpperCase(), x + 136, y0 + 66, w - 272, 16,
      { font: bold, size: 14, align: 'center', color: '#fff', single: true });
  }
  red([f.address, user.email && `Email : ${user.email}`].filter(Boolean).join('   '),
    x + 116, y0 + 87, w - 232, 14, { font: bold, size: 9.5, align: 'center', single: true });

  // Caution and note number | copy and insurance | notice.
  const r2 = y0 + 106;
  const midX = x + 232;
  const sideX = x + 520;
  const sideW = right - sideX - 8;
  box(x + 8, r2, 216, 50);
  red('CAUTION', x + 12, r2 + 2, 208, 11, { size: 8.5, align: 'center', single: true });
  red("This consignment will not be detained, diverted or re-booked without the Consignee Bank's written " +
    'permission. Will be delivered at the destination.', x + 12, r2 + 13, 208, 35, { size: 8 });
  red('Address of Delivery office :', x + 12, r2 + 53, 208, 12, { font: bold, size: 8.5, single: true });
  box(x + 8, r2 + 88, 216, 44);
  red('Consignment Note No.', x + 12, r2 + 91, 100, 18, { font: bold, size: 8.5, single: true });
  put(doc, trip.lr, x + 114, r2 + 91, 106, 18, { font: bold, size: 14, min: 7, single: true });
  red('Date :', x + 12, r2 + 111, 30, 16, { font: bold, size: 8.5, single: true });
  put(doc, fmtDate(trip.date), x + 46, r2 + 111, 170, 16, { size: 11, align: 'center', single: true });
  line(x + 44, r2 + 128, x + 220, r2 + 128);

  box(midX, r2, 280, 18);
  red(copy || 'CONSIGNMENT NOTE', midX + 4, r2 + 2, 272, 14, { font: bold, size: 11, align: 'center', single: true });
  box(midX, r2 + 18, 280, 18);
  red("AT OWNER'S RISK", midX + 4, r2 + 20, 272, 14, { font: 'Times-Bold', size: 13, align: 'center', single: true });
  box(midX, r2 + 36, 280, 96);
  red('INSURANCE', midX + 4, r2 + 38, 272, 13, { font: bold, size: 11, align: 'center', single: true });
  red('The Customer has stated that :-', midX + 8, r2 + 52, 264, 11, { size: 8.5, single: true });
  ['He has not insured the consignment OR', 'He has insured the consignment'].forEach((text, i) => {
    doc.rect(midX + 10, r2 + 66 + i * 12, 5, 5).fill(RED);
    red(text, midX + 24, r2 + 63 + i * 12, 240, 11, { size: 8.5, single: true });
  });
  red('Company :', midX + 24, r2 + 88, 60, 11, { size: 8.5, single: true });
  line(midX + 72, r2 + 99, midX + 272, r2 + 99);
  ['Policy No. :', 'Amount :'].forEach((label, i) => {
    const ly = r2 + 101 + i * 14;
    red(label, midX + 24, ly, 50, 11, { size: 8.5, single: true });
    line(midX + 74, ly + 11, midX + 158, ly + 11);
    red('Date :', midX + 164, ly, 28, 11, { size: 8.5, single: true });
    line(midX + 194, ly + 11, midX + 272, ly + 11);
  });

  box(sideX, r2, sideW, 106);
  red('NOTICE', sideX + 4, r2 + 2, sideW - 8, 13, { font: bold, size: 10, align: 'center', single: true });
  red('The consignment covered by this set of Special Lorry Receipt Form shall be stored at the destination ' +
    'under the control of the Transport Operator and shall under no circumstances be delivered to anyone ' +
    'without the written authority of the Consignee Bank or its order, endorsed on the Consignee Copy or on ' +
    'a separate Letter of Authority.', sideX + 6, r2 + 16, sideW - 12, 87, { size: 9 });
  [['Truck No. :', trip.truck], ['From :', trip.fromLocation], ['To :', trip.toLocation]].forEach(([label, value], i) => {
    const by = r2 + 110 + i * 27;
    box(sideX, by, sideW, 24);
    red(label, sideX + 5, by + 2, 50, 20, { font: bold, size: 9, single: true });
    put(doc, value, sideX + 58, by + 2, sideW - 64, 20, { size: 11, min: 6.5 });
  });

  // Parties: name on the first line, address on the second.
  [["Consignor's Name & Address", f.consignor, 110], ["Consignee's / Bank's Name & Address", f.consignee, 148]]
    .forEach(([label, p, labelW], i) => {
      const py = r2 + 136 + i * 31;
      red(label, x + 10, py, labelW, 13, { size: 8.5, single: true });
      put(doc, p.name, x + 14 + labelW, py, sideX - x - 24 - labelW, 14, { size: 11, min: 7, single: true });
      line(x + 12 + labelW, py + 14, sideX - 8, py + 14);
      put(doc, p.address, x + 12, py + 16, sideX - x - 22, 12, { size: 9, min: 6, single: true });
      line(x + 10, py + 28.5, sideX - 8, py + 28.5);
    });

  // Goods table.
  const top = r2 + 202;
  const c = [x + 8, x + 66, x + 132, x + 352, x + 414, x + 478, x + 542, x + 622, x + 738, right - 8];
  const headH = 30;
  const head = (i, j, hy, hh, text) => {
    box(c[i], hy, c[j] - c[i], hh, { fill: TINT });
    red(text, c[i] + 2, hy + 1, c[j] - c[i] - 4, hh - 2, { font: bold, size: 8.5, align: 'center' });
  };
  head(0, 1, top, headH, 'Packages');
  head(1, 2, top, headH, 'Method of Packing');
  head(2, 3, top, headH, 'Description (Said to contain)');
  head(3, 4, top, headH, 'Private Marks');
  head(4, 6, top, 15, 'Weight');
  head(4, 5, top + 15, 15, 'Actual');
  head(5, 6, top + 15, 15, 'Charged');
  head(6, 7, top, headH, 'RATE');
  box(c[7], top, c[9] - c[7], headH, { fill: TINT });
  red('Amount Pay / Paid', c[7] + 2, top + 1, c[9] - c[7] - 4, 14, { font: bold, size: 8.5, align: 'center', single: true });
  red('Rs.', c[7] + 2, top + 15, c[8] - c[7] - 4, 14, { font: bold, size: 8.5, align: 'center', single: true });
  red('Ps.', c[8] + 2, top + 15, c[9] - c[8] - 4, 14, { font: bold, size: 8.5, align: 'center', single: true });

  const body = top + headH;
  const rowH = 20;
  const bodyH = rowH * 7;
  const end = body + bodyH;
  const gst = (f.freight + f.lrCharges) * (Number(trip.gstRate) || 0) / 100;
  const amounts = [
    ['', f.showFreight ? f.freight : 0],
    ['Hamali', 0],
    ['Sur. Ch.', 0],
    ['L.R. / St. Ch.', f.lrCharges],
    ['GST', gst],
    ['Advance', f.advance, '(-) '],
    [f.totalLabel, f.freight + f.lrCharges + gst - f.advance]
  ];
  box(c[6], body, c[7] - c[6], bodyH);
  put(doc, f.rate, c[6] + 4, body + 2, c[7] - c[6] - 8, rowH - 4, { size: 9, align: 'right', single: true });
  amounts.forEach(([label, value, sign = ''], i) => {
    const ry = body + i * rowH;
    box(c[7], ry, c[8] - c[7], rowH);
    box(c[8], ry, c[9] - c[8], rowH);
    red(label, c[6] + 4, ry + 2, c[7] - c[6] - 8, rowH - 4, { font: bold, size: 8.5, align: 'right', single: true });
    const [rupees, paise] = f.money(value).split('.');
    put(doc, rupees && sign + rupees, c[7] + 4, ry + 2, c[8] - c[7] - 8, rowH - 4, { size: 10, align: 'right', single: true });
    put(doc, paise, c[8] + 2, ry + 2, c[9] - c[8] - 4, rowH - 4, { size: 10, align: 'center', single: true });
  });
  if (!f.showFreight) {
    put(doc, 'TBB', c[7] + 4, body + 2, c[8] - c[7] - 8, rowH - 4, { font: bold, size: 10, align: 'center', single: true });
  }

  // Packages over the GST payer.
  const gstTop = body + 72;
  box(c[0], body, c[1] - c[0], gstTop - body);
  put(doc, f.packages, c[0] + 3, body + 4, c[1] - c[0] - 6, 20, { size: 11, align: 'center', single: true });
  box(c[1], body, c[2] - c[1], gstTop - body);
  put(doc, f.packing, c[1] + 3, body + 4, c[2] - c[1] - 6, 20, { size: 11, align: 'center', single: true });
  const payH = (end - gstTop) / 4;
  box(c[0], gstTop, c[2] - c[0], payH);
  red('GST Paid By :', c[0] + 4, gstTop + 1, c[2] - c[0] - 8, payH - 2, { font: bold, size: 9, align: 'center', single: true });
  ['Consignee', 'Consignor', 'Transporter'].forEach((who, i) => {
    const ry = gstTop + payH * (i + 1);
    box(c[0], ry, 78, payH);
    box(c[0] + 78, ry, c[2] - c[0] - 78, payH);
    red(who, c[0] + 4, ry + 1, 70, payH - 2, { size: 9, single: true });
    put(doc, trip.gstPayableBy === who && 'X', c[0] + 78, ry + 1, c[2] - c[0] - 78, payH - 2,
      { font: bold, size: 11, align: 'center', single: true });
  });

  // Description over the paying party's GSTIN.
  const partyTop = end - 24;
  box(c[2], body, c[3] - c[2], partyTop - body);
  put(doc, [trip.goods?.description, f.invoiceNo && `Invoice No. : ${f.invoiceNo}`].filter(Boolean).join('\n\n'),
    c[2] + 8, body + 6, c[3] - c[2] - 16, partyTop - body - 12, { size: 11, min: 6.5, valign: 'top' });
  box(c[3], body, c[4] - c[3], partyTop - body);
  box(c[2], partyTop, c[4] - c[2], 24);
  red('PARTY GST NO. :', c[2] + 6, partyTop + 2, 84, 20, { font: bold, size: 9, single: true });
  put(doc, billingPartyOf(trip).gst, c[2] + 94, partyTop + 2, c[4] - c[2] - 100, 20, { size: 11, single: true });

  // Weight over the money receipt.
  const receiptTop = end - 52;
  box(c[4], body, c[5] - c[4], receiptTop - body);
  put(doc, f.weight, c[4] + 3, body + 4, c[5] - c[4] - 6, 20, { size: 11, min: 7, align: 'center', single: true });
  box(c[5], body, c[6] - c[5], receiptTop - body);
  box(c[4], receiptTop, c[6] - c[4], 52);
  red('Money Receipt', c[4] + 4, receiptTop + 2, c[6] - c[4] - 8, 13, { size: 9, align: 'center', single: true });
  ['No.', 'Date'].forEach((label, i) => {
    const ly = receiptTop + 17 + i * 16;
    red(label, c[4] + 5, ly, 24, 13, { size: 9, single: true });
    line(c[4] + 30, ly + 13, c[6] - 6, ly + 13);
  });

  // Foot.
  const signX = right - 250;
  red('Value', x + 10, end + 5, 34, 13, { size: 9, single: true });
  put(doc, trip.goods?.declaredValue ? `Rs. ${INR(trip.goods.declaredValue)}` : '', x + 46, end + 5, 200, 13,
    { size: 10, single: true });
  const foot = y0 + h;
  red(f.settings.terms || 'Company is not responsible for breaking, shortage & illegal goods.',
    x + 10, end + 20, signX - x - 20, foot - end - 24, { size: 9, min: 5, valign: 'top' });
  signatureMark(doc, user, signX, end + 2, 242, foot - end - 18);
  red(`For, ${user.company || ''}`, signX, foot - 17, 242, 14, { font: bold, size: 10, min: 7, align: 'right', single: true });

  box(x, y0, w, h, { line: 1.3 });
};

// ---------------------------------------------------------------------------

// Draws every copy, adding its own pages: the document must be created with
// `autoFirstPage: false`.
export const drawLorryReceipts = (doc, trip, user) => {
  const { format, copies } = user.lr || {};
  const labels = copies?.length ? copies : [''];
  const page = { size: 'A4', margin: 0 };

  if (format === 'boxed') {
    const gap = 26;
    const top = (A4.h - BOXED_H * 2 - gap) / 2;
    labels.forEach((label, i) => {
      if (i % 2 === 0) doc.addPage(page);
      drawBoxed(doc, trip, user, label, top + (i % 2) * (BOXED_H + gap));
    });
    return;
  }

  labels.forEach((label) => {
    if (format === 'landscape') {
      doc.addPage({ ...page, layout: 'landscape' });
      drawLandscape(doc, trip, user, label);
    } else if (format === 'ruled') {
      doc.addPage(page);
      drawRuled(doc, trip, user, label);
    } else {
      doc.addPage(page);
      drawLorryReceipt(doc, trip, user);
      put(doc, label, A4.w - 318, 6, 300, 11, { font: 'Helvetica-Bold', size: 8, align: 'right', single: true });
    }
  });
};
