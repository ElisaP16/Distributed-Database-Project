const CUST_CUTOFF = 485;

function shardForCustomer(customerId) {
  return Number(customerId) <= CUST_CUTOFF ? 2 : 3;
}

function formatDate(val) {
  if (!val) return '';
  if (typeof val === 'string') return val.replace('T', ' ').slice(0, 19);
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function normalizePayment(row) {
  return {
    payment_id: Number(row.payment_id),
    customer_id: Number(row.customer_id),
    amount: Number(row.amount),
    payment_date: formatDate(row.payment_date),
    staff_id: Number(row.staff_id)
  };
}

module.exports = {
  shardForCustomer,
  formatDate,
  normalizePayment
};
