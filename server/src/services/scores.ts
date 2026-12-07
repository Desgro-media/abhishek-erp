import { prisma } from "../db/prisma";
import { SERVICE_DEPARTMENTS } from "./departmentAccess";
import { sheetLeadsInMonth } from "./leadSheet";

/* Monthly scores, out of 100. Each is a set of weighted parts; a part with nothing to measure that month is left out
   and the rest re-weighted (so a brand-new department isn't scored 0 for what doesn't exist yet).

   Department (service departments)  Client growth 25 · Client satisfaction 30 · Feedback coverage 15 · Revenue 30
   Sales                             Target completion 45 · Lead conversion 30 · Meetings 25
   Meta Ads (our own ads)            ROAS 30 · Cost per lead 25 · Lead→sale 15 · Lead pace 15 · Daily tracking 15
   Satisfaction/coverage come from client feedback (a rating of 1-5 per client, service and month); Meetings counts the
   sales meetings the team has logged. */

export interface Targets {
  deptRevenue: Record<string, number>;
  deptClientGrowth: number;       // % a month
  // `person`: monthly target (₹ collected) set by hand per salesperson (employee id); anyone not listed gets revenue ÷ team size.
  sales: { revenue: number; conversion: number; meetings: number; person?: Record<string, number> };
  meta: { roas: number; cpl: number; conv: number };
  // Marketing Score: defaults for every month, plus optional per-month overrides ("YYYY-MM"). `content` = posts to publish
  // that month; `organicLeads` / `applications` = how many of each the month should bring. `engagement` is no longer scored.
  marketing: {
    followerGrowth: number; engagement: number; organicLeads: number; applications: number;
    months: Record<string, { content?: number; followerGrowth?: number; engagement?: number; organicLeads?: number; applications?: number }>;
  };
  // Performance Marketing (set by its head or leadership): client growth (% a month; null = the shared deptClientGrowth),
  // the average rating that earns full marks, the share of clients that should rate (%), and revenue targets set by hand
  // per person (employee id → ₹ a month; anyone not listed gets department target × their clients ÷ all clients).
  pm: { growth: number | null; rating: number; coverage: number; person: Record<string, number> };
  // Production (set by its head or leadership): client growth (% a month; null = the shared deptClientGrowth), videos a month
  // for editors and videographers, targets set by hand per person (employee id → ₹ for an SMM, videos for anyone else) and
  // roles set by hand (employee id → SMM / Editor / Videographer / Writer) where the job title doesn't say.
  production: { growth: number | null; editor: number; videographer: number; person: Record<string, number>; role: Record<string, string> };
}
export const DEFAULT_TARGETS: Targets = {
  deptRevenue: { "Marketing Consultation": 100000, "Web Development": 75000, "Production": 50000, "Graphic Design": 50000, "Performance Marketing": 75000 },
  deptClientGrowth: 10,
  sales: { revenue: 300000, conversion: 20, meetings: 20 },
  meta: { roas: 5, cpl: 250, conv: 5 },
  marketing: { followerGrowth: 3, engagement: 5, organicLeads: 10, applications: 10, months: {} },
  pm: { growth: null, rating: 5, coverage: 100, person: {} },
  production: { growth: null, editor: 75, videographer: 75, person: {}, role: {} },
};

export async function getTargets(): Promise<Targets> {
  const row = await prisma.scoreSettings.findUnique({ where: { id: 1 } });
  const t = (row?.targets ?? {}) as Partial<Targets>;
  return {
    deptRevenue: { ...DEFAULT_TARGETS.deptRevenue, ...(t.deptRevenue ?? {}) },
    deptClientGrowth: t.deptClientGrowth ?? DEFAULT_TARGETS.deptClientGrowth,
    sales: { ...DEFAULT_TARGETS.sales, ...(t.sales ?? {}), person: { ...(t.sales?.person ?? {}) } },
    meta: { ...DEFAULT_TARGETS.meta, ...(t.meta ?? {}) },
    marketing: { ...DEFAULT_TARGETS.marketing, ...(t.marketing ?? {}), months: { ...(t.marketing?.months ?? {}) } },
    pm: { ...DEFAULT_TARGETS.pm, ...(t.pm ?? {}), person: { ...(t.pm?.person ?? {}) } },
    production: { ...DEFAULT_TARGETS.production, ...(t.production ?? {}), person: { ...(t.production?.person ?? {}) }, role: { ...(t.production?.role ?? {}) } },
  };
}

export interface Part { key: string; label: string; w: number; v: number | null; detail: string }
export interface Score { score: number | null; parts: Part[]; month: string }

export const weightedScore = (parts: Part[]): number | null => {
  const live = parts.filter((p) => p.v != null);
  const w = live.reduce((s, p) => s + p.w, 0);
  return w ? Math.round((live.reduce((s, p) => s + (p.v as number) * p.w, 0) / w) * 100) : null;
};

const num = (x: unknown) => Number(x);
const istToday = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
export const prevMonthOf = (m: string) => { const [y, mo] = m.split("-").map(Number); return new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7); };
const monthEnd = (m: string) => { const [y, mo] = m.split("-").map(Number); return new Date(Date.UTC(y, mo, 0)); };
const monthStart = (m: string) => new Date(`${m}-01T00:00:00Z`);
const daysIn = (m: string) => monthEnd(m).getUTCDate();
// Share of the month gone (1 for past months) — targets for the month in progress are paced by it.
export const elapsedShare = (m: string) => (m !== istToday().slice(0, 7) ? 1 : Number(istToday().slice(8)) / daysIn(m));
const shortInr = (n: number) => { n = Math.round(n || 0); return n >= 100000 ? "₹" + (n / 100000).toFixed(n >= 1000000 ? 1 : 2).replace(/\.?0+$/, "") + "L" : n >= 1000 ? "₹" + (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, "") + "K" : "₹" + n; };
const inr = (n: number) => "₹" + Math.round(n).toLocaleString("en-IN");
const addDays = (ds: string, n: number) => { const d = new Date(`${ds}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// ---- Department (service) ----
export async function liveClientCount(dept: string, month: string) {
  return prisma.client.count({ where: { services: { has: dept }, onboardedAt: { lte: monthEnd(month) }, status: "ACTIVE", archivedAt: null } });
}
export async function deptRevenueCollected(dept: string, month: string) {
  const invoices = await prisma.invoice.findMany({ where: { items: { some: { dept } }, payments: { some: { paidDate: { gte: monthStart(month), lte: monthEnd(month) } } } }, include: { items: true, payments: true } });
  let collected = 0;
  for (const inv of invoices) {
    const total = inv.items.reduce((s, it) => s + num(it.amount), 0);
    if (total <= 0) continue;
    const frac = inv.items.filter((it) => it.dept === dept).reduce((s, it) => s + num(it.amount), 0) / total;
    inv.payments.filter((p) => p.paidDate >= monthStart(month) && p.paidDate <= monthEnd(month)).forEach((p) => { collected += num(p.amount) * frac; });
  }
  return collected;
}
// Money received per IST day per service department since `since` — each payment split across the departments by the
// invoice's item amounts (same split as deptRevenueCollected). For the Meta Ads page's return on ad spend.
export async function deptRevenueByDay(since: Date) {
  const invoices = await prisma.invoice.findMany({ where: { payments: { some: { paidDate: { gte: since } } } }, include: { items: true, payments: true } });
  const out = new Map<string, number>();
  for (const inv of invoices) {
    const total = inv.items.reduce((s, it) => s + num(it.amount), 0);
    if (total <= 0) continue;
    for (const p of inv.payments.filter((x) => x.paidDate >= since)) {
      const day = p.paidDate.toISOString().slice(0, 10);
      for (const it of inv.items) {
        if (!SERVICE_DEPARTMENTS.includes(it.dept)) continue;
        const k = `${day}|${it.dept}`;
        out.set(k, (out.get(k) ?? 0) + num(p.amount) * (num(it.amount) / total));
      }
    }
  }
  return [...out].map(([k, amount]) => { const [day, dept] = k.split("|"); return { day, dept, amount: Math.round(amount * 100) / 100 }; });
}

export async function deptClientScore(dept: string, month: string, t: Targets): Promise<Score> {
  const prev = prevMonthOf(month), Ps = new Date(`${prev}-01T00:00:00Z`).toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const [now, was, rev, fb] = await Promise.all([liveClientCount(dept, month), liveClientCount(dept, prev), deptRevenueCollected(dept, month), prisma.clientFeedback.findMany({ where: { dept, month }, select: { rating: true } })]);
  const avg = fb.length ? fb.reduce((s, f) => s + f.rating, 0) / fb.length : null;
  // Performance Marketing has its own growth, rating and coverage targets; every other department uses the shared ones.
  const isPm = dept === "Performance Marketing", isProd = dept === "Production";
  const growthT = isPm && t.pm.growth != null ? t.pm.growth : isProd && t.production.growth != null ? t.production.growth : t.deptClientGrowth;
  const rateT = isPm ? t.pm.rating : 5, covT = isPm ? t.pm.coverage : 100;
  const goal = was * (1 + growthT / 100);
  const growthV = now || was ? (was ? Math.min(1, now / goal) : 1) : null;
  const target = t.deptRevenue[dept] ?? 0, share = elapsedShare(month), due = target * share;
  const parts: Part[] = [
    { key: "growth", label: "Client growth", w: 25, v: growthV, detail: now || was ? `${now} client${now === 1 ? "" : "s"} vs ${was} in ${Ps}${now > was ? ` · +${now - was}` : now < was ? ` · lost ${was - now}` : " · no change"} · target +${growthT}%` : "no clients either month" },
    { key: "satisfaction", label: "Client satisfaction", w: 30, v: avg == null ? null : Math.max(0, Math.min(1, (avg - 1) / (rateT - 1))), detail: fb.length ? `${avg!.toFixed(1)} ★ average from ${fb.length} client${fb.length === 1 ? "" : "s"}${isPm ? ` · target ${rateT} ★` : ""}` : "no client feedback yet" },
    { key: "feedback", label: "Feedback coverage", w: 15, v: now ? Math.min(1, fb.length / now / (covT / 100)) : null, detail: now ? `${fb.length} of ${now} clients gave feedback${isPm ? ` · target ${covT}%` : ""}` : "no clients this month" },
    { key: "revenue", label: "Department revenue", w: 30, v: due ? Math.min(1, rev / due) : null, detail: !target ? "no revenue target set" : `${shortInr(rev)} received of ${shortInr(target)} target${share < 1 ? ` · ${Math.round(share * 100)}% of the month gone` : ""}` },
  ];
  // Production is scored revenue 50 · satisfaction 30 · growth 20 (no feedback-coverage part).
  if (isProd) {
    const w: Record<string, number> = { revenue: 50, satisfaction: 30, growth: 20 };
    const prodParts = parts.filter((p) => w[p.key]).map((p) => ({ ...p, w: w[p.key] }));
    prodParts.sort((a, b) => b.w - a.w);
    return { score: weightedScore(prodParts), parts: prodParts, month };
  }
  return { score: weightedScore(parts), parts, month };
}

// ---- Sales ----
export async function salesScore(month: string, t: Targets): Promise<Score & { booked: number }> {
  const names = (await prisma.employee.findMany({ where: { dept: "Sales", NOT: { employmentStatus: "LEFT" } }, select: { name: true } })).map((e) => e.name);
  const invoices = await prisma.invoice.findMany({ where: { issuedAt: { gte: monthStart(month), lte: monthEnd(month) }, client: { salesPerson: { in: names } } }, include: { items: true } });
  const booked = invoices.reduce((s, i) => s + i.items.reduce((a, it) => a + num(it.amount), 0), 0);
  const share = elapsedShare(month);
  const endStr = [istToday(), monthEnd(month).toISOString().slice(0, 10)].sort()[0];
  const startStr = addDays(endStr, -59);
  const pool = await prisma.lead.findMany({ where: { createdAt: { gte: new Date(`${startStr}T00:00:00Z`), lte: new Date(`${endStr}T23:59:59Z`) } }, select: { convertedClientId: true } });
  const won = pool.filter((l) => l.convertedClientId).length;
  const rate = pool.length ? (won / pool.length) * 100 : null;
  const dueTarget = t.sales.revenue * share;
  const meets = await prisma.salesMeeting.count({ where: { date: { gte: monthStart(month), lte: monthEnd(month) } } });
  const meetTarget = t.sales.meetings * share;
  const parts: Part[] = [
    { key: "target", label: "Target completion", w: 45, v: dueTarget ? Math.min(1, booked / dueTarget) : null, detail: `${shortInr(booked)} of ${shortInr(t.sales.revenue)} (${Math.round((booked / t.sales.revenue) * 100)}%)${share < 1 ? ` · ${Math.round(share * 100)}% of the month gone` : ""}` },
    { key: "conversion", label: "Lead conversion", w: 30, v: rate == null ? null : Math.min(1, rate / t.sales.conversion), detail: pool.length ? `${won} of ${pool.length} leads (60 days) became clients · ${rate!.toFixed(0)}% · target ${t.sales.conversion}%` : "no leads in the last 60 days" },
    { key: "meetings", label: "Meetings", w: 25, v: meetTarget ? Math.min(1, meets / meetTarget) : null, detail: `${meets} of ${t.sales.meetings} target${share < 1 ? ` · ${Math.round(meetTarget)} due by today` : ""}` },
  ];
  return { score: weightedScore(parts), parts, month, booked };
}

// What the Sales overview adds around the score: this month's new / won leads and each salesperson's month.
// "Converted" counts leads that became a client, by the day the lead moved to Won.
export async function salesMonthStats(month: string) {
  const range = { gte: monthStart(month), lte: new Date(monthEnd(month).getTime() + 86399_000) };
  const [leadsNew, won] = await Promise.all([
    prisma.lead.count({ where: { createdAt: range } }),
    prisma.lead.count({ where: { convertedClientId: { not: null }, stageChangedAt: range } }),
  ]);
  return { leadsNew, won };
}
export async function salesPeopleMonth(month: string) {
  const range = { gte: monthStart(month), lte: new Date(monthEnd(month).getTime() + 86399_000) };
  const dayRange = { gte: monthStart(month), lte: monthEnd(month) };
  const staff = await prisma.employee.findMany({ where: { dept: "Sales", NOT: { employmentStatus: "LEFT" } }, select: { id: true, name: true, role: true }, orderBy: { name: "asc" } });
  return Promise.all(staff.map(async ({ id: employeeId, name, role }) => {
    const [leads, converted, quotes, meetings, invs, svc] = await Promise.all([
      prisma.lead.count({ where: { leadOwner: name, createdAt: range } }),
      prisma.lead.count({ where: { leadOwner: name, convertedClientId: { not: null }, stageChangedAt: range } }),
      prisma.quote.count({ where: { createdBy: name, createdAt: range } }),
      prisma.salesMeeting.count({ where: { by: name, date: dayRange } }),
      prisma.invoice.findMany({ where: { client: { salesPerson: name }, OR: [{ issuedAt: dayRange }, { payments: { some: { paidDate: dayRange } } }] }, include: { items: true, payments: true } }),
      prisma.lead.groupBy({ by: ["serviceInterested"], where: { leadOwner: name, createdAt: range }, _count: { _all: true } }),
    ]);
    const issued = invs.filter((i) => i.issuedAt >= dayRange.gte && i.issuedAt <= dayRange.lte);
    const billed = issued.reduce((s, i) => s + i.items.reduce((a, it) => a + num(it.amount), 0), 0);
    const revenue = invs.reduce((s, i) => s + i.payments.filter((p) => p.paidDate >= dayRange.gte && p.paidDate <= dayRange.lte).reduce((a, p) => a + num(p.amount), 0), 0);
    const services = Object.fromEntries(svc.map((g) => [g.serviceInterested || "Not set", g._count._all]));
    return { employeeId, name, role, leads, meetings, quotes, invoices: issued.length, billed, revenue, converted, services };
  }));
}

// ---- Meta Ads (our own) ----
export async function metaAdsScore(month: string, t: Targets): Promise<Score> {
  const rows = await prisma.ownAdMetric.findMany({ where: { date: { gte: monthStart(month), lte: monthEnd(month) } }, orderBy: { date: "asc" } });
  const prevRows = await prisma.ownAdMetric.findMany({ where: { date: { gte: monthStart(prevMonthOf(month)), lte: monthEnd(prevMonthOf(month)) } } });
  const sum = (r: typeof rows, k: "spend" | "leads" | "purchases" | "revenue") => r.reduce((s, x) => s + num(x[k]), 0);
  // Leads are counted from the Meta lead sheet when one is connected; otherwise the leads typed into the tracker.
  const [sheetNow, sheetPrev] = await Promise.all([sheetLeadsInMonth(month), sheetLeadsInMonth(prevMonthOf(month))]);
  const leads = sheetNow ?? sum(rows, "leads"), prevLeads = sheetPrev ?? sum(prevRows, "leads");
  const spend = sum(rows, "spend"), purchases = sum(rows, "purchases"), revenue = sum(rows, "revenue");
  const roas = spend ? revenue / spend : null, cpl = leads && spend ? spend / leads : null, conv = leads ? (purchases / leads) * 100 : null;
  const today = istToday();
  const daysSoFar = month === today.slice(0, 7) ? Number(today.slice(8)) : daysIn(month);
  const prevDays = daysIn(prevMonthOf(month));
  const pace = leads ? leads / daysSoFar : null, pacePrev = prevLeads ? prevLeads / prevDays : null;
  // Daily tracking: days logged ÷ days that should have been logged (from the first log of the month to yesterday / month end).
  let tracking: number | null = null, trackDetail = "no daily numbers logged";
  if (rows.length) {
    const logged = rows.map((r) => r.date.toISOString().slice(0, 10));
    const start = [`${month}-01`, logged[0]].sort().pop()!;
    const end = month === today.slice(0, 7) ? addDays(today, -1) : monthEnd(month).toISOString().slice(0, 10);
    let due = 0, done = 0;
    for (let d = start; d <= end; d = addDays(d, 1)) { due++; if (logged.includes(d)) done++; }
    tracking = due ? done / due : null;
    trackDetail = due ? `${done} of ${due} days logged since ${start.slice(8)}/${start.slice(5, 7)}` : "nothing due yet";
  }
  const parts: Part[] = [
    { key: "roas", label: "Return on ad spend", w: 30, v: roas == null ? null : Math.min(1, roas / t.meta.roas), detail: roas == null ? "no spend logged" : `${roas.toFixed(1)}x · target ${t.meta.roas}x` },
    { key: "cpl", label: "Cost per lead", w: 25, v: cpl == null ? null : Math.min(1, t.meta.cpl / cpl), detail: cpl == null ? "no leads yet" : `${inr(cpl)} · target ${inr(t.meta.cpl)}` },
    { key: "conv", label: "Lead → sale", w: 15, v: conv == null ? null : Math.min(1, conv / t.meta.conv), detail: conv == null ? "no leads yet" : `${conv.toFixed(1)}% of leads bought · target ${t.meta.conv}%` },
    { key: "pace", label: "Lead pace", w: 15, v: pace == null || !pacePrev ? null : Math.min(1, pace / pacePrev), detail: pace == null ? "no leads yet" : `${pace.toFixed(1)} leads/day${pacePrev ? ` · last month ${pacePrev.toFixed(1)}/day` : ""}` },
    { key: "tracking", label: "Daily tracking", w: 15, v: tracking, detail: trackDetail },
  ];
  return { score: weightedScore(parts), parts, month };
}

export { SERVICE_DEPARTMENTS };

// One salesperson's score, the same three parts as the team score applied to them (out of 100):
//   Target 45      — money collected from their clients this month against their own target (set by hand, else the
//                    team target ÷ team size), paced through the month in progress
//   Conversion 30  — leads they won this month ÷ leads they got this month, against the conversion target
//   Meetings 25    — meetings they logged against their share of the meetings target (team target ÷ team size), paced
export function salesPersonScore(p: { employeeId: string; leads: number; converted: number; meetings: number; revenue: number }, month: string, t: Targets, teamSize: number) {
  const n = Math.max(1, teamSize), share = elapsedShare(month);
  const manual = t.sales.person?.[p.employeeId];
  const target = manual != null ? manual : t.sales.revenue / n, due = target * share;
  const meetTarget = Math.max(1, Math.round(t.sales.meetings / n)), meetDue = meetTarget * share;
  const rate = p.leads ? (p.converted / p.leads) * 100 : null;
  const parts: Part[] = [
    { key: "target", label: "Target", w: 45, v: due ? Math.min(1, p.revenue / due) : null, detail: `${shortInr(p.revenue)} collected of ${shortInr(target)}${share < 1 ? ` · ${Math.round(share * 100)}% of the month gone` : ""}` },
    { key: "conversion", label: "Conversion", w: 30, v: rate == null ? null : Math.min(1, rate / t.sales.conversion), detail: p.leads ? `${p.converted} won of ${p.leads} lead${p.leads === 1 ? "" : "s"} · ${Math.round(rate!)}% · target ${t.sales.conversion}%` : "No leads this month" },
    { key: "meetings", label: "Meetings", w: 25, v: meetDue ? Math.min(1, p.meetings / meetDue) : null, detail: `${p.meetings} of ${meetTarget} logged` },
  ];
  return { score: weightedScore(parts), parts, target: Math.round(target), targetSetByHand: manual != null, meetTarget };
}

// Every payment received in the month, whoever the client's salesperson is (to show what isn't credited to anyone).
export async function collectedInMonth(month: string) {
  const r = await prisma.invoicePayment.aggregate({ where: { paidDate: { gte: monthStart(month), lte: monthEnd(month) } }, _sum: { amount: true } });
  return Number(r._sum.amount ?? 0);
}
