import { autoStartServices } from "../../services/boardAutoStart";
import { RequestHandler } from "express";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { seesAllClients } from "../../middleware/crmAccess";
import { recordAudit } from "../../services/audit.service";
import { clientCreateSchema, clientUpdateSchema } from "../../validation/crm.schemas";
import { nextSequentialCode } from "../../utils/sequentialCode";

// The list of account managers and its first entry (Client.accountManager) are always written together. undefined = the
// request didn't touch account managers.
function managerFields(d: { accountManager?: string; accountManagers?: string[] }) {
  const raw = d.accountManagers ?? (d.accountManager !== undefined ? [d.accountManager] : undefined);
  if (raw === undefined) return {};
  const list = [...new Set(raw.map((n) => n.trim()).filter(Boolean))];
  return { accountManagers: list, accountManager: list[0] ?? null };
}

async function nextClientCode(): Promise<string> {
  return nextSequentialCode("CLI-", (await prisma.client.findMany({ select: { clientCode: true } })).map((c) => c.clientCode));
}

// Mounted behind requireCrmUser (ADMIN, SALES_HEAD or SALES). A plain Sales caller only
// ever sees their own book — same "narrow self-service slice" listInvoices
// already does by salesPerson — ADMIN and the Sales Head see everyone's.
export const listClients: RequestHandler = asyncHandler(async (req, res) => {
  const admin = seesAllClients(req.user?.roles);
  const clients = await prisma.client.findMany({
    where: { status: req.query.status as any, salesPerson: admin ? undefined : req.user!.name },
    orderBy: { name: "asc" },
  });
  res.json({ clients });
});

export const getClient: RequestHandler = asyncHandler(async (req, res) => {
  const admin = seesAllClients(req.user?.roles);
  const client = await prisma.client.findUnique({ where: { id: req.params.id } });
  if (!client) return res.status(404).json({ error: "Client not found" });
  if (!admin && client.salesPerson !== req.user!.name) return res.status(403).json({ error: "Forbidden — not your client" });
  res.json({ client });
});

export const createClient: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = clientCreateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request", details: parsed.error.flatten().fieldErrors });
  const d = parsed.data;

  const client = await prisma.client.create({
    data: { clientCode: await nextClientCode(), name: d.name, industry: d.industry, city: d.city, services: d.services, ...managerFields(d), salesPerson: d.salesPerson, billingType: d.billingType, onboardedAt: new Date() },
  });

  await autoStartServices(client.id, undefined, req.user!.sub);
  await recordAudit({ userId: req.user!.sub, action: "CRM_CLIENT_CREATE", entityType: "Client", entityId: client.id, afterData: d });
  res.status(201).json({ client });
});

export const updateClient: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = clientUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request", details: parsed.error.flatten().fieldErrors });

  const existing = await prisma.client.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ error: "Client not found" });
  // Same scoping as listClients/getClient: a plain Sales rep only ever edits their own book.
  if (!seesAllClients(req.user?.roles) && existing.salesPerson !== req.user!.name) {
    return res.status(403).json({ error: "Forbidden — not your client" });
  }
  const { accountManagers: _l, accountManager: _f, ...rest } = parsed.data;
  const client = await prisma.client.update({ where: { id: existing.id }, data: { ...rest, ...managerFields(parsed.data) } });
  const added = client.services.filter((x) => !existing.services.includes(x));
  if (added.length) await autoStartServices(client.id, added, req.user!.sub);

  await recordAudit({ userId: req.user!.sub, action: "CRM_CLIENT_UPDATE", entityType: "Client", entityId: client.id, afterData: parsed.data });
  res.json({ client });
});

// Admin / Sales Head / Clients module delete any client; a Sales rep only their own. Refused
// once the client has invoices or quotes: those carry the payment ledger, which is append-only
// (same rule as deleteInvoice/deleteQuote), so a client with any billing history is archived by
// setting its status to Churned instead. Their workflow tasks are deleted along with them (schema cascade).
export const deleteClient: RequestHandler = asyncHandler(async (req, res) => {
  const client = await prisma.client.findUnique({
    where: { id: req.params.id },
    include: { _count: { select: { invoices: true, quotes: true, tasks: true } } },
  });
  if (!client) return res.status(404).json({ error: "Client not found" });
  // Same scoping as edit/archive: whole-client roles delete any client, a Sales rep only their own book.
  if (!seesAllClients(req.user?.roles) && client.salesPerson !== req.user!.name) return res.status(403).json({ error: "Forbidden — not your client" });

  const { invoices, quotes } = client._count;
  if (invoices > 0 || quotes > 0) {
    const parts = [invoices && `${invoices} invoice${invoices === 1 ? "" : "s"}`, quotes && `${quotes} quote${quotes === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
    return res.status(409).json({ error: `Can't delete ${client.name} — they have ${parts}, and the payment ledger is append-only. Set their status to Churned instead.` });
  }

  await prisma.client.delete({ where: { id: client.id } });

  await recordAudit({ userId: req.user!.sub, action: "CRM_CLIENT_DELETE", entityType: "Client", entityId: client.id, beforeData: { clientCode: client.clientCode, name: client.name, tasksDeleted: client._count.tasks } });
  res.status(204).send();
});

// Archive / restore only flips archivedAt — the client row, its invoices, quotes and payments stay
// exactly as they were. Gated exactly like updateClient: Admin / Sales Head for anyone, a plain
// Sales rep only for their own clients.
async function setArchived(req: Parameters<RequestHandler>[0], res: Parameters<RequestHandler>[1], archive: boolean) {
  const existing = await prisma.client.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ error: "Client not found" });
  if (!seesAllClients(req.user?.roles) && existing.salesPerson !== req.user!.name) {
    return res.status(403).json({ error: "Forbidden — not your client" });
  }
  if (archive === !!existing.archivedAt) return res.status(409).json({ error: archive ? "Already archived" : "Not archived" });

  const client = await prisma.client.update({ where: { id: existing.id }, data: { archivedAt: archive ? new Date() : null } });
  await recordAudit({
    userId: req.user!.sub,
    action: archive ? "CRM_CLIENT_ARCHIVE" : "CRM_CLIENT_RESTORE",
    entityType: "Client",
    entityId: client.id,
    beforeData: { archivedAt: existing.archivedAt },
    afterData: { archivedAt: client.archivedAt },
  });
  res.json({ client });
}
export const archiveClient: RequestHandler = asyncHandler((req, res) => setArchived(req, res, true));
export const restoreClient: RequestHandler = asyncHandler((req, res) => setArchived(req, res, false));
