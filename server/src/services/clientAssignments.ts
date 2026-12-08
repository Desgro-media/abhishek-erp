import { prisma } from "../db/prisma";
import { paymentShare, deptBalance } from "./finance/paymentDept";

/* Who handles a client in a service department. A client can have several handlers in a department.

   Set by hand: a ClientAssignment row per person (every service department, Performance Marketing included).
   Performance Marketing not set by hand: the client's account manager (matched to a current employee by name), marked
   `from: "am"`. Still nobody (or everyone set has left): the department member who has most of the client's tasks in that
   department — tasks on its service board, or ordinary tasks given to someone in the department — with the most recent
   task breaking a tie. That one is marked `auto` so the page can say "from tasks". Nobody either way = an empty list.

   Revenue for scoring is split equally between a client's handlers (see shareOf). */

export const PM_DEPT = "Performance Marketing";
export type Handler = { id: string; name: string; auto: boolean; from?: "am" | "tasks" };

export async function handlersFor(dept: string, clientIds: string[]): Promise<Map<string, Handler[]>> {
  const out = new Map<string, Handler[]>(clientIds.map((id) => [id, []]));
  if (!clientIds.length) return out;

  const live = (e: { employmentStatus: string } | null | undefined) => !!e && e.employmentStatus !== "LEFT";
  const rows = await prisma.clientAssignment.findMany({ where: { dept, clientId: { in: clientIds } }, orderBy: { createdAt: "asc" }, select: { clientId: true, employee: { select: { id: true, name: true, employmentStatus: true } } } });
  rows.forEach((r) => { if (live(r.employee)) out.get(r.clientId)!.push({ id: r.employee.id, name: r.employee.name, auto: false }); });

  if (dept === PM_DEPT) {
    // Not set by hand: the account manager handles it.
    const cs = await prisma.client.findMany({ where: { id: { in: clientIds.filter((id) => !out.get(id)!.length) } }, select: { id: true, accountManager: true } });
    const amName = (n: string | null) => (n ?? "").trim().toLowerCase();
    const wanted = [...new Set(cs.filter((r) => amName(r.accountManager)).map((r) => r.accountManager!.trim()))];
    if (wanted.length) {
      const ams = await prisma.employee.findMany({ where: { employmentStatus: { not: "LEFT" }, name: { in: wanted, mode: "insensitive" } }, select: { id: true, name: true } });
      const byAm = new Map(ams.map((e) => [amName(e.name), e]));
      cs.forEach((r) => { const e = byAm.get(amName(r.accountManager)); if (e) out.set(r.id, [{ id: e.id, name: e.name, auto: true, from: "am" }]); });
    }
  }

  const open = clientIds.filter((id) => !out.get(id)!.length);
  if (!open.length) return out;
  const members = await prisma.employee.findMany({ where: { dept, employmentStatus: { not: "LEFT" } }, select: { id: true, name: true } });
  const byName = new Map(members.map((m) => [m.name, m]));
  const tasks = await prisma.clientTask.findMany({
    where: { clientId: { in: open }, assignedTo: { in: members.map((m) => m.name) }, OR: [{ service: dept }, { service: null }] },
    select: { clientId: true, assignedTo: true, createdAt: true },
  });
  for (const id of open) {
    const tally = new Map<string, { n: number; last: number }>();
    tasks.filter((t) => t.clientId === id).forEach((t) => {
      const cur = tally.get(t.assignedTo!) ?? { n: 0, last: 0 };
      tally.set(t.assignedTo!, { n: cur.n + 1, last: Math.max(cur.last, t.createdAt.getTime()) });
    });
    const best = [...tally.entries()].sort((a, b) => b[1].n - a[1].n || b[1].last - a[1].last)[0];
    const m = best && byName.get(best[0]);
    if (m) out.set(id, [{ id: m.id, name: m.name, auto: true, from: "tasks" }]);
  }
  return out;
}

/** The share of a client that counts for one person: 1 ÷ number of handlers, or 0 if they don't handle it. */
export const shareOf = (list: Handler[] | undefined, employeeId: string) => (list && list.some((h) => h.id === employeeId) ? 1 / list.length : 0);
export const handles = (list: Handler[] | undefined, employeeId: string) => !!list && list.some((h) => h.id === employeeId);

/** Set who handles a client in a department (an empty list = back to automatic). Returns the employee ids it replaced. */
export async function setHandlers(dept: string, clientId: string, employeeIds: string[], by: string): Promise<string[]> {
  const ids = [...new Set(employeeIds)];
  const before = (await prisma.clientAssignment.findMany({ where: { clientId, dept }, orderBy: { createdAt: "asc" }, select: { employeeId: true } })).map((r) => r.employeeId);
  await prisma.$transaction([
    prisma.clientAssignment.deleteMany({ where: { clientId, dept, employeeId: { notIn: ids } } }),
    ...ids.filter((id) => !before.includes(id)).map((employeeId) => prisma.clientAssignment.create({ data: { clientId, dept, employeeId, updatedBy: by } })),
    // Kept in step for anything still reading the old single owner.
    ...(dept === PM_DEPT ? [prisma.client.update({ where: { id: clientId }, data: { pmOwnerId: [...before.filter((x) => ids.includes(x)), ...ids.filter((x) => !before.includes(x))][0] ?? null } })] : []),
  ]);
  return before;
}

/* A department's share of invoices, per client: billed (issued that month), received (payments that month) and still
   outstanding — a payment counts for the service it was paid for (older untagged ones split by line amount). */
export type Money = { billed: number; collected: number; outstanding: number };
export async function revenueByClient(dept: string, month: string, clientIds?: string[]): Promise<Map<string, Money>> {
  const invoices = await prisma.invoice.findMany({ where: { items: { some: { dept } }, ...(clientIds ? { clientId: { in: clientIds } } : {}) }, include: { items: true, payments: true } });
  const out = new Map<string, Money>();
  for (const inv of invoices) {
    const total = inv.items.reduce((s, it) => s + Number(it.amount), 0);
    if (total <= 0) continue;
    const share = inv.items.filter((it) => it.dept === dept).reduce((s, it) => s + Number(it.amount), 0);
    if (!share) continue;
    const m = out.get(inv.clientId) ?? { billed: 0, collected: 0, outstanding: 0 };
    if (inv.issuedAt.toISOString().slice(0, 7) === month) m.billed += share;
    inv.payments.filter((p) => p.paidDate.toISOString().slice(0, 7) === month).forEach((p) => { m.collected += paymentShare(inv.items, p, dept); });
    m.outstanding += deptBalance(inv.items, inv.payments, dept);
    out.set(inv.clientId, m);
  }
  out.forEach((m) => { m.billed = Math.round(m.billed); m.collected = Math.round(m.collected); m.outstanding = Math.round(m.outstanding); });
  return out;
}
export function sumMoney(list: Iterable<Money>): Money {
  const t = { billed: 0, collected: 0, outstanding: 0 };
  for (const m of list) { t.billed += m.billed; t.collected += m.collected; t.outstanding += m.outstanding; }
  return t;
}
