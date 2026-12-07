/**
 * Production: access, the work log (card step Done → waiting → re-edit → approved; Add work), and each role's monthly score.
 *   TEST_DATABASE_URL=postgresql://.../desgro_erp_test npm run test:e2e
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const testDbUrl = process.env.TEST_DATABASE_URL;
if (!testDbUrl || !/\/[^/?]*test[^/?]*(\?|$)/i.test(testDbUrl)) {
  console.error("Refusing to run: set TEST_DATABASE_URL to a database whose name contains 'test'.");
  process.exit(1);
}
process.env.DATABASE_URL = testDbUrl;
process.env.NODE_ENV = "test";
process.env.JWT_ACCESS_SECRET ||= "x".repeat(40);

const PROD = "Production";
const MONTH = "2026-08";
let server: Server;
let base: string;
let prisma: typeof import("../src/db/prisma").prisma;
const run = `pr${Date.now().toString(36)}`;
const created = { users: [] as string[], employees: [] as string[], clients: [] as string[] };
let savedHead: { employeeId: string | null } | null = null;
let savedTargets: unknown = undefined;
let tok: Record<"admin" | "head" | "smm" | "editor" | "video" | "outsider", string>;
let emp: Record<"head" | "smm" | "editor" | "video", string>;
let A = "", B = "", cardId = "";

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  ({ prisma } = await import("../src/db/prisma"));
  const { app } = await import("../src/app");
  const { signAccessToken } = await import("../src/utils/tokens");
  const row = await prisma.departmentHead.findUnique({ where: { dept: PROD } });
  savedHead = row ? { employeeId: row.employeeId } : null;
  savedTargets = (await prisma.scoreSettings.findUnique({ where: { id: 1 } }))?.targets ?? null;

  const mkEmp = async (label: string, dept: string, title: string) => {
    const e = await prisma.employee.create({ data: { employeeCode: `PRT-${run}-${created.employees.length}`, name: `${label} ${run}`, dept, role: title, joinedAt: new Date("2025-01-01"), email: `${label}-${run}@test.local`, salary: 0, empType: "PERMANENT", employmentStatus: "ACTIVE" } });
    created.employees.push(e.id);
    return e;
  };
  const mkTok = async (label: string, roles: any[], e: { id: string; dept: string } | null) => {
    const u = await prisma.user.create({ data: { name: `${label} ${run}`, email: `${label}-u-${run}@test.local`, passwordHash: "x", roles, employeeId: e?.id ?? null } });
    created.users.push(u.id);
    return signAccessToken({ sub: u.id, email: u.email, name: u.name, roles, department: e?.dept ?? null, employeeId: e?.id ?? null });
  };
  const head = await mkEmp("prhead", PROD, "Head · SMM"), smm = await mkEmp("prsmm", PROD, "SMM"), editor = await mkEmp("predit", PROD, "Video Editor"), video = await mkEmp("prvid", PROD, "Videographer"), outsider = await mkEmp("prweb", "Web Development", "Developer");
  emp = { head: head.id, smm: smm.id, editor: editor.id, video: video.id };
  tok = {
    admin: await mkTok("admin", ["ADMIN"], null),
    head: await mkTok("prhead", ["EMPLOYEE"], head), smm: await mkTok("prsmm", ["EMPLOYEE"], smm),
    editor: await mkTok("predit", ["EMPLOYEE"], editor), video: await mkTok("prvid", ["EMPLOYEE"], video),
    outsider: await mkTok("prweb", ["EMPLOYEE"], outsider),
  };
  await prisma.departmentHead.upsert({ where: { dept: PROD }, create: { dept: PROD, employeeId: head.id, updatedBy: "t" }, update: { employeeId: head.id } });

  // A: with us since July, shared by the head and the SMM. B: new in August, the SMM's alone.
  const a = await prisma.client.create({ data: { clientCode: `PRA-${run}`, name: `Alpha ${run}`, services: [PROD], status: "ACTIVE", onboardedAt: new Date("2026-07-01") } });
  const b = await prisma.client.create({ data: { clientCode: `PRB-${run}`, name: `Beta ${run}`, services: [PROD], status: "ACTIVE", onboardedAt: new Date("2026-08-10") } });
  created.clients.push(a.id, b.id); A = a.id; B = b.id;
  await prisma.clientAssignment.createMany({ data: [{ clientId: A, dept: PROD, employeeId: head.id, updatedBy: "t" }, { clientId: A, dept: PROD, employeeId: smm.id, updatedBy: "t" }, { clientId: B, dept: PROD, employeeId: smm.id, updatedBy: "t" }] });
  await prisma.clientFeedback.create({ data: { clientId: A, dept: PROD, month: MONTH, rating: 4, via: "t", by: "t", date: new Date("2026-08-20") } });
  await prisma.clientFeedback.create({ data: { clientId: B, dept: PROD, month: MONTH, rating: 5, via: "t", by: "t", date: new Date("2026-08-21") } });
  // The editor's August: 10 videos on time, 2 late after one re-edit.
  await prisma.productionWork.create({ data: { clientId: A, employeeId: editor.id, kind: "EDIT", title: `ten ${run}`, videos: 10, dueDate: new Date("2026-08-10"), doneDate: new Date("2026-08-09"), status: "APPROVED" } });
  await prisma.productionWork.create({ data: { clientId: B, employeeId: editor.id, kind: "EDIT", title: `two ${run}`, videos: 2, dueDate: new Date("2026-08-20"), doneDate: new Date("2026-08-22"), status: "APPROVED", redos: 1 } });

  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

after(async () => {
  await prisma.clientTask.deleteMany({ where: { title: { contains: run } } });
  await prisma.client.deleteMany({ where: { id: { in: created.clients } } });
  if (savedHead) await prisma.departmentHead.update({ where: { dept: PROD }, data: { employeeId: savedHead.employeeId } });
  else await prisma.departmentHead.deleteMany({ where: { dept: PROD } });
  if (savedTargets === null) await prisma.scoreSettings.deleteMany({ where: { id: 1 } });
  else await prisma.scoreSettings.update({ where: { id: 1 }, data: { targets: savedTargets as any } });
  await prisma.user.deleteMany({ where: { id: { in: created.users } } });
  await prisma.employee.deleteMany({ where: { id: { in: created.employees } } });
  server?.close();
  await prisma.$disconnect();
});

test("access: outsiders refused; members see only their own view; head sets targets", async () => {
  assert.equal((await call("GET", `/departments/production/overview?month=${MONTH}`, tok.outsider)).status, 403);
  const own = await call("GET", `/departments/production/overview?month=${MONTH}`, tok.editor);
  assert.equal(own.status, 200); assert.equal(own.body.mine, true); assert.equal(own.body.person.employeeId, emp.editor);
  assert.equal((await call("GET", `/departments/production/overview?month=${MONTH}&employee=${emp.smm}`, tok.editor)).status, 403);
  assert.equal((await call("PUT", `/departments/production/targets`, tok.smm, { editor: 10 })).status, 403);
  const r = await call("PUT", `/departments/production/targets`, tok.head, { growth: 10, person: { [emp.head]: 0, [emp.smm]: 0, [emp.editor]: 24, [emp.video]: 30 } });
  assert.equal(r.status, 200);
});

test("a card's edit step: Done logs it, the SMM asks for a re-edit, resubmitted, then approved", async () => {
  const editorUser = await prisma.user.findFirst({ where: { employeeId: emp.editor } });
  const card = await prisma.clientTask.create({ data: { clientId: A, title: `R1 reel ${run}`, service: PROD, stage: "Edit", status: "IN_PROGRESS", assignedTo: `predit ${run}`, assigneeUserId: editorUser!.id, dueAt: new Date(Date.now() + 86400_000) } });
  cardId = card.id;
  assert.equal((await call("PATCH", `/crm/tasks/${cardId}`, tok.editor, { status: "DONE" })).status, 200);
  let w = await prisma.productionWork.findFirst({ where: { taskId: cardId } });
  assert.equal(w?.status, "SUBMITTED"); assert.equal(w?.kind, "EDIT"); assert.equal(w?.employeeId, emp.editor);

  assert.equal((await call("PUT", `/departments/production/work/${w!.id}`, tok.video, { action: "approve" })).status, 403, "not their client");
  assert.equal((await call("PUT", `/departments/production/work/${w!.id}`, tok.editor, { action: "approve" })).status, 403, "not your own work");
  assert.equal((await call("PUT", `/departments/production/work/${w!.id}`, tok.smm, { action: "redo" })).status, 400, "a re-edit needs a note");
  assert.equal((await call("PUT", `/departments/production/work/${w!.id}`, tok.smm, { action: "redo", note: "Shorter intro" })).status, 200);
  assert.equal((await prisma.clientTask.findUnique({ where: { id: cardId } }))?.status, "IN_PROGRESS", "the card goes back to the editor");
  const mine = await call("GET", `/departments/production/overview`, tok.editor);
  assert.ok(mine.body.tasks.some((t: any) => t.id === cardId && t.redo));

  assert.equal((await call("PATCH", `/crm/tasks/${cardId}`, tok.editor, { status: "DONE" })).status, 200);
  assert.equal(await prisma.productionWork.count({ where: { taskId: cardId } }), 1, "not logged twice");
  w = await prisma.productionWork.findFirst({ where: { taskId: cardId } });
  assert.equal(w?.status, "SUBMITTED"); assert.equal(w?.redos, 1);
  const smmView = await call("GET", `/departments/production/overview`, tok.smm);
  assert.ok(smmView.body.approvals.some((x: any) => x.id === w!.id), "waiting for the SMM's approval");
  assert.equal((await call("PUT", `/departments/production/work/${w!.id}`, tok.smm, { action: "approve" })).status, 200);
  assert.equal((await prisma.productionWork.findUnique({ where: { id: w!.id } }))?.status, "APPROVED");
});

test("add work: off-board shoot waits for approval; only the adder (while waiting) or the head removes it", async () => {
  assert.equal((await call("POST", `/departments/production/work`, tok.video, { clientId: A, kind: "SHOOT", title: "", date: "2026-08-15" })).status, 400);
  const r = await call("POST", `/departments/production/work`, tok.video, { clientId: A, kind: "SHOOT", title: `Site visit ${run}`, date: "2026-08-15", videos: 3 });
  assert.equal(r.status, 201); assert.equal(r.body.work.status, "SUBMITTED"); assert.equal(r.body.work.added, true);
  assert.equal((await call("DELETE", `/departments/production/work/${r.body.work.id}`, tok.editor)).status, 403);
  assert.equal((await call("PUT", `/departments/production/work/${r.body.work.id}`, tok.head, { action: "approve" })).status, 200);
  assert.equal((await call("DELETE", `/departments/production/work/${r.body.work.id}`, tok.video)).status, 403, "approved: no longer theirs to remove");
});

test("scores for August: editor, videographer, SMM (shared client), head", async () => {
  const r = await call("GET", `/departments/production/overview?month=${MONTH}`, tok.head);
  assert.equal(r.status, 200); assert.equal(r.body.canManage, true);
  const p = (id: string) => r.body.people.find((x: any) => x.employeeId === id);

  const ed = p(emp.editor);
  assert.equal(ed.role, "Editor"); assert.equal(ed.done, 12); assert.equal(ed.onTime, 50); assert.equal(ed.reedits, 1);
  assert.equal(ed.score, Math.round(50 * (12 / 24) + 30 * 0.5 + 20 * (1 - 1 / 12)));

  const vg = p(emp.video);
  assert.equal(vg.role, "Videographer"); assert.equal(vg.shot, 3); assert.equal(vg.onTime, 100);
  assert.equal(vg.score, Math.round(60 * (3 / 30) + 40));

  // SMM: A (shared) + B; July had only A → +100% growth. Ratings 4 and 5. Revenue target 0 → left out.
  const sm = p(emp.smm);
  assert.equal(sm.role, "SMM"); assert.equal(sm.clients, 2); assert.equal(sm.rating, 4.5);
  assert.equal(sm.score, Math.round((30 * 0.9 + 20 * 1) / 50 * 100));
  // Head (an SMM by title) handles A only: no growth on July, rating 4.
  const hd = p(emp.head);
  assert.equal(hd.role, "SMM"); assert.equal(hd.clients, 1);
  assert.equal(hd.score, Math.round((30 * 0.8 + 20 * 0) / 50 * 100));

  const a = r.body.clients.find((c: any) => c.id === A);
  assert.equal(a.edited, 10); assert.equal(a.shot, 3); assert.equal(a.handlers.length, 2);
  assert.deepEqual(r.body.dept.score.parts.map((x: any) => x.w), [50, 30, 20]);
});

test("leadership saving other score targets keeps Production's", async () => {
  const before = (await call("GET", `/scores/targets`, tok.admin)).body.targets;
  assert.equal(before.production.person[emp.editor], 24);
  assert.equal((await call("PUT", `/scores/targets`, tok.admin, { deptClientGrowth: before.deptClientGrowth })).status, 200);
  const after = (await call("GET", `/scores/targets`, tok.admin)).body.targets;
  assert.equal(after.production.person[emp.editor], 24);
  assert.equal(after.production.editor, before.production.editor);
});
