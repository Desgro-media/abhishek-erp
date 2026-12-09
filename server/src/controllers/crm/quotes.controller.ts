import { RequestHandler } from "express";
import { resolvePaymentDept } from "../../services/finance/paymentDept";
import { Prisma } from "@prisma/client";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { seesWholeSalesTeam } from "../../middleware/crmAccess";
import { recordAudit } from "../../services/audit.service";
import { recordBankTxn } from "../../services/finance/bankLedger";
import { createCommissionPayable } from "../../services/finance/commission";
import { createSalesBonusIfCrossed } from "../../services/finance/salesTarget";
import { createUpsellPayablesIfFullyPaid } from "../../services/finance/upsell";
import { assertReceivedDate, lockUnapprovedPending } from "../../services/finance/pendingPayment";
import { sumAmounts, invoiceTotal } from "../../services/finance/calc";
import { nextInvoiceNo } from "../../services/finance/invoiceNumber";
import { carryLeadAdvances } from "../../services/leadPayments";
import { onlyDepartments } from "../../services/departmentAccess";
import { nextSequentialCode } from "../../utils/sequentialCode";
import {
  quoteCreateSchema,
  quoteUpdateSchema,
  quotePendingPaymentSchema,
  quoteApprovalSchema,
  quoteConvertSchema,
} from "../../validation/crm.schemas";

const INCLUDE = { items: true, pendingPayments: true, client: true, lead: true } as const;

// A plain Sales rep only ever touches quotes they prepared (same scoping as listQuotes); Admin / Sales Head any.
const notYourQuote = (req: { user?: { roles?: string[]; name: string } }, quote: { createdBy: string | null }) =>
  !seesWholeSalesTeam(req.user?.roles) && quote.createdBy !== req.user!.name;

async function nextQuoteCode(): Promise<string> {
  return nextSequentialCode("QUO-", (await prisma.quote.findMany({ select: { quoteCode: true } })).map((q) => q.quoteCode));
}
// Mounted behind requireCrmUser (ADMIN, SALES_HEAD or SALES). A plain Sales caller only
// ever sees the quotes they personally prepared (createdBy) — same
// "narrow self-service slice" as listClients/listInvoices — ADMIN and the Sales Head see everyone's.
export const listQuotes: RequestHandler = asyncHandler(async (req, res) => {
  const admin = seesWholeSalesTeam(req.user?.roles);
  const quotes = await prisma.quote.findMany({
    where: admin ? undefined : { createdBy: req.user!.name },
    include: INCLUDE,
    orderBy: { createdAt: "desc" },
  });
  res.json({ quotes });
});

// QT/DDMMYY/serial — serial resets each day (IST). Runs inside the create transaction; the counter row
// is bumped with one atomic upsert, so two simultaneous creates always get different serials.
async function nextQuoteTitle(tx: Prisma.TransactionClient): Promise<string> {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "2-digit" }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  const day = `${get("day")}${get("month")}${get("year")}`;
  const rows = await tx.$queryRaw<{ last: number }[]>`
    INSERT INTO quote_daily_counters (day, last) VALUES (${day}, 1)
    ON CONFLICT (day) DO UPDATE SET last = quote_daily_counters.last + 1
    RETURNING last`;
  return `QT/${day}/${String(rows[0].last).padStart(3, "0")}`;
}

export const createQuote: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = quoteCreateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request", details: parsed.error.flatten().fieldErrors });
  const d = parsed.data;

  const quoteCode = await nextQuoteCode();
  const quote = await prisma.$transaction(async (tx) =>
    tx.quote.create({
      data: { quoteCode, clientId: d.clientId, leadId: d.leadId, title: await nextQuoteTitle(tx), createdBy: req.user!.name, items: { create: d.items } },
      include: INCLUDE,
    }));

  await recordAudit({ userId: req.user!.sub, action: "CRM_QUOTE_CREATE", entityType: "Quote", entityId: quote.id, afterData: d });
  res.status(201).json({ quote });
});

export const updateQuote: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = quoteUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request", details: parsed.error.flatten().fieldErrors });
  const d = parsed.data;

  const before = await prisma.quote.findUnique({ where: { id: req.params.id }, include: { _count: { select: { pendingPayments: true } } } });
  if (!before) return res.status(404).json({ error: "Quote not found" });
  if (notYourQuote(req, before)) return res.status(403).json({ error: "Forbidden — not your quote" });
  if (before.status === "INVOICED" || before.status === "LOST") {
    return res.status(409).json({ error: `Can't edit a quote that's already ${before.status.toLowerCase()}` });
  }
  // Payments already pushed to Finance were measured against this total — changing what was quoted
  // underneath them could leave them exceeding it.
  if (before._count.pendingPayments > 0) {
    return res.status(409).json({ error: "Can't edit a quote that already has payments recorded against it" });
  }

  const quote = await prisma.$transaction(async (tx) => {
    if (d.items) await tx.quoteItem.deleteMany({ where: { quoteId: before.id } });
    return tx.quote.update({
      where: { id: before.id },
      data: { clientId: d.clientId, leadId: d.leadId, items: d.items ? { create: d.items } : undefined },
      include: INCLUDE,
    });
  });

  await recordAudit({ userId: req.user!.sub, action: "CRM_QUOTE_UPDATE", entityType: "Quote", entityId: quote.id, afterData: d });
  res.json({ quote });
});

export const sendQuote: RequestHandler = asyncHandler(async (req, res) => {
  const quote = await prisma.quote.update({ where: { id: req.params.id }, data: { status: "SENT", sentAt: new Date() } }).catch(() => null);
  if (!quote) return res.status(404).json({ error: "Quote not found" });
  await recordAudit({ userId: req.user!.sub, action: "CRM_QUOTE_SENT", entityType: "Quote", entityId: quote.id });
  res.json({ quote });
});

export const markQuoteLost: RequestHandler = asyncHandler(async (req, res) => {
  const quote = await prisma.quote.update({ where: { id: req.params.id }, data: { status: "LOST" } }).catch(() => null);
  if (!quote) return res.status(404).json({ error: "Quote not found" });
  await recordAudit({ userId: req.user!.sub, action: "CRM_QUOTE_LOST", entityType: "Quote", entityId: quote.id });
  res.json({ quote });
});

// Alternative to the pay-first flow below (submitQuotePendingPayment ->
// Finance's approveQuotePendingPayment) — invoices a sent quote directly,
// with no payment required yet. For Postpaid-style engagements where
// billing happens before collection. Payments against the resulting
// invoice are then recorded the normal way, through the Invoices module.
export const convertQuoteToInvoice: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = quoteConvertSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request", details: parsed.error.flatten().fieldErrors });
  const d = parsed.data;

  const quote = await prisma.quote.findUnique({ where: { id: req.params.id }, include: { items: true, lead: true } });
  if (!quote) return res.status(404).json({ error: "Quote not found" });
  // Draft quotes convert directly (there's no separate "send to client" step any more); Sent covers older quotes.
  if (quote.status !== "DRAFT" && quote.status !== "SENT") return res.status(409).json({ error: `Can't convert a ${quote.status.toLowerCase().replace(/_/g, " ")} quote to an invoice` });

  const result = await prisma.$transaction(async (tx) => {
    let clientId = quote.clientId;

    // Same lead-to-client promotion as approveQuotePendingPayment, just
    // triggered by a direct conversion instead of a first approved payment.
    let convertedClientName: string | null = null;
    if (!clientId && quote.leadId && quote.lead) {
      const existing = await tx.client.findFirst({ where: { name: { equals: quote.lead.name, mode: "insensitive" } } });
      if (existing) {
        clientId = existing.id;
      } else {
        const clientCode = nextSequentialCode("CLI-", (await tx.client.findMany({ select: { clientCode: true } })).map((c) => c.clientCode));
        const services = [...new Set([...onlyDepartments([quote.lead.serviceInterested]), ...quote.items.map((i) => i.dept)])];
        const newClient = await tx.client.create({
          data: {
            clientCode,
            name: quote.lead.name, industry: "—", city: "—", services,
            status: "ACTIVE", onboardedAt: new Date(d.issuedAt), accountManager: quote.lead.leadOwner, accountManagers: quote.lead.leadOwner ? [quote.lead.leadOwner] : [], salesPerson: quote.lead.leadOwner,
          },
        });
        clientId = newClient.id;
        convertedClientName = quote.lead.name;
      }
      await tx.lead.update({ where: { id: quote.leadId }, data: { status: "CONVERTED", convertedClientId: clientId, stage: "WON", lostReason: null, lostNote: null, stageChangedAt: new Date(), stageSetBy: "Converted via quote" } });
      await tx.quote.update({ where: { id: quote.id }, data: { clientId } });
    }

    const invoice = await tx.invoice.create({
      data: {
        clientId: clientId!, invoiceNo: await nextInvoiceNo(tx),
        issuedAt: new Date(d.issuedAt), dueAt: new Date(d.dueAt),
        items: { create: quote.items.map((i) => ({ dept: i.dept, amount: i.amount })) },
      },
    });
    await tx.quote.update({ where: { id: quote.id }, data: { invoiceId: invoice.id, status: "INVOICED" } });
    // Advances this client's lead paid before converting become pending payments on this invoice (Finance approves them as usual).
    await carryLeadAdvances(tx, { clientId: clientId!, invoiceId: invoice.id, actorUserId: req.user!.sub });

    return { invoiceId: invoice.id, invoiceNo: invoice.invoiceNo, clientId, convertedClientName };
  });

  await recordAudit({ userId: req.user!.sub, action: "CRM_QUOTE_CONVERTED_TO_INVOICE", entityType: "Quote", entityId: quote.id, afterData: result, ipAddress: req.ip, userAgent: req.headers["user-agent"] ?? null });
  res.status(201).json(result);
});

// Sales-side: log a payment the client made against this quote and push it
// to Finance — mirrors Invoice's submitPendingPayment exactly.
export const submitQuotePendingPayment: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = quotePendingPaymentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request", details: parsed.error.flatten().fieldErrors });
  const d = parsed.data;
  const quoteId = req.params.id;

  const quote = await prisma.quote.findUnique({ where: { id: quoteId }, include: { items: true, pendingPayments: true } });
  if (!quote) return res.status(404).json({ error: "Quote not found" });
  // Only a sent quote (or one that already has payments in flight) takes payments here. Once it's
  // been converted to an invoice, payments are logged on the invoice — accepting one here would also
  // flip an INVOICED quote back to SUBMITTED_TO_FINANCE.
  if (quote.status !== "SENT" && quote.status !== "SUBMITTED_TO_FINANCE") {
    return res.status(409).json({ error: `Can't record a payment against a ${quote.status.toLowerCase().replace(/_/g, " ")} quote` });
  }
  // Approved and still-pending payments both count — same "not yet recorded as paid" balance the UI shows.
  const outstanding = sumAmounts(quote.items) - sumAmounts(quote.pendingPayments);
  if (d.amount > outstanding + 0.01) return res.status(400).json({ error: "Amount exceeds what's left on this quote" });

  const [pending] = await prisma.$transaction([
    prisma.quotePendingPayment.create({ data: { quoteId, amount: d.amount, paymentDate: new Date(d.paymentDate), note: d.note } }),
    prisma.quote.update({ where: { id: quoteId }, data: { status: "SUBMITTED_TO_FINANCE" } }),
  ]);

  await recordAudit({ userId: req.user!.sub, action: "CRM_QUOTE_PAYMENT_SUBMITTED", entityType: "Quote", entityId: quoteId, afterData: { amount: d.amount } });
  res.status(201).json({ pending });
});

// Same rule as invoices' deletePendingPayment: only a not-yet-approved
// entry can be discarded — once approved it's a real InvoicePayment.
export const deleteQuotePendingPayment: RequestHandler = asyncHandler(async (req, res) => {
  const { id: quoteId, pendingId } = req.params;
  const pending = await prisma.quotePendingPayment.findUnique({ where: { id: pendingId } });
  if (!pending || pending.quoteId !== quoteId) return res.status(404).json({ error: "Pending payment not found" });
  if (pending.approved) return res.status(409).json({ error: "Already approved — it's a real payment now, not a pending entry." });

  await prisma.quotePendingPayment.delete({ where: { id: pendingId } });

  await recordAudit({ userId: req.user!.sub, action: "CRM_QUOTE_PENDING_PAYMENT_DELETE", entityType: "Quote", entityId: quoteId, beforeData: { pendingId, amount: pending.amount } });
  res.status(204).send();
});

// Finance-side: the one real fix this migration owes the old prototype —
// approving a quote payment now goes through the actual Finance transaction
// machinery (recordBankTxn, createCommissionPayable) instead of directly
// mutating in-memory invoices/payables arrays with no ledger entry at all.
// Converts a lead to a client and/or creates the invoice on the first
// approved payment, exactly like the old client-side logic did — just for
// real, in one DB transaction.
export const approveQuotePendingPayment: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = quoteApprovalSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request", details: parsed.error.flatten().fieldErrors });
  const d = parsed.data;
  const { id: quoteId, pendingId } = req.params;

  const quote = await prisma.quote.findUnique({ where: { id: quoteId }, include: { items: true, lead: true } });
  const pending = await prisma.quotePendingPayment.findUnique({ where: { id: pendingId } });
  if (!quote || !pending || pending.quoteId !== quoteId) return res.status(404).json({ error: "Pending payment not found" });
  if (pending.approved) return res.status(409).json({ error: "Already approved" });
  // Which service the money is for — against the invoice if one exists already, otherwise the quote's services.
  const existingInv = quote.invoiceId ? await prisma.invoice.findUnique({ where: { id: quote.invoiceId }, include: { items: true, payments: true } }) : null;
  const svc = resolvePaymentDept(existingInv ? existingInv.items : quote.items, existingInv ? existingInv.payments : [], d.dept, Number(pending.amount));
  if ("error" in svc) return res.status(400).json({ error: svc.error });

  const date = new Date(d.date);
  assertReceivedDate(date);
  const approvedAt = new Date();

  const result = await prisma.$transaction(async (tx) => {
    await lockUnapprovedPending(tx, "quote_pending_payments", pendingId);
    let clientId = quote.clientId;

    // First approved payment for a lead-targeted quote converts that lead
    // into a client (matching an existing one by name first) — same rule
    // as the old prototype, now a real, persisted conversion.
    if (!clientId && quote.leadId && quote.lead) {
      const existing = await tx.client.findFirst({ where: { name: { equals: quote.lead.name, mode: "insensitive" } } });
      if (existing) {
        clientId = existing.id;
      } else {
        const clientCode = nextSequentialCode("CLI-", (await tx.client.findMany({ select: { clientCode: true } })).map((c) => c.clientCode));
        const services = [...new Set([...onlyDepartments([quote.lead.serviceInterested]), ...quote.items.map((i) => i.dept)])];
        const newClient = await tx.client.create({
          data: {
            clientCode,
            name: quote.lead.name, industry: "—", city: "—", services,
            status: "ACTIVE", onboardedAt: date, accountManager: quote.lead.leadOwner, accountManagers: quote.lead.leadOwner ? [quote.lead.leadOwner] : [], salesPerson: quote.lead.leadOwner,
          },
        });
        clientId = newClient.id;
      }
      await tx.lead.update({ where: { id: quote.leadId }, data: { status: "CONVERTED", convertedClientId: clientId, stage: "WON", lostReason: null, lostNote: null, stageChangedAt: new Date(), stageSetBy: "Converted via quote" } });
      await tx.quote.update({ where: { id: quoteId }, data: { clientId } });
    }

    // Create the invoice on the first approved payment, then top it up on
    // every later one — same rule as the old prototype.
    let invoiceId = quote.invoiceId;
    let invoiceCreatedNow = false;
    if (!invoiceId) {
      invoiceCreatedNow = true;
      const invoice = await tx.invoice.create({
        data: {
          clientId: clientId!, invoiceNo: await nextInvoiceNo(tx),
          issuedAt: date, dueAt: date, items: { create: quote.items.map((i) => ({ dept: i.dept, amount: i.amount })) },
        },
      });
      invoiceId = invoice.id;
      await tx.quote.update({ where: { id: quoteId }, data: { invoiceId } });
    }

    const payment = await tx.invoicePayment.create({
      data: { invoiceId, amount: pending.amount, paidDate: date, accountId: d.accountId, note: `Quote ${quote.quoteCode} — payment confirmed by Finance`, recordedBy: req.user!.sub, dept: svc.dept, deptSplit: svc.deptSplit ?? undefined },
    });
    await recordBankTxn(tx, { accountId: d.accountId, date, type: "CREDIT", amount: Number(pending.amount), note: `Invoice from quote ${quote.quoteCode}`, refType: "INVOICE_PAYMENT", refId: payment.id });

    let commission = null;
    let salesBonus = null;
    if (quote.createdBy) {
      commission = await createCommissionPayable(tx, { salesPerson: quote.createdBy, sourceLabel: quote.quoteCode, paymentAmount: Number(pending.amount), dueAt: date, sourcePaymentId: payment.id, rate: d.commissionRate != null ? d.commissionRate / 100 : undefined });
      // Must run BEFORE this row is marked approved below — same reasoning as
      // the invoice pending-payment approval path, see salesTarget.ts.
      salesBonus = await createSalesBonusIfCrossed(tx, { salesPerson: quote.createdBy, paymentAmount: Number(pending.amount), date, sourcePaymentId: payment.id });
    }
    await tx.quotePendingPayment.update({ where: { id: pendingId }, data: { approved: true, approvedAt, invoicePayment: payment.id } });
    // First invoice for this client: advances their lead paid before converting become pending payments on it.
    if (invoiceCreatedNow) await carryLeadAdvances(tx, { clientId: clientId!, invoiceId, actorUserId: req.user!.sub });

    const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { items: true, payments: true } });
    const balance = invoiceTotal(invoice.items) - sumAmounts(invoice.payments);
    if (balance <= 0.01) await tx.quote.update({ where: { id: quoteId }, data: { status: "INVOICED" } });
    // This payment may be the one that completes the invoice — then upsell Sales tagged on earlier payments is owed.
    await createUpsellPayablesIfFullyPaid(tx, { invoiceId, invoiceNo: invoice.invoiceNo, sourcePaymentId: payment.id, date });

    return { payment, commission, salesBonus, invoiceId, clientId, balance };
  });

  await recordAudit({ userId: req.user!.sub, action: "CRM_QUOTE_PAYMENT_APPROVED", entityType: "Quote", entityId: quoteId, afterData: { pendingId, amount: pending.amount, dept: svc.label, receivedDate: d.date, salesReportedDate: pending.paymentDate.toISOString().slice(0, 10) }, ipAddress: req.ip, userAgent: req.headers["user-agent"] ?? null });
  res.status(201).json(result);
});

// Blocked once a payment has been approved against this quote — that's
// exactly when invoiceId gets set (see approveQuotePendingPayment above),
// so it doubles as "has any money actually moved" without a second query.
// Cascades items/pendingPayments (schema) — an unconfirmed pending payment
// still just gets discarded along with the quote, same as it would if
// Finance rejected it outright.
export const deleteQuote: RequestHandler = asyncHandler(async (req, res) => {
  const quote = await prisma.quote.findUnique({ where: { id: req.params.id } });
  if (!quote) return res.status(404).json({ error: "Quote not found" });
  if (notYourQuote(req, quote)) return res.status(403).json({ error: "Forbidden — not your quote" });
  if (quote.invoiceId) {
    return res.status(409).json({ error: "Can't delete a quote that's already been invoiced — its payment ledger is append-only." });
  }

  await prisma.quote.delete({ where: { id: quote.id } });

  await recordAudit({ userId: req.user!.sub, action: "CRM_QUOTE_DELETE", entityType: "Quote", entityId: quote.id, beforeData: { quoteCode: quote.quoteCode } });
  res.status(204).send();
});
