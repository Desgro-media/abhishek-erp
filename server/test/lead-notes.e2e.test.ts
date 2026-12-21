/**
 * Conversation notes on a lead.
 *   TEST_DATABASE_URL=postgresql://.../desgro_erp_test npm run test:e2e
 * Same throwaway-DB guard as quote-to-cash.e2e.test.ts.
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

let server: Server;
let base: string;
let prisma: typeof import("../src/db/prisma").prisma;
let tok: { sales: string; otherSales: string; employee: string };
let salesName: string;
let otherName: string;
const run = `n${Date.now().toString(36)}`;

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
let codeSeq = 800_000 + Math.floor(Math.random() * 100_000);
const mkLead = (owner: string | null) =>
  prisma.lead.create({ data: { leadCode: `MLD-${codeSeq++}`, name: `Lead ${run} ${codeSeq}`, source: "Meta", serviceInterested: "Web Development", leadOwner: owner } });

before(async () => {
  ({ prisma } = await import("../src/db/prisma"));
  const { app } = await import("../src/app");
  const { signAccessToken } = await import("../src/utils/tokens");
  const mk = async (label: string, roles: any[], department: string | null) => {
    const u = await prisma.user.create({ data: { name: `${label} ${run}`, email: `${label}-${run}@test.local`, passwordHash: "x", roles } });
    return { u, token: signAccessToken({ sub: u.id, email: u.email, name: u.name, roles, department, employeeId: null }) };
  };
  const [sales, other, emp] = [await mk("sales", ["SALES"], "Sales"), await mk("othersales", ["SALES"], "Sales"), await mk("emp", ["EMPLOYEE"], "Production")];
  tok = { sales: sales.token, otherSales: other.token, employee: emp.token };
  salesName = sales.u.name;
  otherName = other.u.name;
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
after(async () => { server?.close(); await prisma?.$disconnect(); });

test("a note is saved with who wrote it and when, and the history lists newest first", async () => {
  const lead = await mkLead(salesName);
  const first = await call("POST", `/crm/leads/${lead.id}/notes`, tok.sales, { body: "  Wants a 5-page site, budget ~50k  ", nextAction: "Send quote Friday" });
  assert.equal(first.status, 201);
  assert.equal(first.body.note.body, "Wants a 5-page site, budget ~50k", "trimmed");
  assert.equal(first.body.note.nextAction, "Send quote Friday");
  assert.equal(first.body.note.authorName, salesName);
  assert.equal(first.body.note.authorDept, "Sales");
  assert.ok(first.body.note.createdAt);

  await new Promise((r) => setTimeout(r, 5));
  const second = await call("POST", `/crm/leads/${lead.id}/notes`, tok.otherSales, { body: "Called back, asked for e-commerce too" });
  assert.equal(second.status, 201, "a colleague who spoke to the lead can add a note too");
  assert.equal(second.body.note.nextAction, null);

  const list = await call("GET", `/crm/leads/${lead.id}/notes`, tok.sales);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.notes.map((n: any) => n.authorName), [otherName, salesName], "newest first");
});

test("the lead list carries each lead's latest note and note count", async () => {
  const withNotes = await mkLead(salesName);
  const without = await mkLead(null);
  await call("POST", `/crm/leads/${withNotes.id}/notes`, tok.sales, { body: "older" });
  await new Promise((r) => setTimeout(r, 5));
  await call("POST", `/crm/leads/${withNotes.id}/notes`, tok.sales, { body: "newer", nextAction: "Meet Tuesday" });

  const { body } = await call("GET", "/crm/leads", tok.sales);
  const a = body.leads.find((l: any) => l.id === withNotes.id);
  const b = body.leads.find((l: any) => l.id === without.id);
  assert.equal(a.noteCount, 2);
  assert.equal(a.latestNote.body, "newer");
  assert.equal(a.latestNote.nextAction, "Meet Tuesday");
  assert.equal(b.noteCount, 0);
  assert.equal(b.latestNote, null);
});

test("an empty note is refused, a missing lead is 404, and non-CRM users can't reach notes", async () => {
  const lead = await mkLead(salesName);
  assert.equal((await call("POST", `/crm/leads/${lead.id}/notes`, tok.sales, { body: "   " })).status, 400);
  assert.equal((await call("POST", `/crm/leads/00000000-0000-0000-0000-000000000000/notes`, tok.sales, { body: "x" })).status, 404);
  assert.equal((await call("GET", `/crm/leads/${lead.id}/notes`, tok.employee)).status, 403);
  assert.equal((await call("POST", `/crm/leads/${lead.id}/notes`, tok.employee, { body: "x" })).status, 403);
  assert.equal(await prisma.leadNote.count({ where: { leadId: lead.id } }), 0);
});

test("deleting a lead removes its notes", async () => {
  const lead = await mkLead(salesName);
  await call("POST", `/crm/leads/${lead.id}/notes`, tok.sales, { body: "added by mistake" });
  assert.equal((await call("DELETE", `/crm/leads/${lead.id}`, tok.sales)).status, 204);
  assert.equal(await prisma.leadNote.count({ where: { leadId: lead.id } }), 0);
});
