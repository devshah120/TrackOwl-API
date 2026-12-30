// Who pays for an LR. `billTo` names the party; its details stay where they are
// (consignor, consignee) unless it is some other company, which has its own
// `billingParty` block. `partyName` always holds the payer's name: the trips
// list and Finance read it.
export const BILL_TO = ['Consignor', 'Consignee', 'Other'];

const str = (v) => String(v ?? '').trim();
const same = (a, b) => str(a).toLowerCase() === str(b).toLowerCase();

// LRs saved before `billTo` existed were billed to the consignee, unless the
// party named on them is the consignor.
export const billToOf = (lr) =>
  lr.billTo ||
  (same(lr.partyName, lr.consignor?.name) && !same(lr.partyName, lr.consignee?.name) ? 'Consignor' : 'Consignee');

export const billingPartyOf = (lr) => {
  const party = { Consignor: lr.consignor, Consignee: lr.consignee, Other: lr.billingParty }[billToOf(lr)];
  return {
    name: str(party?.name) || str(lr.partyName),
    gst: str(party?.gst),
    address: str(party?.address),
    contact: str(party?.contact)
  };
};
