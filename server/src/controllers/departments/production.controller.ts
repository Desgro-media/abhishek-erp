import { RequestHandler } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { recordAudit } from "../../services/audit.service";
import { notifyUser } from "../../services/taskAccess.service";
import { headedDepartments, isLeadership, ledDepartments } from "../../services/departmentAccess";
import { handlersFor, handles } from "../../services/clientAssignments";
import { getTargets, prevMonthOf } from "../../services/scores";
import { PROD, ROLES, WEIGHTS, canReview, istToday, kindForStage, productionMonth, type Caller } from "../../services/production";

/* Production department page, each person's own view, the work log (approve / ask for a re-edit / add work) and targets.
   Leadership, the Production head and its team leads see everyone; a member sees their own view. Money: leadership and the
   head for the whole team; an SMM sees the ₹ for their own clients. */

const monthRe = /^\d{4}-\d{2}$/;
const ymd = (d: Date) => d.toISOString().slice(0, 10);

async function accessOf(u: Caller) {
  const leader = await isLeadership(u);
  const head = (await headedDepartments(u)).includes(PROD);
  const lead = (await ledDepartments(u)).includes(PROD);
  let member = false;
  if (u.employeeId) {
    const e = await prisma.employee.findUnique({ where: { id: u.employeeId }, select: { dept: true } });
    member = e?.dept === PROD || (await prisma.clientAssignment.count({ where: { dept: PROD, employeeId: u.employeeId } })) > 0 || (await prisma.productionWork.count({ where: { employeeId: u.employeeId } })) > 0;
  }
  return { leader, head, lead, member, seeAll: leader || head || lead, manage: leader || head, money: leader || head };
}

const workShape = (w: { id: string; kind: string; title: string; videos: number; status: string; redos: number; note: string | null; link: string | null; added: boolean; taskId: string | null; dueDate: Date | null; doneDate: Date; clientId: string; client: { name: string }; employeeId: string; employee: { name: string }; reviewedBy: string | null }) => ({
  id: w.id, kind: w.kind, title: w.title, videos: w.videos, status: w.status, redos: w.redos, note: w.note, link: w.link, added: w.added, taskId: w.taskId,
  due: w.dueDate ? ymd(w.dueDate) : null, done: ymd(w.doneDate), clientId: w.clientId, client: w.client.name, employeeId: w.employeeId, person: w.employee.name, reviewedBy: w.reviewedBy,
});
const workInclude = { client: { select: { name: true } }, employee: { select: { name: true } } } as const;

// GET /api/departments/production/overview?month=YYYY-MM[&employee=<id>][&mine=1]
export const productionOverview: RequestHandler = asyncHandler(async (req, res) => {
  const month = (req.query.month as string) || istToday().slice(0, 7);
  if (!monthRe.test(month)) return res.status(400).json({ error: "month must be YYYY-MM" });
  const a = await accessOf(req.user!);
  const other = typeof req.query.employee === "string" && req.query.employee ? req.query.employee : null;
  if (other && !a.seeAll) return res.status(403).json({ error: "Only the Production head, team leads or leadership can open someone else's view" });
  if (!a.seeAll && !a.member) return res.status(403).json({ error: "Forbidden — Production only" });
  const mineOnly = !other && (!a.seeAll || req.query.mine === "1");
  if (mineOnly && !req.user!.employeeId) return res.status(403).json({ error: "Your login isn't linked to an employee" });
  const personId = other ?? (mineOnly ? req.user!.employeeId! : null);

  const t = await getTargets();
  const prev = prevMonthOf(month);
  const [now, before] = await Promise.all([productionMonth(month, t), productionMonth(prev, t)]);
  const prevScore = new Map(before.people.map((p) => [p.employeeId, p.score]));

  // Work waiting for approval (any month) that the caller may approve.
  const waiting = await prisma.productionWork.findMany({ where: { status: "SUBMITTED" }, include: workInclude, orderBy: { doneDate: "asc" } });
  const reviewHandlers = await handlersFor(PROD, [...new Set(waiting.map((w) => w.clientId))]);
  const approvals = waiting.filter((w) => a.manage || (req.user!.employeeId && w.employeeId !== req.user!.employeeId && handles(reviewHandlers.get(w.clientId), req.user!.employeeId))).map(workShape);

  if (!personId) {
    const money = a.money;
    return res.json({
      month, mine: false, person: null, canManage: a.manage, canSeeMoney: money, me: req.user!.employeeId, weights: WEIGHTS, roles: ROLES,
      targets: { revenue: t.deptRevenue[PROD] ?? 0, growth: t.production.growth ?? t.deptClientGrowth, growthShared: t.production.growth == null, editor: t.production.editor, videographer: t.production.videographer, person: money ? t.production.person : {}, role: t.production.role },
      dept: { ...now.dept, collected: money ? now.dept.collected : null, score: now.deptScore, prevScore: before.deptScore.score },
      people: now.people.filter((p) => p.inDept || p.clients || p.submitted).map((p) => ({ ...p, collected: money ? p.collected : null, outstanding: money ? p.outstanding : null, target: p.role === "SMM" && !money ? null : p.target, prevScore: prevScore.get(p.employeeId) ?? null })),
      clients: now.clients.map((c) => ({ ...c, collected: money ? c.collected : null, outstanding: money ? c.outstanding : null })),
      approvals,
    });
  }

  const me = now.people.find((p) => p.employeeId === personId);
  if (!me) {
    if (other) return res.status(404).json({ error: "Not in Production" });
  }
  const pp = me ?? null;
  // History: the two months before, for "score over time".
  const pp2 = (await productionMonth(prevMonthOf(prev), t)).people.find((p) => p.employeeId === personId);
  const history = [{ month: prevMonthOf(prev), score: pp2?.score ?? null }, { month: prev, score: prevScore.get(personId) ?? null }, { month, score: pp?.score ?? null }];
  // An SMM sees their own clients with ₹; anyone else sees the team's videos by client, without money.
  const isSmm = pp?.role === "SMM";
  const money = isSmm && (mineOnly || a.money);
  const clients = isSmm ? now.clients.filter((c) => pp!.clientIds.includes(c.id)).map((c) => ({ ...c, collected: money ? c.collected : null, outstanding: money ? c.outstanding : null }))
    : now.clients.filter((c) => c.edited || c.shot).map((c) => ({ ...c, collected: null, outstanding: null }));
  // Open Production cards assigned to them, and their own work this month plus anything still waiting or sent back.
  const emp = await prisma.employee.findUnique({ where: { id: personId }, select: { user: { select: { id: true } } } });
  const cards = emp?.user ? await prisma.clientTask.findMany({ where: { service: PROD, assigneeUserId: emp.user.id, status: { not: "DONE" } }, include: { client: { select: { name: true } } }, orderBy: { dueAt: "asc" } }) : [];
  const work = await prisma.productionWork.findMany({
    where: { employeeId: personId, OR: [{ doneDate: { gte: new Date(`${month}-01T00:00:00Z`) } }, { status: { in: ["SUBMITTED", "REDO"] } }] },
    include: workInclude, orderBy: { doneDate: "desc" },
  });
  const redoCards = new Set(work.filter((w) => w.status === "REDO" && w.taskId).map((w) => w.taskId!));
  res.json({
    month, mine: mineOnly, person: pp ? { ...pp, collected: money ? pp.collected : null, outstanding: money ? pp.outstanding : null, target: pp.role === "SMM" && !money ? null : pp.target, prevScore: prevScore.get(personId) ?? null } : null,
    canSeeMoney: money, canManage: false, me: req.user!.employeeId, weights: WEIGHTS, history, growth: t.production.growth ?? t.deptClientGrowth,
    clients,
    tasks: cards.map((c) => ({ id: c.id, title: c.title, clientId: c.clientId, client: c.client.name, stage: c.stage, status: c.status, due: ymd(c.dueAt), kind: kindForStage(c.stage), redo: redoCards.has(c.id), type: c.taskType })),
    work: work.map(workShape),
    approvals: approvals.filter((w) => mineOnly ? w.employeeId !== personId : true).filter((w) => !mineOnly || a.manage || pp?.clientIds.includes(w.clientId)),
  });
});

const targetsBody = z.object({
  revenue: z.number().min(0).max(1e10).optional(),
  growth: z.number().min(1).max(1000).nullable().optional(),
  editor: z.number().int().min(1).max(10000).optional(),
  videographer: z.number().int().min(1).max(10000).optional(),
  person: z.record(z.string().uuid(), z.number().min(0).max(1e10)).optional(),
  role: z.record(z.string().uuid(), z.enum(ROLES)).optional(),
});
// PUT /api/departments/production/targets — the head or leadership.
export const setProductionTargets: RequestHandler = asyncHandler(async (req, res) => {
  const a = await accessOf(req.user!);
  if (!a.manage) return res.status(403).json({ error: "Only the Production head or leadership can set targets" });
  const parsed = targetsBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid targets" });
  const b = parsed.data;
  const row = await prisma.scoreSettings.findUnique({ where: { id: 1 } });
  const cur = (row?.targets ?? {}) as Record<string, any>;
  const before = { deptRevenue: cur.deptRevenue?.[PROD], production: cur.production ?? null };
  const production = { ...(cur.production ?? {}),
    ...(b.growth !== undefined ? { growth: b.growth } : {}), ...(b.editor !== undefined ? { editor: b.editor } : {}), ...(b.videographer !== undefined ? { videographer: b.videographer } : {}),
    ...(b.person ? { person: b.person } : {}), ...(b.role ? { role: b.role } : {}) };
  const next = { ...cur, production, ...(b.revenue !== undefined ? { deptRevenue: { ...(cur.deptRevenue ?? {}), [PROD]: b.revenue } } : {}) };
  await prisma.scoreSettings.upsert({ where: { id: 1 }, create: { id: 1, targets: next, updatedBy: req.user!.name }, update: { targets: next, updatedBy: req.user!.name } });
  await recordAudit({ userId: req.user!.sub, action: "PRODUCTION_TARGETS_SET", entityType: "ScoreSettings", entityId: "1", beforeData: before, afterData: b, ipAddress: req.ip, userAgent: req.headers["user-agent"] ?? null });
  res.json({ ok: true });
});

const addBody = z.object({
  clientId: z.string().uuid(), kind: z.enum(["SHOOT", "EDIT"]), title: z.string().trim().min(1).max(200),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), videos: z.number().int().min(1).max(20).default(1),
  link: z.string().trim().max(500).optional().nullable(),
});
// POST /api/departments/production/work — "Add work": a shoot or edit done off the board, for yourself, waiting for approval.
export const addProductionWork: RequestHandler = asyncHandler(async (req, res) => {
  const a = await accessOf(req.user!);
  if (!req.user!.employeeId) return res.status(403).json({ error: "Your login isn't linked to an employee" });
  if (!a.member && !a.seeAll) return res.status(403).json({ error: "Forbidden — Production only" });
  const parsed = addBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose a client, add a title and a date" });
  const b = parsed.data;
  if (b.date > istToday()) return res.status(400).json({ error: "The date can't be in the future" });
  if (b.link && !/^https?:\/\//i.test(b.link)) return res.status(400).json({ error: "The link must start with http:// or https://" });
  const client = await prisma.client.findUnique({ where: { id: b.clientId }, select: { id: true, services: true } });
  if (!client || !client.services.includes(PROD)) return res.status(404).json({ error: "That client doesn't take Production" });
  const day = new Date(`${b.date}T00:00:00Z`);
  const w = await prisma.productionWork.create({ data: { clientId: client.id, employeeId: req.user!.employeeId, kind: b.kind, title: b.title, videos: b.videos, dueDate: day, doneDate: day, link: b.link || null, added: true }, include: workInclude });
  await recordAudit({ userId: req.user!.sub, action: "PRODUCTION_WORK_ADD", entityType: "ProductionWork", entityId: w.id, afterData: b, ipAddress: req.ip, userAgent: req.headers["user-agent"] ?? null });
  res.status(201).json({ work: workShape(w) });
});

const reviewBody = z.object({ action: z.enum(["approve", "redo"]), note: z.string().trim().max(500).optional() });
// PUT /api/departments/production/work/:id — approve, or send back for a re-edit (with a note). Someone who handles the client,
// the head or leadership; never your own work (unless head or leadership).
export const reviewProductionWork: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = reviewBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request" });
  const { action, note } = parsed.data;
  if (action === "redo" && !note) return res.status(400).json({ error: "Say what needs changing" });
  const w = await prisma.productionWork.findUnique({ where: { id: req.params.id }, include: { ...workInclude, employee: { select: { name: true, user: { select: { id: true } } } } } });
  if (!w) return res.status(404).json({ error: "Not found" });
  const a = await accessOf(req.user!);
  if (!(await canReview(req.user!, w.clientId, a.leader, a.head))) return res.status(403).json({ error: "Only someone who handles this client, the Production head or leadership can approve" });
  if (w.employeeId === req.user!.employeeId && !a.manage) return res.status(403).json({ error: "You can't approve your own work" });
  if (w.status !== "SUBMITTED") return res.status(409).json({ error: w.status === "APPROVED" ? "Already approved" : "Already sent back for a re-edit" });
  const updated = await prisma.productionWork.update({
    where: { id: w.id },
    data: action === "approve" ? { status: "APPROVED", note: null, reviewedBy: req.user!.name, reviewedAt: new Date() } : { status: "REDO", redos: { increment: 1 }, note, reviewedBy: req.user!.name, reviewedAt: new Date() },
    include: workInclude,
  });
  // Sent back: the card goes back into the person's open tasks (same column) so they can resubmit.
  if (action === "redo" && w.taskId) await prisma.clientTask.updateMany({ where: { id: w.taskId, status: "DONE" }, data: { status: "IN_PROGRESS", doneAt: null } });
  await notifyUser(w.employee.user?.id, action === "approve"
    ? { kind: "PRODUCTION_APPROVED", title: "Your work was approved", body: `${w.title} — ${w.client.name}`, link: "workspace/production" }
    : { kind: "PRODUCTION_REDO", title: "A re-edit was asked for", body: `${w.title} — ${w.client.name}: ${note}`, link: "workspace/production" }, req.user!.sub);
  await recordAudit({ userId: req.user!.sub, action: action === "approve" ? "PRODUCTION_WORK_APPROVE" : "PRODUCTION_WORK_REDO", entityType: "ProductionWork", entityId: w.id, beforeData: { status: w.status }, afterData: { status: updated.status, note }, ipAddress: req.ip, userAgent: req.headers["user-agent"] ?? null });
  res.json({ work: workShape(updated) });
});

// DELETE /api/departments/production/work/:id — the person who added it while it's still waiting, or the head / leadership.
export const deleteProductionWork: RequestHandler = asyncHandler(async (req, res) => {
  const w = await prisma.productionWork.findUnique({ where: { id: req.params.id } });
  if (!w) return res.status(404).json({ error: "Not found" });
  const a = await accessOf(req.user!);
  const own = w.employeeId === req.user!.employeeId && w.status === "SUBMITTED";
  if (!own && !a.manage) return res.status(403).json({ error: "Only the person who submitted it (while it's waiting) or the head can remove it" });
  await prisma.productionWork.delete({ where: { id: w.id } });
  await recordAudit({ userId: req.user!.sub, action: "PRODUCTION_WORK_DELETE", entityType: "ProductionWork", entityId: w.id, beforeData: { title: w.title, kind: w.kind, status: w.status, videos: w.videos }, ipAddress: req.ip, userAgent: req.headers["user-agent"] ?? null });
  res.status(204).send();
});
