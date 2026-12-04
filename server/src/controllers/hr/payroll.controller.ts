import { RequestHandler } from "express";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { recordAudit } from "../../services/audit.service";
import { resolveScopedEmployeeId } from "../../middleware/hrAccess";
import { payrollEntrySchema, payrollPaymentSchema, payrollPaymentEditSchema, payrollScheduleSchema } from "../../validation/hr.schemas";
import { computePayrollRow as computeRow, applyAdvanceRecovery } from "../../services/hr/payrollCalc";
import { buildSchedule, parseSplit, replaceSchedule } from "../../services/hr/payrollSchedule";

// HR/Admin only (mounted behind requireHRAdmin) — only employees HR has
// actually added an entry for show up, same as the old prototype.
export const listPayrollForMonth: RequestHandler = asyncHandler(async (req, res) => {
  const month = req.query.month as string;
  if (!month) return res.status(400).json({ error: "month (YYYY-MM) is required" });

  const entries = await prisma.payrollEntry.findMany({
    where: { month },
    include: { employee: { select: { id: true, name: true, employeeCode: true, dept: true } } },
  });

  const rows = await Promise.all(entries.map((e) => computeRow(e.employeeId, month)));
  res.json({ month, rows });
});

// Any signed-in employee's OWN payroll history (pinned to their token's employeeId —
// no id in the URL to tamper with). The screen shows only the headline figures
// (salary, pay cuts, final salary); the Basic/HRA/PF/PT breakdown and the employee's
// own details are included so their downloadable salary slip adds up.
export const listMyPayroll: RequestHandler = asyncHandler(async (req, res) => {
  const employeeId = req.user?.employeeId;
  if (!employeeId) return res.json({ rows: [], employee: null });
  const [entries, employee] = await Promise.all([
    prisma.payrollEntry.findMany({ where: { employeeId }, select: { month: true }, orderBy: { month: "desc" } }),
    prisma.employee.findUnique({ where: { id: employeeId }, select: { name: true, employeeCode: true, role: true, dept: true, joinedAt: true } }),
  ]);
  const computed = await Promise.all(entries.map((e) => computeRow(employeeId, e.month)));
  const rows = computed.filter((r): r is NonNullable<typeof r> => r !== null).map((r) => ({
    month: r.month, gross: r.gross, basic: r.basic, hra: r.hra, special: r.special,
    pf: r.pf, pt: r.pt, advDeduction: r.advDeduction, lopDays: r.lopDays, lopDeduction: r.lopDeduction,
    wfhExcessDays: r.wfhExcessDays, wfhDeduction: r.wfhDeduction,
    joinedAt: r.joinedAt, preJoiningDays: r.preJoiningDays, preJoiningDeduction: r.preJoiningDeduction,
    monthWorkingDays: r.monthWorkingDays, totalDeductions: r.totalDeductions,
    net: r.net, paid: r.paid, balance: r.balance, payStatus: r.payStatus,
    payments: r.payments.map((p) => ({ amount: Number(p.amount), paidDate: p.paidDate, note: p.note })),
    // Read-only for the employee: when each part is due / was paid.
    schedule: r.schedule,
  }));
  res.json({ rows, employee });
});

export const getPayrollEntry: RequestHandler = asyncHandler(async (req, res) => {
  const { employeeId, month } = req.params;
  const scoped = resolveScopedEmployeeId(req, employeeId);
  if (!scoped || scoped !== employeeId) {
    return res.status(403).json({ error: "Forbidden — you can only view your own payroll" });
  }
  const row = await computeRow(employeeId, month);
  if (!row) return res.status(404).json({ error: "No payroll entry for that employee/month" });
  res.json({ row });
});

// HR/Admin only — upsert this month's gross for an employee. Doesn't touch
// payments; a gross change after payments exist just changes net/balance on
// the next read, same as the original (nothing here is snapshotted).
export const upsertPayrollEntry: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = payrollEntrySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request", details: parsed.error.flatten().fieldErrors });
  const d = parsed.data;

  // A brand-new month gets the company's default payout split, built from that month's real net pay.
  const entry = await prisma.$transaction(async (tx) => {
    const existed = await tx.payrollEntry.findUnique({ where: { employeeId_month: { employeeId: d.employeeId, month: d.month } } });
    const e = await tx.payrollEntry.upsert({
      where: { employeeId_month: { employeeId: d.employeeId, month: d.month } },
      create: { employeeId: d.employeeId, month: d.month, gross: d.gross },
      update: { gross: d.gross },
    });
    if (!existed) {
      const policy = await tx.hrPolicy.findUnique({ where: { id: 1 } });
      const row = await computeRow(d.employeeId, d.month, tx);
      if (row && row.net > 0) await replaceSchedule(tx, e.id, buildSchedule(row.net, d.month, parseSplit(policy?.payrollDefaultSplit)));
    }
    return e;
  });

  await recordAudit({
    userId: req.user!.sub,
    action: "HR_PAYROLL_ENTRY_UPSERT",
    entityType: "PayrollEntry",
    entityId: entry.id,
    afterData: d,
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"] ?? null,
  });

  res.status(201).json({ entry });
});

// HR/Admin only — append-only. A payment that fully clears the balance also
// applies that month's deduction to every Recovering advance for this
// employee, same side effect as the old openRecordPayment().
export const recordPayrollPayment: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = payrollPaymentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request", details: parsed.error.flatten().fieldErrors });
  const d = parsed.data;
  const { employeeId, month } = req.params;

  const before = await computeRow(employeeId, month);
  if (!before) return res.status(404).json({ error: "No payroll entry for that employee/month" });
  if (before.balance <= 0) return res.status(409).json({ error: "This payroll entry is already fully paid" });

  const amount = Math.max(1, Math.min(d.amount, before.balance));
  const isFull = amount >= before.balance;

  const entry = await prisma.payrollEntry.findUniqueOrThrow({ where: { employeeId_month: { employeeId, month } } });
  const payment = await prisma.payrollPayment.create({
    data: {
      payrollEntryId: entry.id,
      amount,
      paidDate: d.paidDate ? new Date(d.paidDate) : new Date(),
      note: d.note || (isFull ? "Full settlement" : "Partial payment"),
      recordedBy: req.user!.sub,
    },
  });

  if (isFull) await applyAdvanceRecovery(prisma, employeeId, month);

  await recordAudit({
    userId: req.user!.sub,
    action: "HR_PAYROLL_PAYMENT",
    entityType: "PayrollEntry",
    entityId: entry.id,
    afterData: { amount, isFull },
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"] ?? null,
  });

  res.status(201).json({ payment, isFull });
});

// Correct or remove one recorded payment (a wrong amount/date, or a duplicate). Payments paid out through an
// approved salary withdrawal are locked — reject/adjust those from the withdrawal itself.
const loadPayment = (id: string) =>
  prisma.payrollPayment.findUnique({ where: { id }, include: { withdrawalRequest: { select: { id: true } } } });

async function findEditablePayment(paymentId: string): Promise<{ payment?: NonNullable<Awaited<ReturnType<typeof loadPayment>>>; fail?: { status: number; error: string } }> {
  const payment = await loadPayment(paymentId);
  if (!payment) return { fail: { status: 404, error: "Payment not found" } };
  if (payment.withdrawalRequest) return { fail: { status: 409, error: "This payment is the payout of an approved salary withdrawal and can't be edited here." } };
  return { payment };
}

export const updatePayrollPayment: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = payrollPaymentEditSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request", details: parsed.error.flatten().fieldErrors });
  const d = parsed.data;
  const found = await findEditablePayment(req.params.paymentId);
  if (!found.payment) return res.status(found.fail!.status).json({ error: found.fail!.error });
  const { payment } = found;

  const updated = await prisma.payrollPayment.update({
    where: { id: payment.id },
    data: {
      ...(d.amount !== undefined ? { amount: d.amount } : {}),
      ...(d.paidDate ? { paidDate: new Date(d.paidDate) } : {}),
      ...(d.note !== undefined ? { note: d.note || null } : {}),
    },
  });
  await recordAudit({
    userId: req.user!.sub,
    action: "HR_PAYROLL_PAYMENT_EDIT",
    entityType: "PayrollEntry",
    entityId: payment.payrollEntryId,
    beforeData: { amount: Number(payment.amount), paidDate: payment.paidDate, note: payment.note },
    afterData: { amount: Number(updated.amount), paidDate: updated.paidDate, note: updated.note },
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"] ?? null,
  });
  res.json({ payment: updated });
});

export const deletePayrollPayment: RequestHandler = asyncHandler(async (req, res) => {
  const found = await findEditablePayment(req.params.paymentId);
  if (!found.payment) return res.status(found.fail!.status).json({ error: found.fail!.error });
  const { payment } = found;

  await prisma.payrollPayment.delete({ where: { id: payment.id } });
  await recordAudit({
    userId: req.user!.sub,
    action: "HR_PAYROLL_PAYMENT_DELETE",
    entityType: "PayrollEntry",
    entityId: payment.payrollEntryId,
    beforeData: { amount: Number(payment.amount), paidDate: payment.paidDate, note: payment.note },
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"] ?? null,
  });
  res.json({ ok: true });
});

// Remove an employee from one month's payroll (entry, its payments and its schedule). Refused if any payment
// was the payout of an approved salary withdrawal.
export const deletePayrollEntry: RequestHandler = asyncHandler(async (req, res) => {
  const { employeeId, month } = req.params;
  const entry = await prisma.payrollEntry.findUnique({
    where: { employeeId_month: { employeeId, month } },
    include: { payments: { include: { withdrawalRequest: { select: { id: true } } } } },
  });
  if (!entry) return res.status(404).json({ error: "No payroll entry for that employee/month" });
  if (entry.payments.some((p) => p.withdrawalRequest)) {
    return res.status(409).json({ error: "This month includes the payout of an approved salary withdrawal, so it can't be removed." });
  }
  await prisma.payrollEntry.delete({ where: { id: entry.id } });
  await recordAudit({
    userId: req.user!.sub,
    action: "HR_PAYROLL_ENTRY_DELETE",
    entityType: "PayrollEntry",
    entityId: entry.id,
    beforeData: { employeeId, month, gross: Number(entry.gross), payments: entry.payments.map((p) => ({ amount: Number(p.amount), paidDate: p.paidDate, note: p.note })) },
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"] ?? null,
  });
  res.json({ ok: true });
});

// HR/Finance/Admin — set this employee-month's payout plan: an explicit list of instalments, or reset to
// the company default. The amounts must add up to the month's net pay (so a split of an odd amount can't
// lose a rupee), and an instalment that is already fully paid can't be changed or moved — only what is
// still unpaid can be re-planned. Every change is audited with who / old / new.
export const setPayrollSchedule: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = payrollScheduleSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request", details: parsed.error.flatten().fieldErrors });
  const { employeeId, month } = req.params;

  const result = await prisma.$transaction(async (tx) => {
    const before = await computeRow(employeeId, month, tx);
    if (!before) return { status: 404, error: "No payroll entry for that employee/month" } as const;
    const entry = await tx.payrollEntry.findUniqueOrThrow({ where: { employeeId_month: { employeeId, month } } });

    let next: { amount: number; dueDate: string }[];
    if ("useDefault" in parsed.data) {
      const policy = await tx.hrPolicy.findUnique({ where: { id: 1 } });
      next = buildSchedule(before.net, month, parseSplit(policy?.payrollDefaultSplit));
    } else {
      next = parsed.data.instalments;
    }
    if (before.schedule.overpayment > 0) return { status: 409, error: `Net pay is ₹${before.schedule.overpayment} lower than what was already paid — resolve that overpayment first, a schedule can't fix it.` } as const;
    const total = Math.round(next.reduce((s, r) => s + r.amount, 0) * 100) / 100;
    if (Math.abs(total - before.net) > 0.005) return { status: 400, error: `Instalments add up to ₹${total}, but this month's net pay is ₹${before.net}. They must match exactly.` } as const;

    // Paid instalments are frozen: the plan must keep them as they are, in the same positions.
    const paidRows = before.schedule.instalments.filter((i) => i.status === "Paid");
    for (const [idx, p] of paidRows.entries()) {
      const n = next[idx];
      if (!n || Math.abs(n.amount - p.amount) > 0.005 || n.dueDate !== p.dueDate) {
        return { status: 409, error: `Instalment ${idx + 1} (₹${p.amount}, due ${p.dueDate}) is already paid and can't be changed — only unpaid instalments can be re-planned.` } as const;
      }
    }

    await replaceSchedule(tx, entry.id, next);
    await recordAudit({
      userId: req.user!.sub, action: "HR_PAYROLL_SCHEDULE_SET", entityType: "PayrollEntry", entityId: entry.id,
      beforeData: { employeeId, month, instalments: before.schedule.instalments.map((i) => ({ amount: i.amount, dueDate: i.dueDate })) },
      afterData: { employeeId, month, instalments: next, source: "useDefault" in parsed.data ? "company default" : "manual" },
      ipAddress: req.ip, userAgent: req.headers["user-agent"] ?? null,
    }, tx);
    return { status: 200 } as const;
  });

  if (result.status !== 200) return res.status(result.status).json({ error: (result as any).error });
  res.json({ row: await computeRow(employeeId, month) });
});
