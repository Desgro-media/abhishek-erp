import type { ProductionWorkKind } from "@prisma/client";
import { prisma } from "../db/prisma";
import { handlersFor, handles, revenueByClient, shareOf, type Handler } from "./clientAssignments";
import { deptClientScore, elapsedShare, getTargets, prevMonthOf, weightedScore, type Part, type Score, type Targets } from "./scores";

/* Production department: who does what, and how each person is scored for a month.

   Roles come from the job title (SMM / Editor / Videographer / Writer) unless the head set one by hand.
     SMM           Revenue vs target 50 · Client satisfaction 30 · Client growth 20
                   (their clients = the clients they handle in Production; a shared client's revenue is split equally)
     Editor        Videos vs target 50 · On time 30 · Approved without a re-edit 20
     Videographer  Videos (shot + edited) vs target 60 · On time 40
     Writer        freelance, not scored
   Videos come from the work log (ProductionWork): only approved work counts toward the target; on time and re-edits look at
   everything submitted that month. Targets in the month in progress are paced by how much of it has gone. */

export const PROD = "Production";
export const ROLES = ["SMM", "Editor", "Videographer", "Writer"] as const;
export type ProdRole = (typeof ROLES)[number] | "Other";
export const WEIGHTS = {
  SMM: { revenue: 50, satisfaction: 30, growth: 20 },
  Editor: { videos: 50, onTime: 30, firstTime: 20 },
  Videographer: { videos: 60, onTime: 40 },
} as const;

export function roleOf(title: string, override?: string | null): ProdRole {
  if (override && (ROLES as readonly string[]).includes(override)) return override as ProdRole;
  if (/\bSMM\b|social media/i.test(title)) return "SMM";
  if (/editor/i.test(title)) return "Editor";
  if (/video\s*graph|photo\s*graph|camera|cinematograph|shoot/i.test(title)) return "Videographer";
  if (/writer|script/i.test(title)) return "Writer";
  return "Other";
}

/** A Production board column a finished step is logged from: a shoot (the "Production" column) or an edit. */
export function kindForStage(stage: string | null | undefined): ProductionWorkKind | null {
  if (!stage) return null;
  if (/edit/i.test(stage)) return "EDIT";
  if (/^production$|shoot/i.test(stage.trim())) return "SHOOT";
  return null;
}

export const istToday = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const monthEnd = (m: string) => { const [y, mo] = m.split("-").map(Number); return new Date(Date.UTC(y, mo, 0)); };
const monthStart = (m: string) => new Date(`${m}-01T00:00:00Z`);
const cap = (x: number) => Math.max(0, Math.min(1, x));
const round2 = (n: number) => Math.round(n * 100) / 100;
const shortInr = (n: number) => { n = Math.round(n || 0); return n >= 100000 ? "₹" + (n / 100000).toFixed(2).replace(/\.?0+$/, "") + "L" : n >= 1000 ? "₹" + Math.round(n / 1000) + "K" : "₹" + n; };
const Mon = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleString("en-US", { month: "short", timeZone: "UTC" });

/* The card's assignee marked their step Done (My Tasks / the board). Log a shoot or edit for them, waiting for approval.
   A card already logged for that person and step is not logged twice; one sent back for a re-edit goes back to waiting. */
export async function logStepDone(task: { id: string; clientId: string; title: string; service: string | null; stage: string | null; dueAt: Date; assigneeUserId: string | null }) {
  if (task.service !== PROD || !task.assigneeUserId) return null;
  const kind = kindForStage(task.stage);
  if (!kind) return null;
  const user = await prisma.user.findUnique({ where: { id: task.assigneeUserId }, select: { employeeId: true } });
  if (!user?.employeeId) return null;
  const existing = await prisma.productionWork.findFirst({ where: { taskId: task.id, employeeId: user.employeeId, kind }, orderBy: { createdAt: "desc" } });
  if (existing) {
    if (existing.status === "REDO") await prisma.productionWork.update({ where: { id: existing.id }, data: { status: "SUBMITTED" } });
    return existing.id;
  }
  const w = await prisma.productionWork.create({ data: { clientId: task.clientId, taskId: task.id, employeeId: user.employeeId, kind, title: task.title, dueDate: task.dueAt, doneDate: new Date(`${istToday()}T00:00:00Z`) } });
  return w.id;
}

export type Caller = { sub: string; name: string; roles?: string[]; employeeId: string | null };

type Staff = { id: string; employeeCode: string; name: string; role: string; dept: string; userId: string | null };
type WorkRow = { id: string; clientId: string; employeeId: string; kind: ProductionWorkKind; videos: number; status: string; redos: number; dueDate: Date | null; doneDate: Date };

export interface PersonRow {
  employeeId: string; id: string; name: string; title: string; role: ProdRole; roleSetByHand: boolean; inDept: boolean;
  target: number | null; targetSetByHand: boolean;
  // SMM
  clients: number; clientIds: string[]; collected: number; outstanding: number; rating: number | null; rated: number; prevClients: number | null;
  // Editors and videographers
  done: number; shot: number; edited: number; pending: number; onTime: number | null; reedits: number; submitted: number;
  score: number | null; parts: Part[];
}

export async function productionMonth(month: string, t?: Targets) {
  t = t ?? (await getTargets());
  const prev = prevMonthOf(month);
  const live = (m: string) => prisma.client.findMany({ where: { services: { has: PROD }, onboardedAt: { lte: monthEnd(m) }, status: "ACTIVE", archivedAt: null }, select: { id: true, name: true, accountManager: true }, orderBy: { name: "asc" } });
  const [clients, prevClients] = await Promise.all([live(month), live(prev)]);
  const [handlers, prevHandlers] = await Promise.all([handlersFor(PROD, clients.map((c) => c.id)), handlersFor(PROD, prevClients.map((c) => c.id))]);
  const [revenue, feedback, work] = await Promise.all([
    revenueByClient(PROD, month, clients.map((c) => c.id)),
    prisma.clientFeedback.findMany({ where: { dept: PROD, month }, select: { clientId: true, rating: true } }),
    prisma.productionWork.findMany({ where: { doneDate: { gte: monthStart(month), lte: monthEnd(month) } }, select: { id: true, clientId: true, employeeId: true, kind: true, videos: true, status: true, redos: true, dueDate: true, doneDate: true } }) as Promise<WorkRow[]>,
  ]);
  const ratingOf = new Map<string, number>();
  const byClient = new Map<string, number[]>();
  feedback.forEach((f) => byClient.set(f.clientId, [...(byClient.get(f.clientId) ?? []), f.rating]));
  byClient.forEach((rs, id) => ratingOf.set(id, round2(rs.reduce((a, b) => a + b, 0) / rs.length)));

  const handlerIds = [...handlers.values()].flat().map((h) => h.id);
  const staffRaw = await prisma.employee.findMany({
    where: { OR: [{ dept: PROD, employmentStatus: { not: "LEFT" } }, { id: { in: [...new Set([...handlerIds, ...work.map((w) => w.employeeId)])] } }] },
    select: { id: true, employeeCode: true, name: true, role: true, dept: true, user: { select: { id: true } } },
    orderBy: { name: "asc" },
  });
  const staff: Staff[] = staffRaw.map((e) => ({ id: e.id, employeeCode: e.employeeCode, name: e.name, role: e.role, dept: e.dept, userId: e.user?.id ?? null }));
  const P = t.production, paced = elapsedShare(month), growthT = P.growth ?? t.deptClientGrowth;
  const roleFor = (e: Staff) => roleOf(e.role, P.role[e.id]);
  // SMMs' revenue targets: set by hand, otherwise an equal share of what's left of the department target.
  const smms = staff.filter((e) => roleFor(e) === "SMM" && (e.dept === PROD || handlerIds.includes(e.id)));
  const deptTarget = t.deptRevenue[PROD] ?? 0;
  const manualSmm = smms.filter((e) => P.person[e.id] != null);
  const autoSmm = smms.length - manualSmm.length;
  const smmShare = autoSmm ? Math.max(0, deptTarget - manualSmm.reduce((s, e) => s + P.person[e.id], 0)) / autoSmm : 0;

  const people: PersonRow[] = staff.map((e) => {
    const role = roleFor(e);
    const mine = clients.filter((c) => handles(handlers.get(c.id), e.id));
    const share = (id: string) => shareOf(handlers.get(id), e.id);
    const collected = Math.round(mine.reduce((s, c) => s + (revenue.get(c.id)?.collected ?? 0) * share(c.id), 0));
    const outstanding = Math.round(mine.reduce((s, c) => s + (revenue.get(c.id)?.outstanding ?? 0) * share(c.id), 0));
    const ratings = mine.map((c) => ratingOf.get(c.id)).filter((r): r is number => r != null);
    const avg = ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : null;
    const was = prevClients.filter((c) => handles(prevHandlers.get(c.id), e.id)).length;

    const w = work.filter((x) => x.employeeId === e.id);
    const ok = w.filter((x) => x.status === "APPROVED");
    const sum = (list: WorkRow[]) => list.reduce((s, x) => s + x.videos, 0);
    const shot = sum(ok.filter((x) => x.kind === "SHOOT")), edited = sum(ok.filter((x) => x.kind === "EDIT"));
    const dated = w.filter((x) => x.dueDate);
    const onTime = dated.length ? Math.round((100 * dated.filter((x) => ymd(x.doneDate) <= ymd(x.dueDate!)).length) / dated.length) : null;
    const edits = w.filter((x) => x.kind === "EDIT");
    const reedits = edits.reduce((s, x) => s + x.redos, 0);
    const manual = P.person[e.id];
    const target = role === "SMM" ? (manual ?? smmShare) : role === "Editor" ? (manual ?? P.editor) : role === "Videographer" ? (manual ?? P.videographer) : null;

    let parts: Part[] = [];
    if (role === "SMM") {
      const due = (target ?? 0) * paced;
      parts = [
        { key: "revenue", label: "Revenue", w: WEIGHTS.SMM.revenue, v: due > 0 ? cap(collected / due) : null, detail: target ? `${shortInr(collected)} of ${shortInr(target)}${paced < 1 ? ` · ${Math.round(paced * 100)}% of the month gone` : ""}` : "No revenue target" },
        { key: "satisfaction", label: "Client satisfaction", w: WEIGHTS.SMM.satisfaction, v: avg == null ? null : avg / 5, detail: avg == null ? "No ratings yet" : `${avg.toFixed(1)}★ from ${ratings.length} of ${mine.length} client${mine.length === 1 ? "" : "s"}` },
        { key: "growth", label: "Client growth", w: WEIGHTS.SMM.growth, v: !mine.length && !was ? null : was === 0 ? 1 : cap(((mine.length - was) / was) * 100 / growthT), detail: !mine.length && !was ? "No clients either month" : `${mine.length} client${mine.length === 1 ? "" : "s"} vs ${was} in ${Mon(prevMonthOf(month))} · target +${growthT}%` },
      ];
    } else if (role === "Editor" || role === "Videographer") {
      const done = shot + edited, due = (target ?? 0) * paced;
      const videos: Part = { key: "videos", label: "Videos", w: role === "Editor" ? WEIGHTS.Editor.videos : WEIGHTS.Videographer.videos, v: due > 0 ? cap(done / due) : null, detail: `${shot && edited ? `${shot} shot + ${edited} edited = ` : ""}${done} of ${target}${paced < 1 ? ` · ${Math.round(target! * paced)} due by today` : ""}` };
      const time: Part = { key: "onTime", label: "On time", w: role === "Editor" ? WEIGHTS.Editor.onTime : WEIGHTS.Videographer.onTime, v: onTime == null ? null : onTime / 100, detail: onTime == null ? "Nothing with a due date yet" : `${onTime}% delivered on time` };
      parts = role === "Editor"
        ? [videos, time, { key: "firstTime", label: "Approved first time", w: WEIGHTS.Editor.firstTime, v: edits.length ? cap(1 - reedits / Math.max(1, sum(edits))) : null, detail: edits.length ? `${reedits} re-edit${reedits === 1 ? "" : "s"} on ${sum(edits)} video${sum(edits) === 1 ? "" : "s"}` : "No edits yet" }]
        : [videos, time];
    }
    return {
      employeeId: e.id, id: e.employeeCode, name: e.name, title: e.role, role, roleSetByHand: !!P.role[e.id], inDept: e.dept === PROD,
      target: target == null ? null : Math.round(target), targetSetByHand: manual != null,
      clients: mine.length, clientIds: mine.map((c) => c.id), collected, outstanding, rating: avg == null ? null : round2(avg), rated: ratings.length, prevClients: was,
      done: shot + edited, shot, edited, pending: sum(w.filter((x) => x.status === "SUBMITTED")), onTime, reedits, submitted: sum(w),
      score: parts.length ? weightedScore(parts) : null, parts,
    };
  });

  const approvedFor = (clientId: string, kind: ProductionWorkKind) => work.filter((x) => x.clientId === clientId && x.kind === kind && x.status === "APPROVED").reduce((s, x) => s + x.videos, 0);
  const clientRows = clients.map((c) => ({
    id: c.id, name: c.name, accountManager: c.accountManager ?? "",
    handlers: (handlers.get(c.id) ?? []) as Handler[],
    rating: ratingOf.get(c.id) ?? null,
    collected: Math.round(revenue.get(c.id)?.collected ?? 0), outstanding: Math.round(revenue.get(c.id)?.outstanding ?? 0),
    edited: approvedFor(c.id, "EDIT"), shot: approvedFor(c.id, "SHOOT"),
  }));
  const deptScore: Score = await deptClientScore(PROD, month, t);
  return {
    month, people, clients: clientRows, deptScore,
    dept: {
      collected: clientRows.reduce((s, c) => s + c.collected, 0), target: deptTarget,
      edited: clientRows.reduce((s, c) => s + c.edited, 0), shot: clientRows.reduce((s, c) => s + c.shot, 0),
      clients: clients.length, prevClients: prevClients.length, growth: growthT,
    },
  };
}

/** Who may approve or send back a piece of work: leadership, the Production head, or someone who handles that client. */
export async function canReview(u: Caller, clientId: string, isLeader: boolean, isHead: boolean) {
  if (isLeader || isHead) return true;
  if (!u.employeeId) return false;
  return handles((await handlersFor(PROD, [clientId])).get(clientId), u.employeeId);
}
