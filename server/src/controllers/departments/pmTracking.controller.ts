import { RequestHandler } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { recordAudit } from "../../services/audit.service";
import { isLeadership, headedDepartments, ledDepartments } from "../../services/departmentAccess";
import { handlersFor, handles, revenueByClient, setHandlers, shareOf, sumMoney, type Money } from "../../services/clientAssignments";
import { getTargets, elapsedShare, deptClientScore, prevMonthOf } from "../../services/scores";
import { targetsSchema } from "./scores.controller";

/* Performance Marketing tracking: every client the team runs ads for (who runs it, budget, spend, leads, cost per lead
   against its target, campaign status, last meeting, days the numbers weren't logged) and a monthly score per person.

   Score (out of 100), from the clients a person runs:
     40% revenue        — money received this month from their clients (the Performance Marketing share of each invoice)
                          against their share of the department's revenue target (Score targets): target × their clients ÷
                          all the department's clients, paced by how much of the month has gone; capped at 100%
     40% client rating  — average Performance Marketing rating from their clients this month (5★ = 100%)
     20% clients rated  — how many of their clients gave a rating this month
   Days logged, cost per lead and tasks are still shown on the client table but no longer count toward the score.
   A part with nothing to measure is left out and the rest are re-weighted. The head (or leadership) can then add or take
   off up to 10 points with a reason; the final score stays within 0–100.

   Who runs a client: the people the head has set (a client can have several; its revenue is split equally between them),
   otherwise the account manager or the member with most of the client's tasks; see services/clientAssignments.

   Money (leadership and the head only): each client's share of invoices — billed and received this month, still outstanding —
   totalled per person for the clients they run. Reviews: this month's Performance Marketing ratings, with who runs the client.

   Who sees what: leadership, the department head and team leads see everyone. Anyone else in the department sees only
   their own clients and their own score (My Workspace → My Score). Only leadership and the head change client settings
   or adjustments, and a head can't adjust their own score. */

export const PM = "Performance Marketing";
export const CAMPAIGN_STATUSES = ["Running", "Learning", "Paused", "Stopped"] as const;
export const WEIGHTS = { revenue: 40, rating: 40, rated: 20 } as const;
export const ADJUST_LIMIT = 10;

const DAY = 86400_000;
const monthRe = /^\d{4}-\d{2}$/;
const istToday = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const addDays = (ymd: string, n: number) => new Date(new Date(`${ymd}T00:00:00Z`).getTime() + n * DAY).toISOString().slice(0, 10);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const istYmd = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
const lastDayOf = (m: string) => { const [y, mo] = m.split("-").map(Number); return ymd(new Date(Date.UTC(y, mo, 0))); };
const round2 = (n: number) => Math.round(n * 100) / 100;

type Caller = { sub: string; name: string; roles?: string[]; employeeId: string | null };
async function accessOf(u: Caller) {
  const leader = await isLeadership(u);
  const head = (await headedDepartments(u)).includes(PM);
  const lead = (await ledDepartments(u)).includes(PM);
  let member = false;
  if (u.employeeId) {
    const e = await prisma.employee.findUnique({ where: { id: u.employeeId }, select: { dept: true } });
    member = e?.dept === PM || (await prisma.clientAssignment.count({ where: { dept: PM, employeeId: u.employeeId } })) > 0;
  }
  return { leader, head, lead, member, seeAll: leader || head || lead, manage: leader || head, money: leader || head };
}

/** Everything the page shows for one month. `onlyEmployeeId` limits it to that person's clients and score. */
export async function pmTracking(month: string, onlyEmployeeId: string | null, opts: { money?: boolean } = {}) {
  const today = istToday();
  const first = `${month}-01`, last = lastDayOf(month);
  const until = [addDays(today, -1), last].sort()[0]; // logging is judged up to yesterday; today is still open
  const policy = await prisma.hrPolicy.findUnique({ where: { id: 1 } });
  const weeklyOff = policy?.weeklyOff ?? 0;
  const holidays = new Set((await prisma.holiday.findMany({ select: { date: true } })).map((h) => ymd(h.date)));
  const workDays: string[] = [];
  for (let d = first; d <= until; d = addDays(d, 1)) if (new Date(`${d}T00:00:00Z`).getUTCDay() !== weeklyOff && !holidays.has(d)) workDays.push(d);

  const all = await prisma.client.findMany({
    where: { services: { has: PM }, status: "ACTIVE", archivedAt: null, onboardedAt: { lte: new Date(`${last}T00:00:00Z`) } },
    select: {
      id: true, name: true, accountManager: true, adCurrency: true, onboardedAt: true,
      adAccess: { select: { status: true, platform: true } },
      campaignBrief: { select: { budget: true, targetCpl: true, campaignStatus: true } },
      adMetrics: { where: { date: { gte: new Date(`${first}T00:00:00Z`), lte: new Date(`${last}T00:00:00Z`) } }, select: { date: true, spend: true, leads: true, createdAt: true } },
      meetings: { where: { status: "HELD", date: { lte: new Date(`${today}T00:00:00Z`) } }, orderBy: { date: "desc" }, take: 1, select: { date: true } },
      feedback: { where: { dept: PM, month }, select: { rating: true, comment: true, via: true, by: true, date: true } },
    },
    orderBy: { name: "asc" },
  });
  const handlers = await handlersFor(PM, all.map((c) => c.id));
  const clients = onlyEmployeeId ? all.filter((c) => handles(handlers.get(c.id), onlyEmployeeId)) : all;
  // Revenue always counts toward the score; the amounts themselves only go out to leadership and the head.
  const revenueAll = await revenueByClient(PM, month, clients.map((c) => c.id));
  const revenue = opts.money ? revenueAll : null;

  const team = await prisma.employee.findMany({
    where: onlyEmployeeId ? { id: onlyEmployeeId } : { OR: [{ dept: PM, employmentStatus: { not: "LEFT" } }, { id: { in: [...handlers.values()].flat().map((h) => h.id) } }] },
    select: { id: true, employeeCode: true, name: true, role: true, dept: true },
    orderBy: { name: "asc" },
  });
  const ids = team.map((e) => e.id);
  const leaves = await prisma.leaveRequest.findMany({
    where: { employeeId: { in: ids }, status: "APPROVED", type: "CASUAL_SICK", duration: "FULL_DAY", fromDate: { lte: new Date(`${last}T00:00:00Z`) }, toDate: { gte: new Date(`${first}T00:00:00Z`) } },
    select: { employeeId: true, fromDate: true, toDate: true },
  });
  const onLeave = (empId: string | null, d: string) => !!empId && leaves.some((l) => l.employeeId === empId && ymd(l.fromDate) <= d && d <= ymd(l.toDate));
  const adjustments = await prisma.pmScoreAdjustment.findMany({ where: { employeeId: { in: ids }, month } });
  // The department's revenue target (Score targets), shared out by clients handled — unless the head set a person's target
  // by hand — and paced through the current month.
  const targets = await getTargets();
  const deptTarget = targets.deptRevenue[PM] ?? 0, paced = elapsedShare(month);
  const inr = (n: number) => "₹" + Math.round(n).toLocaleString("en-IN");

  const rows = clients.map((c) => {
    const spend = c.adMetrics.reduce((s, m) => s + Number(m.spend), 0);
    const leads = c.adMetrics.reduce((s, m) => s + m.leads, 0);
    const target = c.campaignBrief?.targetCpl != null ? Number(c.campaignBrief.targetCpl) : null;
    const cpl = leads ? spend / leads : null;
    // On target: has a target and spent something, and cost per lead is at or under it (spend with no leads misses).
    const cplOk = target != null && spend > 0 ? cpl != null && cpl <= target : null;
    const tracked = c.adAccess?.status === "GRANTED";
    const onboarded = ymd(c.onboardedAt);
    const logged = new Map(c.adMetrics.map((m) => [ymd(m.date), m.createdAt]));
    const hs = handlers.get(c.id) ?? [], h = hs[0] ?? null;
    // A day is excused only when everyone who handles the client is on leave.
    const due = tracked ? workDays.filter((d) => d >= onboarded && !(hs.length && hs.every((x) => onLeave(x.id, d)))) : [];
    const missing = due.filter((d) => !logged.has(d));
    // In by the end of the next day (IST): logged on the day itself or the morning after counts as on time.
    const onTime = due.filter((d) => { const at = logged.get(d); return at && istYmd(at) <= addDays(d, 1); });
    const rating = c.feedback.length ? round2(c.feedback.reduce((s, f) => s + f.rating, 0) / c.feedback.length) : null;
    return {
      id: c.id, name: c.name, currency: c.adCurrency, accountManager: c.accountManager ?? "",
      owner: h ? { id: h.id, name: h.name, auto: h.auto, from: h.from ?? null } : null,
      owners: hs.map((x) => ({ id: x.id, name: x.name, auto: x.auto, from: x.from ?? null })),
      revenue: revenue ? revenue.get(c.id) ?? { billed: 0, collected: 0, outstanding: 0 } : null,
      platform: c.adAccess?.platform ?? null, access: c.adAccess?.status ?? null,
      budget: c.campaignBrief?.budget ?? null, targetCpl: target, campaignStatus: c.campaignBrief?.campaignStatus ?? null,
      spend: round2(spend), leads, cpl: cpl == null ? null : round2(cpl), cplOk,
      lastMeeting: c.meetings[0] ? ymd(c.meetings[0].date) : null,
      daysDue: due.length, daysOnTime: onTime.length, missingDays: missing, rating,
    };
  });

  const scorecard = team.map((e) => {
    const mine = rows.filter((r) => handles(handlers.get(r.id), e.id));
    // A client shared by several people counts as a fraction for each of them (revenue and their share of the target).
    const share = (id: string) => shareOf(handlers.get(id), e.id), held = mine.reduce((s, r) => s + share(r.id), 0);
    const ratings = mine.filter((r) => r.rating != null).map((r) => r.rating as number);
    const avg = ratings.length ? ratings.reduce((s, x) => s + x, 0) / ratings.length : null;
    const manual = targets.pm.person[e.id];
    const target = manual != null ? manual : all.length ? (deptTarget * held) / all.length : 0, due = target * paced;
    const got = mine.reduce((s, r) => s + (revenueAll.get(r.id)?.collected ?? 0) * share(r.id), 0);
    const parts = {
      revenue: due > 0 ? { value: Math.min(1, got / due), detail: opts.money ? `${inr(got)} of ${inr(target)}${paced < 1 ? " · paced" : ""}` : `${Math.round((100 * got) / due)}% of target` } : null,
      rating: avg != null ? { value: avg / 5, detail: `${round2(avg)} ★ average` } : null,
      rated: mine.length ? { value: ratings.length / mine.length, detail: `${ratings.length} of ${mine.length} client${mine.length === 1 ? "" : "s"}` } : null,
    };
    let wsum = 0, vsum = 0;
    (Object.keys(WEIGHTS) as (keyof typeof WEIGHTS)[]).forEach((k) => { const p = parts[k]; if (p) { wsum += WEIGHTS[k]; vsum += WEIGHTS[k] * p.value; } });
    const auto = wsum ? Math.round((100 * vsum) / wsum) : null;
    const adj = adjustments.find((a) => a.employeeId === e.id) ?? null;
    const score = auto == null ? null : Math.max(0, Math.min(100, auto + (adj?.points ?? 0)));
    return {
      employeeId: e.id, id: e.employeeCode, name: e.name, role: e.role, clients: mine.length,
      parts: Object.fromEntries(Object.entries(parts).map(([k, p]) => [k, p ? { pct: Math.round(p.value * 100), detail: p.detail } : null])),
      revenue: revenue ? sumMoney(mine.map((r) => { const m = r.revenue as Money, f = share(r.id); return { billed: Math.round(m.billed * f), collected: Math.round(m.collected * f), outstanding: Math.round(m.outstanding * f) }; })) : null,
      target: opts.money ? Math.round(target) : null, targetSetByHand: manual != null,
      rating: ratings.length ? round2(ratings.reduce((s, x) => s + x, 0) / ratings.length) : null,
      auto, adjustment: adj ? { points: adj.points, reason: adj.reason, by: adj.updatedBy, at: ymd(adj.updatedAt) } : null, score,
    };
  });

  const reviews = clients.flatMap((c) => c.feedback.map((f) => ({ clientId: c.id, client: c.name, handledBy: (handlers.get(c.id) ?? []).map((h) => h.name).join(", ") || null, rating: f.rating, comment: f.comment, via: f.via, by: f.by, date: ymd(f.date) })))
    .sort((a, b) => b.date.localeCompare(a.date));
  const totals = {
    revenue: revenue ? sumMoney(rows.map((r) => r.revenue as Money)) : null,
    spend: round2(rows.reduce((s, r) => s + r.spend, 0)), leads: rows.reduce((s, r) => s + r.leads, 0),
    rating: reviews.length ? round2(reviews.reduce((s, r) => s + r.rating, 0) / reviews.length) : null, reviews: reviews.length,
  };
  return { month, workingDays: workDays.length, judgedUntil: until, clients: rows, scorecard, reviews, totals };
}

// GET /api/departments/pm/tracking?month=YYYY-MM[&mine=1]
export const getPmTracking: RequestHandler = asyncHandler(async (req, res) => {
  const month = (req.query.month as string) || istToday().slice(0, 7);
  if (!monthRe.test(month)) return res.status(400).json({ error: "month must be YYYY-MM" });
  const a = await accessOf(req.user!);
  // ?employee=<id>: leadership, the head and team leads open one person's own view (what that person sees under My Score).
  const other = typeof req.query.employee === "string" && req.query.employee ? req.query.employee : null;
  if (other && !a.seeAll) return res.status(403).json({ error: "Only the Performance Marketing head, team leads or leadership can open someone else's view" });
  const mineOnly = !other && (!a.seeAll || req.query.mine === "1");
  if (!a.seeAll && !a.member) return res.status(403).json({ error: "Forbidden — Performance Marketing only" });
  if (mineOnly && !req.user!.employeeId) return res.status(403).json({ error: "Your login isn't linked to an employee" });
  const person = other ?? (mineOnly ? req.user!.employeeId : null);
  // Everyone sees the money for their own clients; for someone else's view or the whole team, leadership and the head only.
  const money = mineOnly || a.money;
  const data = await pmTracking(month, person, { money });
  if (other && !data.scorecard.length) return res.status(404).json({ error: "Employee not found" });
  const team = person ? [] : await prisma.employee.findMany({ where: { dept: PM, employmentStatus: { not: "LEFT" } }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  // One person's view: their score for the two months before, for "score over time".
  const history = person ? await Promise.all([prevMonthOf(prevMonthOf(month)), prevMonthOf(month)].map(async (m) => ({ month: m, score: (await pmTracking(m, person)).scorecard[0]?.score ?? null }))) : null;
  // The whole team: the department score for this month and the one before, and the targets behind it.
  const t = await getTargets();
  const deptScore = person ? null : { now: await deptClientScore(PM, month, t), prev: await deptClientScore(PM, prevMonthOf(month), t) };
  const targets = person ? null : { revenue: t.deptRevenue[PM] ?? 0, growth: t.pm.growth ?? t.deptClientGrowth, growthShared: t.pm.growth == null, sharedGrowth: t.deptClientGrowth, rating: t.pm.rating, coverage: t.pm.coverage, person: a.money ? t.pm.person : {} };
  res.json({ ...data, mine: mineOnly, person, history, deptScore, targets, canManage: a.manage && !person, canSeeMoney: money, me: req.user!.employeeId, team, statuses: CAMPAIGN_STATUSES, weights: WEIGHTS, adjustLimit: ADJUST_LIMIT });
});

const clientBody = z.object({
  ownerId: z.string().uuid().nullable().optional(),
  ownerIds: z.array(z.string().uuid()).max(10).optional(),
  targetCpl: z.number().positive().max(1e9).nullable().optional(),
  campaignStatus: z.enum(CAMPAIGN_STATUSES).nullable().optional(),
});
// PUT /api/departments/pm/clients/:clientId — who runs the client's ads, target cost per lead, campaign status.
export const setPmClient: RequestHandler = asyncHandler(async (req, res) => {
  const a = await accessOf(req.user!);
  if (!a.manage) return res.status(403).json({ error: "Only the Performance Marketing head or leadership can change this" });
  const parsed = clientBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request" });
  const b = parsed.data;
  const client = await prisma.client.findUnique({ where: { id: req.params.clientId }, select: { id: true, services: true, campaignBrief: { select: { targetCpl: true, campaignStatus: true } } } });
  if (!client || !client.services.includes(PM)) return res.status(404).json({ error: "Not a Performance Marketing client" });
  // ownerIds (several people) wins over the older single ownerId; [] / null = back to automatic.
  const owners = b.ownerIds ?? (b.ownerId !== undefined ? (b.ownerId ? [b.ownerId] : []) : undefined);
  if (owners?.length) {
    const ok = await prisma.employee.count({ where: { id: { in: owners }, employmentStatus: { not: "LEFT" } } });
    if (ok !== new Set(owners).size) return res.status(409).json({ error: "Someone you picked wasn't found or has left the company" });
  }
  const before = { ownerIds: (await prisma.clientAssignment.findMany({ where: { clientId: client.id, dept: PM }, select: { employeeId: true } })).map((r) => r.employeeId), targetCpl: client.campaignBrief?.targetCpl != null ? Number(client.campaignBrief.targetCpl) : null, campaignStatus: client.campaignBrief?.campaignStatus ?? null };
  const brief: { targetCpl?: number | null; campaignStatus?: string | null } = {};
  if (b.targetCpl !== undefined) brief.targetCpl = b.targetCpl;
  if (b.campaignStatus !== undefined) brief.campaignStatus = b.campaignStatus;
  if (owners) await setHandlers(PM, client.id, owners, req.user!.name);
  await prisma.$transaction([
    ...(Object.keys(brief).length ? [prisma.clientCampaignBrief.upsert({ where: { clientId: client.id }, create: { clientId: client.id, updatedBy: req.user!.name, ...brief }, update: { ...brief, updatedBy: req.user!.name } })] : []),
  ]);
  await recordAudit({ userId: req.user!.sub, action: "PM_CLIENT_SET", entityType: "Client", entityId: client.id, beforeData: before, afterData: b, ipAddress: req.ip, userAgent: req.headers["user-agent"] ?? null });
  res.json({ ok: true });
});

const adjBody = z.object({ month: z.string().regex(monthRe), points: z.number().int().min(-ADJUST_LIMIT).max(ADJUST_LIMIT), reason: z.string().trim().max(500) });
// PUT /api/departments/pm/adjustments/:employeeId — set (points 0 with no reason clears) the head's adjustment.
export const setPmAdjustment: RequestHandler = asyncHandler(async (req, res) => {
  const a = await accessOf(req.user!);
  if (!a.manage) return res.status(403).json({ error: "Only the Performance Marketing head or leadership can adjust a score" });
  const parsed = adjBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: `Points must be a whole number from -${ADJUST_LIMIT} to ${ADJUST_LIMIT}` });
  const { month, points, reason } = parsed.data;
  const empId = req.params.employeeId;
  if (empId === req.user!.employeeId && !a.leader) return res.status(403).json({ error: "You can't adjust your own score" });
  const emp = await prisma.employee.findUnique({ where: { id: empId }, select: { id: true } });
  if (!emp) return res.status(404).json({ error: "Employee not found" });
  const before = await prisma.pmScoreAdjustment.findUnique({ where: { employeeId_month: { employeeId: empId, month } } });
  if (points === 0) {
    if (before) await prisma.pmScoreAdjustment.delete({ where: { id: before.id } });
  } else {
    if (!reason) return res.status(400).json({ error: "Write a reason for the adjustment" });
    await prisma.pmScoreAdjustment.upsert({ where: { employeeId_month: { employeeId: empId, month } }, create: { employeeId: empId, month, points, reason, updatedBy: req.user!.name }, update: { points, reason, updatedBy: req.user!.name } });
  }
  await recordAudit({ userId: req.user!.sub, action: "PM_SCORE_ADJUST", entityType: "Employee", entityId: empId, beforeData: before ? { month, points: before.points, reason: before.reason } : { month, points: 0 }, afterData: { month, points, reason }, ipAddress: req.ip, userAgent: req.headers["user-agent"] ?? null });
  res.json({ ok: true });
});

// GET /api/departments/pm/overview?month=YYYY-MM — the six months up to `month`, one row each: clients, revenue (leadership and
// the head only), ad spend and leads, client rating, and the team's average score. Same access as the full tracking page.
export const getPmOverview: RequestHandler = asyncHandler(async (req, res) => {
  const month = (req.query.month as string) || istToday().slice(0, 7);
  if (!monthRe.test(month)) return res.status(400).json({ error: "month must be YYYY-MM" });
  const a = await accessOf(req.user!);
  if (!a.seeAll) return res.status(403).json({ error: "Forbidden — Performance Marketing head, team leads or leadership" });
  const tg = await getTargets();
  const months: string[] = [];
  for (let i = 5; i >= 0; i--) { const [y, m] = month.split("-").map(Number); months.push(new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7)); }
  const out = [];
  for (const m of months) {
    const t = await pmTracking(m, null, { money: a.money });
    const scored = t.scorecard.filter((s) => s.score != null);
    out.push({
      month: m, clients: t.clients.length, revenue: t.totals.revenue, spend: t.totals.spend, leads: t.totals.leads,
      rating: t.totals.rating, reviews: t.totals.reviews,
      deptScore: (await deptClientScore(PM, m, tg)).score,
      teamScore: scored.length ? Math.round(scored.reduce((s, x) => s + (x.score as number), 0) / scored.length) : null,
      people: t.scorecard.map((s) => ({ employeeId: s.employeeId, name: s.name, score: s.score, clients: s.clients, collected: s.revenue?.collected ?? null })),
    });
  }
  res.json({ months: out, canSeeMoney: a.money });
});

const pmTargetsBody = z.object({
  revenue: z.number().min(0).max(1e10).finite(),
  growth: z.number().min(0).max(100).nullable(),
  rating: z.number().min(1.5).max(5),
  coverage: z.number().min(1).max(100),
  person: z.record(z.string().uuid(), z.number().min(0).max(1e9).finite()),
});
// PUT /api/departments/pm/targets — the head or leadership: department revenue target, client growth (null = the shared
// target every department uses), rating and coverage targets, and revenue targets set by hand per person (left out = auto).
export const setPmTargets: RequestHandler = asyncHandler(async (req, res) => {
  const a = await accessOf(req.user!);
  if (!a.manage) return res.status(403).json({ error: "Only the Performance Marketing head or leadership can set these targets" });
  const parsed = pmTargetsBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid targets", details: parsed.error.flatten().fieldErrors });
  const b = parsed.data;
  const ids = Object.keys(b.person);
  if (ids.length && (await prisma.employee.count({ where: { id: { in: ids } } })) !== ids.length) return res.status(400).json({ error: "One of those people wasn't found" });
  const cur = await getTargets();
  const merged = targetsSchema.safeParse({ ...cur, deptRevenue: { ...cur.deptRevenue, [PM]: b.revenue }, pm: { growth: b.growth, rating: b.rating, coverage: b.coverage, person: b.person } });
  if (!merged.success) return res.status(400).json({ error: "Invalid targets" });
  await prisma.scoreSettings.upsert({ where: { id: 1 }, create: { id: 1, targets: merged.data, updatedBy: req.user!.name }, update: { targets: merged.data, updatedBy: req.user!.name } });
  await recordAudit({ userId: req.user!.sub, action: "PM_TARGETS_SET", entityType: "ScoreSettings", entityId: "1", beforeData: { revenue: cur.deptRevenue[PM], ...cur.pm }, afterData: b, ipAddress: req.ip, userAgent: req.headers["user-agent"] ?? null });
  res.json({ ok: true });
});
