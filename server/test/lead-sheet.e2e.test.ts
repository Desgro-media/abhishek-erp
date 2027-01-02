/**
 * Marketing > Leads > Meta sheet: tab mapping, import (once only), old/test rows skipped, access rules.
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

let server: Server, base: string;
let prisma: typeof import("../src/db/prisma").prisma;
let svc: typeof import("../src/services/leadSheet");
let tok: { admin: string; head: string; rep: string };
const run = `s${Date.now().toString(36)}`;
// Phone numbers are unique per run: leads from earlier runs stay in the test DB and the importer rejects repeat numbers.
const PB = String(Date.now()).slice(-8);
const ph = (n: number) => `9${PB}${n}`; // 10 digits
const SHEET = "1CvKPMuJM5FRfaPSlNwuayWCfiBB96rdP01AfSE5MllA";
const SHEET_URL = `https://docs.google.com/spreadsheets/d/${SHEET}/edit?gid=0#gid=0`;

const today = new Date().toISOString().slice(0, 10);
const old = "2020-01-01T10:00:00-05:00";
const fresh = new Date().toISOString();
const HEADER = "id,created_time,ad_name,campaign_name,form_name,platform,what_is_your_budget?,full_name,phone_number,city,lead_status";
const csvWeb = [
  HEADER,
  `l:test-${run}-0,${fresh},,,,,<test lead: dummy data for budget>,<test lead: dummy data for full_name>,<test lead: dummy data for phone_number>,<test lead: dummy data for city>,CREATED`,
  `l:${run}-1,${fresh},Web Dev ad,Web camp,Form A,ig,"₹40,000",Asha Nair,p:+91${ph(1)},Kochi,CREATED`,
  `l:${run}-2,${fresh},Web Dev ad,Web camp,Form A,fb,"₹75,000, more",Ravi K,p:+91${ph(2)},"Calicut, Kerala",CREATED`,
  `l:${run}-3,${old},Web Dev ad,Web camp,Form A,fb,x,Old Person,p:+91${ph(3)},Pune,CREATED`,
].join("\n");
let webCsv = csvWeb;
let failPb = false;

let tabList = [{ gid: "0", name: "Web kerala" }, { gid: "11", name: "PB NEW" }, { gid: "22", name: "PM sheet" }];
const fake = {
  tabs: async () => tabList,
  csv: async (_s: string, gid: string) => {
    if (gid === "0") return webCsv;
    if (gid === "22") return `${HEADER.replace("phone_number", "phone")}\nl:${run}-9,${fresh},,,,,x,Pm Person,p:+91${ph(9)},Delhi,CREATED`;
    if (gid === "11") { if (failPb) throw new Error("PB tab broke"); return HEADER; }
    if (gid === "33") return `${HEADER}\nl:${run}-33,${fresh},,,,,x,Recreated Tab,p:+91${ph(7)},Kochi,CREATED`;
    throw new Error("unknown tab");
  },
};

async function call(method: string, path: string, token: string | null, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  ({ prisma } = await import("../src/db/prisma"));
  svc = await import("../src/services/leadSheet");
  const { __setLeadSheetSource } = await import("../src/controllers/crm/leadSheet.controller");
  __setLeadSheetSource(fake);
  const { app } = await import("../src/app");
  const { signAccessToken } = await import("../src/utils/tokens");
  const mk = async (label: string, roles: any[]) => {
    const u = await prisma.user.create({ data: { name: `${label} ${run}`, email: `${label}-${run}@test.local`, passwordHash: "x", roles } });
    return signAccessToken({ sub: u.id, email: u.email, name: u.name, roles, department: null, employeeId: null });
  };
  tok = { admin: await mk("admin", ["ADMIN"]), head: await mk("head", ["SALES_HEAD"]), rep: await mk("rep", ["SALES"]) };
  await prisma.leadSheetTab.deleteMany(); await prisma.leadSheetConfig.deleteMany();
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
after(async () => { server?.close(); await prisma?.$disconnect(); });

test("pure helpers: sheet id from URL, CSV quoting, service guess from tab name", () => {
  assert.equal(svc.extractSheetId(SHEET_URL), SHEET);
  assert.equal(svc.extractSheetId(SHEET), SHEET);
  assert.equal(svc.extractSheetId("hello"), null);
  assert.deepEqual(svc.parseCsv('a,"b,c","d ""q"""\n1,2,3\n'), [["a", "b,c", 'd "q"'], ["1", "2", "3"]]);
  assert.equal(svc.guessService("Web kerala"), "Web kerala");
  assert.equal(svc.guessService("GRAPHIC KERALA"), "GRAPHIC KERALA");
  assert.equal(svc.guessService("PM sheet"), "PM sheet");
  assert.equal(svc.phoneKey("+91 99999-12345"), "9999912345");
  assert.equal(svc.phoneKey("p:09999912345"), "9999912345");
  assert.equal(svc.phoneKey("123"), null);
  assert.equal(svc.guessService("consultation"), "consultation");
  assert.equal(svc.guessService("PB NEW"), "PB NEW");
  assert.equal(svc.guessService("MASTER PAKAGE NEW"), "MASTER PAKAGE NEW");
  assert.equal(svc.guessService("ERP"), "ERP", "every tab is filed under its own name");
});

test("only Admin / Sales Head can see or change it; a rep cannot", async () => {
  assert.equal((await call("GET", "/crm/lead-sheet", tok.rep)).status, 403);
  assert.equal((await call("PUT", "/crm/lead-sheet", tok.rep, { sheetUrl: SHEET_URL })).status, 403);
  assert.equal((await call("POST", "/crm/lead-sheet/sync", tok.rep)).status, 403);
  assert.equal((await call("GET", "/crm/lead-sheet", tok.head)).status, 200);
});

test("connecting lists every tab with a service (own label where it is not an ERP service); bad link refused", async () => {
  assert.equal((await call("PUT", "/crm/lead-sheet", tok.admin, { sheetUrl: "nonsense" })).status, 400);
  const r = await call("PUT", "/crm/lead-sheet", tok.head, { sheetUrl: SHEET_URL, autoSync: false, importFrom: "2026-01-01" });
  assert.equal(r.status, 200);
  const by = Object.fromEntries(r.body.tabs.map((t: any) => [t.name, t.service]));
  assert.deepEqual(by, { "Web kerala": "Web kerala", "PB NEW": "PB NEW", "PM sheet": "PM sheet" });
  assert.equal(r.body.config.sheetId, SHEET);
  assert.equal(r.body.config.autoSync, false, "saved as the admin chose");
});

test("sync imports new rows once: right service, Open queue, test + old rows skipped, original date kept", async () => {
  const first = await call("POST", "/crm/lead-sheet/sync", tok.admin);
  assert.equal(first.status, 200);
  assert.equal(first.body.summary.created, 3, "2 web + 1 PM; the test row and the 2020 row are not imported");
  assert.equal(first.body.summary.skippedOld, 1);
  const leads = await prisma.lead.findMany({ where: { metaLeadId: { startsWith: `l:${run}` } }, orderBy: { metaLeadId: "asc" } });
  assert.equal(leads.length, 3);
  const asha = leads.find((l) => l.name === "Asha Nair")!;
  assert.equal(asha.source, "Meta");
  assert.equal(asha.leadOwner, null);
  assert.equal(asha.serviceInterested, "Web kerala");
  assert.equal(asha.phone, `+91${ph(1)}`);
  assert.match(asha.notes!, /City: Kochi/);
  assert.match(asha.notes!, /what is your budget\?: ₹40,000/);
  assert.equal(leads.find((l) => l.name === "Pm Person")!.serviceInterested, "PM sheet");
  assert.equal(await prisma.lead.count({ where: { name: "Old Person", metaLeadId: { startsWith: `l:${run}` } } }), 0);

  const again = await call("POST", "/crm/lead-sheet/sync", tok.admin);
  assert.equal(again.body.summary.created, 0, "running again adds nothing");
  assert.equal(await prisma.lead.count({ where: { metaLeadId: { startsWith: `l:${run}` } } }), 3);
});

test("a row added to the sheet later is picked up; a tab can be re-labelled or skipped", async () => {
  webCsv = csvWeb + `\nl:${run}-4,${fresh},,,,,x,Late Joiner,p:+91${ph(4)},Goa,CREATED`;
  assert.equal((await call("POST", "/crm/lead-sheet/sync", tok.head)).body.summary.created, 1);

  const pb = (await call("GET", "/crm/lead-sheet", tok.head)).body.tabs.find((t: any) => t.name === "PB NEW");
  const r = await call("PUT", "/crm/lead-sheet", tok.head, { tabs: [{ gid: pb.gid, service: "Brand Packages" }, { gid: "22", service: null }] });
  assert.equal(r.body.tabs.find((t: any) => t.name === "PB NEW").service, "Brand Packages");
  assert.equal(r.body.tabs.find((t: any) => t.name === "PM sheet").service, null);
});

test("a tab that errors is reported, others still import", async () => {
  failPb = true;
  const r = await call("POST", "/crm/lead-sheet/sync", tok.admin);
  assert.equal(r.status, 200);
  assert.match(r.body.summary.tabs.find((t: any) => t.name === "PB NEW").error, /PB tab broke/);
});

test("daily intake: counts per service per day, from the lead's own date", async () => {
  const r = await call("GET", "/crm/lead-sheet", tok.admin);
  const { days, counts } = r.body.daily;
  assert.equal(days.length, 7);
  assert.equal(days[6], new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10));
  assert.ok(counts["Web kerala"][days[6]] >= 3, "today's web leads are counted");
});

test("a lead with a sheet-only service converts to a client without that label as a client service", async () => {
  const lead = await prisma.lead.create({ data: { leadCode: `T-${run}`, name: `PB Client ${run}`, source: "Meta", serviceInterested: "Personal Branding", metaLeadId: `l:${run}-pbconv` } });
  const { convertLeadToClient } = await import("../src/services/leadPayments");
  const res = await prisma.$transaction((tx) => convertLeadToClient(tx, lead, { onboardedAt: new Date() }));
  const client = await prisma.client.findUniqueOrThrow({ where: { id: res.clientId } });
  assert.deepEqual(client.services, []);
});

test("a fresh connect turns auto-sync on by default", async () => {
  await prisma.leadSheetConfig.deleteMany();
  const r = await call("PUT", "/crm/lead-sheet", tok.admin, { sheetUrl: SHEET_URL });
  assert.equal(r.body.config.autoSync, true);
});

test("duplicates are rejected: same phone as an existing lead, or repeated within the sheet", async () => {
  await prisma.leadSheetTab.updateMany({ where: { gid: "22" }, data: { service: "PM sheet" } });
  failPb = false;
  webCsv = csvWeb
    + `\nl:${run}-5,${fresh},,,,,x,Asha Again,+91 ${ph(1).slice(0,5)} ${ph(1).slice(5)},Kochi,CREATED`            // Asha Nair's number, different Meta id and format
    + `\nl:${run}-6,${fresh},,,,,x,Fresh Person,p:+91${ph(6)},Goa,CREATED`
    + `\nl:${run}-7,${fresh},,,,,x,Fresh Person Twice,p:0${ph(6)},Goa,CREATED`;       // same number twice in one run
  const r = await call("POST", "/crm/lead-sheet/sync", tok.admin);
  assert.equal(r.body.summary.created, 1, "only Fresh Person is new");
  assert.ok(r.body.summary.duplicates >= 2, "Asha Again and Fresh Person Twice are rejected");
  assert.equal(await prisma.lead.count({ where: { name: { in: ["Asha Again", "Fresh Person Twice"] } } }), 0);
  assert.equal(await prisma.lead.count({ where: { phone: { contains: ph(6) } } }), 1);
  const again = await call("POST", "/crm/lead-sheet/sync", tok.admin);
  assert.equal(again.body.summary.created, 0);
});

test("one-time relabel: leads imported before tab names became services are filed under their tab's name", async () => {
  const lead = await prisma.lead.findFirstOrThrow({ where: { name: "Asha Nair", metaLeadId: { startsWith: `l:${run}` } } });
  await prisma.lead.update({ where: { id: lead.id }, data: { serviceInterested: "Web Development" } });
  await prisma.leadSheetConfig.update({ where: { id: 1 }, data: { tabNamesApplied: false } });
  failPb = false;
  await call("POST", "/crm/lead-sheet/sync", tok.admin);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).serviceInterested, "Web kerala");
  assert.equal((await prisma.leadSheetConfig.findUniqueOrThrow({ where: { id: 1 } })).tabNamesApplied, true);
  // ...and only once: a later manual change sticks
  await prisma.lead.update({ where: { id: lead.id }, data: { serviceInterested: "Web Development" } });
  await call("POST", "/crm/lead-sheet/sync", tok.admin);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).serviceInterested, "Web Development");
});

test("a tab deleted and made again (new gid, same name) is picked up on the next sync and keeps its service", async () => {
  const before = (await call("GET", "/crm/lead-sheet", tok.admin)).body.tabs.find((t: any) => t.name === "PB NEW");
  tabList = [{ gid: "0", name: "Web kerala" }, { gid: "33", name: "PB NEW " }, { gid: "22", name: "PM sheet" }];
  const r = await call("POST", "/crm/lead-sheet/sync", tok.admin);
  assert.equal(r.status, 200);
  const tabs = (await call("GET", "/crm/lead-sheet", tok.admin)).body.tabs;
  assert.ok(!tabs.some((t: any) => t.gid === "11"), "the old gid is dropped");
  const now = tabs.find((t: any) => t.gid === "33");
  assert.equal(now.service, before.service);
  assert.equal(r.body.summary.tabs.find((t: any) => t.name.trim() === "PB NEW").created, 1);
  assert.equal((await prisma.lead.findFirst({ where: { metaLeadId: `l:${run}-33` } }))?.serviceInterested, before.service);
});

test("each tab can be filed under a department; Meta Ads gets service → department; a save without it keeps it", async () => {
  assert.equal((await call("PUT", "/crm/lead-sheet", tok.admin, { tabs: [{ gid: "22", service: "PM sheet", department: "Not a department" }] })).status, 400);
  const r = await call("PUT", "/crm/lead-sheet", tok.admin, { tabs: [{ gid: "22", service: "PM sheet", department: "Performance Marketing" }] });
  assert.equal(r.status, 200);
  assert.equal(r.body.tabs.find((t: any) => t.gid === "22").department, "Performance Marketing");
  await call("PUT", "/crm/lead-sheet", tok.admin, { tabs: [{ gid: "22", service: "PM sheet" }] });
  const m = await call("GET", "/content/own-ad-metrics", tok.admin);
  assert.equal(m.status, 200);
  assert.equal(m.body.departments["PM sheet"], "Performance Marketing");
  assert.equal(m.body.departments["Graphic Design"], "Graphic Design", "an ERP department is its own department");
  assert.equal(m.body.departments["Web kerala"], undefined, "a tab with no department is left out");
  const ls = await call("GET", "/crm/lead-settings", tok.rep);
  assert.equal(ls.body.serviceDepartments["PM sheet"], "Performance Marketing", "the Leads page filters by the same departments");
  // A tab deleted and made again keeps its department, like its service.
  tabList = [{ gid: "0", name: "Web kerala" }, { gid: "33", name: "PB NEW " }, { gid: "44", name: "PM sheet" }];
  await call("POST", "/crm/lead-sheet/refresh-tabs", tok.admin);
  assert.equal((await prisma.leadSheetTab.findUniqueOrThrow({ where: { gid: "44" } })).department, "Performance Marketing");
});

test("organic leads: Meta's is_organic rows and ?src=organic on the website form are filed as Organic", async () => {
  const h = ["id", "created_time", "full_name", "phone_number", "is_organic"];
  assert.equal(svc.rowToLead(h, ["l1", "2026-11-30T10:00:00+0530", "A", "9999900001", "true"])!.organic, true);
  assert.equal(svc.rowToLead(h, ["l2", "2026-11-30T10:00:00+0530", "B", "9999900002", "false"])!.organic, false);
  assert.equal(svc.rowToLead(h.slice(0, 4), ["l3", "2026-11-30T10:00:00+0530", "C", "9999900003"])!.organic, false, "no column = from an ad");
  const tag = `org${Date.now().toString(36)}`;
  try {
    assert.equal((await call("POST", "/public/lead", null, { name: `${tag} bio`, phone: "98470 00001", serviceInterested: "Marketing Consultation", from: "organic" })).status, 201);
    assert.equal((await call("POST", "/public/lead", null, { name: `${tag} ad`, phone: "98470 00002", serviceInterested: "Marketing Consultation" })).status, 201);
    assert.equal((await call("POST", "/public/lead", null, { name: `${tag} odd`, phone: "98470 00003", serviceInterested: "Marketing Consultation", from: "References" })).status, 201);
    const got = Object.fromEntries((await prisma.lead.findMany({ where: { name: { startsWith: tag } } })).map((l) => [l.name.slice(tag.length + 1), l.source]));
    assert.deepEqual(got, { bio: "Organic", ad: "Meta", odd: "Meta" });
  } finally { await prisma.lead.deleteMany({ where: { name: { startsWith: tag } } }); }
});
