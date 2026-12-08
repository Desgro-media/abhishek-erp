/* Which service (department) a client payment is for.
   An invoice can carry several services (Web, Performance Marketing, …), one line each. Each payment is tagged with the
   service it was paid for (InvoicePayment.dept) and then counts in full for that department's revenue and targets.
   Payments recorded before tagging existed (dept null), or tagged with a service the invoice no longer has, are split
   across the invoice's services by line amount — the old rule — so past months don't move. */
type Item = { dept: string; amount: unknown };
type Pay = { amount: unknown; dept?: string | null };
const n = (v: unknown) => Number(v) || 0;

/** The services on an invoice, in line order, each once. */
export const invoiceDepts = (items: Item[]) => [...new Set(items.map((i) => i.dept))];

/** How much of one payment counts for `dept`. */
export function paymentShare(items: Item[], p: Pay, dept: string): number {
  const amount = n(p.amount);
  if (p.dept && items.some((i) => i.dept === p.dept)) return p.dept === dept ? amount : 0;
  const total = items.reduce((s, i) => s + n(i.amount), 0);
  if (total <= 0) return 0;
  return amount * items.filter((i) => i.dept === dept).reduce((s, i) => s + n(i.amount), 0) / total;
}

/** One payment split by department: { dept → amount }. */
export function paymentByDept(items: Item[], p: Pay): Map<string, number> {
  const out = new Map<string, number>();
  for (const d of invoiceDepts(items)) { const v = paymentShare(items, p, d); if (v) out.set(d, v); }
  return out;
}

/** What is still owed on an invoice for one service: its line amount less what has been paid towards it (never below 0). */
export function deptBalance(items: Item[], payments: Pay[], dept: string): number {
  const line = items.filter((i) => i.dept === dept).reduce((s, i) => s + n(i.amount), 0);
  return Math.max(0, line - payments.reduce((s, p) => s + paymentShare(items, p, dept), 0));
}

/** Check (and fill in) the service a new payment is for. One-service invoices need no choice; with several, `dept` is
 *  required and must be one of them, and the amount can't be more than that service still owes. */
export function resolvePaymentDept(items: Item[], payments: Pay[], dept: string | null | undefined, amount: number): { dept: string } | { error: string } {
  const depts = invoiceDepts(items);
  if (!depts.length) return { error: "This invoice has no services on it" };
  const chosen = dept || (depts.length === 1 ? depts[0] : null);
  if (!chosen) return { error: `Pick which service this payment is for: ${depts.join(", ")}` };
  if (!depts.includes(chosen)) return { error: `${chosen} isn't on this invoice — it has ${depts.join(", ")}` };
  const left = deptBalance(items, payments, chosen);
  if (amount > left + 0.01) return { error: `Only ₹${Math.round(left).toLocaleString("en-IN")} is still owed for ${chosen} on this invoice` };
  return { dept: chosen };
}
