/* Which service (department) a client payment is for.
   An invoice can carry several services (Web, Performance Marketing, …), one line each. Each payment is tagged with the
   service it was paid for (InvoicePayment.dept) and then counts in full for that department's revenue and targets.
   A payment for "All services" (e.g. the client paid the full balance) is shared across the services by what each still
   owed at that moment, stored as InvoicePayment.deptSplit { dept: amount }.
   Payments recorded before tagging existed (no dept, no split), or tagged with a service the invoice no longer has, are
   split across the invoice's services by line amount — the old rule — so past months don't move. */
type Item = { dept: string; amount: unknown };
type Pay = { amount: unknown; dept?: string | null; deptSplit?: unknown };
const n = (v: unknown) => Number(v) || 0;

/** The value a form sends for "All services". */
export const ALL_SERVICES = "ALL";

/** The services on an invoice, in line order, each once. */
export const invoiceDepts = (items: Item[]) => [...new Set(items.map((i) => i.dept))];

const splitOf = (p: Pay): Record<string, number> | null =>
  p.deptSplit && typeof p.deptSplit === "object" && !Array.isArray(p.deptSplit) ? (p.deptSplit as Record<string, number>) : null;

/** How much of one payment counts for `dept`. */
export function paymentShare(items: Item[], p: Pay, dept: string): number {
  const split = splitOf(p);
  if (split) return n(split[dept]);
  const amount = n(p.amount);
  if (p.dept && items.some((i) => i.dept === p.dept)) return p.dept === dept ? amount : 0;
  const total = items.reduce((s, i) => s + n(i.amount), 0);
  if (total <= 0) return 0;
  return amount * items.filter((i) => i.dept === dept).reduce((s, i) => s + n(i.amount), 0) / total;
}

/** One payment split by department: { dept → amount }. */
export function paymentByDept(items: Item[], p: Pay): Map<string, number> {
  const out = new Map<string, number>();
  const depts = new Set([...invoiceDepts(items), ...Object.keys(splitOf(p) ?? {})]);
  for (const d of depts) { const v = paymentShare(items, p, d); if (v) out.set(d, v); }
  return out;
}

/** What is still owed on an invoice for one service: its line amount less what has been paid towards it (never below 0). */
export function deptBalance(items: Item[], payments: Pay[], dept: string): number {
  const line = items.filter((i) => i.dept === dept).reduce((s, i) => s + n(i.amount), 0);
  return Math.max(0, line - payments.reduce((s, p) => s + paymentShare(items, p, dept), 0));
}

export type ResolvedDept = { dept: string | null; deptSplit: Record<string, number> | null; label: string };

/** Check (and fill in) the service a new payment is for. One-service invoices need no choice; with several, `dept` is
 *  required: one of them (the amount can't be more than that service still owes), or ALL_SERVICES — shared by what each
 *  service still owes, so paying the full balance settles every service. */
export function resolvePaymentDept(items: Item[], payments: Pay[], dept: string | null | undefined, amount: number): ResolvedDept | { error: string } {
  const depts = invoiceDepts(items);
  if (!depts.length) return { error: "This invoice has no services on it" };
  const fmt = (v: number) => `₹${Math.round(v).toLocaleString("en-IN")}`;
  if (dept === ALL_SERVICES && depts.length > 1) {
    const owed = depts.map((d) => [d, deptBalance(items, payments, d)] as const).filter(([, b]) => b > 0);
    const total = owed.reduce((s, [, b]) => s + b, 0);
    if (total <= 0) return { error: "Nothing is still owed on this invoice" };
    if (amount > total + 0.01) return { error: `Only ${fmt(total)} is still owed on this invoice` };
    const split: Record<string, number> = {};
    let left = Math.round(amount * 100);
    owed.forEach(([d, b], i) => {
      const paise = i === owed.length - 1 ? left : Math.round((amount * b / total) * 100);
      split[d] = paise / 100; left -= paise;
    });
    return { dept: null, deptSplit: split, label: Object.entries(split).map(([d, v]) => `${d} ${fmt(v)}`).join(" + ") };
  }
  const chosen = dept && dept !== ALL_SERVICES ? dept : (depts.length === 1 ? depts[0] : null);
  if (!chosen) return { error: `Pick which service this payment is for: ${depts.join(", ")}, or all services` };
  if (!depts.includes(chosen)) return { error: `${chosen} isn't on this invoice — it has ${depts.join(", ")}` };
  const left = deptBalance(items, payments, chosen);
  if (amount > left + 0.01) return { error: `Only ${fmt(left)} is still owed for ${chosen} on this invoice — pick "All services" if the client paid for more than one` };
  return { dept: chosen, deptSplit: null, label: chosen };
}
