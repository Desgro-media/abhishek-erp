import { RequestHandler } from "express";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { recordAudit } from "../../services/audit.service";
import { ownAdMetricServiceSchema } from "../../validation/crm.schemas";
import { SERVICE_DEPARTMENTS, isLeadership } from "../../services/departmentAccess";
import { deptRevenueByDay } from "../../services/scores";
import { serializeAdMetric, parseMetricDate } from "../../services/adMetrics";
import { sheetLeadsPerDay, sheetServices, serviceDepartments } from "../../services/leadSheet";

// DesGro Media's own daily Meta ad numbers (our lead-gen spend) — not a client's, and not the
// campaign-level totals in metaCampaigns.controller. Admin / Content only (router-level guard).

const serialize = (r: Parameters<typeof serializeAdMetric>[0] & { service: string }) => ({ ...serializeAdMetric(r), service: r.service });

// Spend can be logged against an ERP service or one of the Meta lead sheet's services (its tab names), so the
// spend lines up with the leads the sheet brings in for that service.
const allowedServices = async () => [...new Set([...(await sheetServices()), ...SERVICE_DEPARTMENTS])];

export const listOwnAdMetrics: RequestHandler = asyncHandler(async (req, res) => {
  // Revenue is money — only leadership gets each department's revenue (for return on ad spend); the Content team doesn't.
  const leader = await isLeadership(req.user!);
  const [rows, services, sheetLeads, departments, deptRevenue] = await Promise.all([
    prisma.ownAdMetric.findMany({ orderBy: [{ date: "desc" }, { service: "asc" }] }),
    allowedServices(),
    // Counted automatically from the Meta lead sheet: per IST day per service, last ~13 months.
    sheetLeadsPerDay("400 days"),
    serviceDepartments(),
    leader ? deptRevenueByDay(new Date(Date.now() - 400 * 86_400_000)) : Promise.resolve(null),
  ]);
  res.json({ metrics: rows.map(serialize), services, sheetLeads, departments, deptRevenue });
});

// Logging a date + service that already has numbers replaces them ("fix yesterday's figure"). One row per date per
// service, enforced by the unique (date, service) — so a date can carry several services, each its own entry.
export const upsertOwnAdMetric: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = ownAdMetricServiceSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request", details: parsed.error.flatten().fieldErrors });
  const d = parsed.data;

  const parsedDate = parseMetricDate(d.date);
  if ("error" in parsedDate) return res.status(400).json({ error: parsedDate.error });
  const date = parsedDate.date;

  const service = d.service ?? "";
  if (service && !(await allowedServices()).includes(service)) return res.status(400).json({ error: "Pick one of the services in the list" });

  const data = { spend: d.spend, leads: d.leads, purchases: d.purchases, revenue: d.revenue, note: d.note || null, loggedBy: req.user!.name };
  // Editing a specific entry (id given): update that row in place, including moving it to another date or service.
  if (d.id) {
    const existing = await prisma.ownAdMetric.findUnique({ where: { id: d.id } });
    if (!existing) return res.status(404).json({ error: "Entry not found" });
    if (existing.service !== service || existing.date.getTime() !== date.getTime()) {
      const clash = await prisma.ownAdMetric.findUnique({ where: { date_service: { date, service } } });
      if (clash) return res.status(409).json({ error: `${service || "A general (no service)"} entry already exists for that date — edit that one instead` });
    }
    const updated = await prisma.ownAdMetric.update({ where: { id: existing.id }, data: { ...data, date, service } });
    await recordAudit({ userId: req.user!.sub, action: "CONTENT_OWN_AD_METRIC_UPDATE", entityType: "OwnAdMetric", entityId: updated.id, beforeData: serialize(existing), afterData: serialize(updated) });
    return res.json({ metric: serialize(updated) });
  }

  const before = await prisma.ownAdMetric.findUnique({ where: { date_service: { date, service } } });
  const row = await prisma.ownAdMetric.upsert({ where: { date_service: { date, service } }, create: { date, service, ...data }, update: data });

  await recordAudit({
    userId: req.user!.sub,
    action: before ? "CONTENT_OWN_AD_METRIC_UPDATE" : "CONTENT_OWN_AD_METRIC_CREATE",
    entityType: "OwnAdMetric",
    entityId: row.id,
    beforeData: before ? serialize(before) : undefined,
    afterData: serialize(row),
  });
  res.status(before ? 200 : 201).json({ metric: serialize(row) });
});

export const deleteOwnAdMetric: RequestHandler = asyncHandler(async (req, res) => {
  const existing = await prisma.ownAdMetric.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ error: "Entry not found" });
  await prisma.ownAdMetric.delete({ where: { id: existing.id } });
  await recordAudit({ userId: req.user!.sub, action: "CONTENT_OWN_AD_METRIC_DELETE", entityType: "OwnAdMetric", entityId: existing.id, beforeData: serialize(existing) });
  res.status(204).send();
});
