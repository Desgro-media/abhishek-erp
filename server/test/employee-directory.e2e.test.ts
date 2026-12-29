/**
 * Who may read the employee directory (names + departments, used for assignee pickers).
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

let server: Server;
let base: string;
let prisma: typeof import("../src/db/prisma").prisma;
let token: (roles: any[]) => Promise<string>;
const run = `d${Date.now().toString(36)}`;

before(async () => {
  ({ prisma } = await import("../src/db/prisma"));
  const { app } = await import("../src/app");
  const { signAccessToken } = await import("../src/utils/tokens");
  let n = 0;
  token = async (roles) => {
    const u = await prisma.user.create({ data: { name: `u${n} ${run}`, email: `u${n++}-${run}@test.local`, passwordHash: "x", roles } });
    return signAccessToken({ sub: u.id, email: u.email, name: u.name, roles, department: null, employeeId: null });
  };
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
after(async () => { server?.close(); await prisma?.$disconnect(); });

const get = async (t: string) => fetch(`${base}/hr/employees/directory`, { headers: { Authorization: `Bearer ${t}` } });

test("a Clients login can read the directory (it fills the Assignee list on board cards)", async () => {
  const res = await get(await token(["CLIENTS"]));
  assert.equal(res.status, 200);
  const { employees } = await res.json();
  assert.ok(Array.isArray(employees));
  for (const e of employees) assert.deepEqual(Object.keys(e).sort(), ["dept", "employeeCode", "id", "name", "userId"], "name and department only");
});

test("Admin, HR and Sales still can; a plain employee still can't", async () => {
  for (const r of ["ADMIN", "HR", "SALES", "SALES_HEAD"]) assert.equal((await get(await token([r]))).status, 200, r);
  assert.equal((await get(await token(["EMPLOYEE"]))).status, 403);
});
