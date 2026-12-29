// What is owed on an LR, and what has come in against it.
//
// The total is the one printed on its tax invoice (utils/documents.js): freight
// plus LR charges, plus GST on both.

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Under this the LR counts as settled, so a rounded-off payment still closes it.
export const SETTLED_WITHIN = 0.5;

export const summarisePayments = (lr = {}) => {
  const taxable = money(Number(lr.amount || 0) + Number(lr.lrCharges || 0));
  const gst = money((taxable * (Number(lr.gstRate) || 0)) / 100);
  const total = money(taxable + gst);
  const advance = money(lr.payment?.advance);
  const payments = lr.payments || [];

  // Marked Paid on the form, or before payments were stored one by one: settled
  // in full, with nothing itemised to add up.
  const received =
    lr.status === 'Paid' && !payments.length
      ? total
      : money(advance + payments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0));

  return { total, gst, advance, received, balance: Math.max(0, money(total - received)) };
};

// The status recorded payments add up to. Only for an LR whose payments are
// itemised; without any, the status is whatever was picked on the form.
export const statusFromPayments = (lr) => {
  // Left out so an LR already marked Paid is judged on its payments alone.
  const { received, balance } = summarisePayments({ ...lr, status: '' });
  if (balance <= SETTLED_WITHIN) return 'Paid';
  return received > 0 ? 'Partial' : 'Pending';
};
