import type { Prisma } from "@prisma/client";
import { prisma } from "../../db/prisma";
import { computeLopDays, computeWfhExcessDays } from "./leaveBalance";
import { workingDaysInMonth } from "./workingDays";
import { effectiveSchedule } from "./payrollSchedule";

// Same formula as the old computePayrollRow() in app.js: 60/20/20 basic/HRA/
// special split, 12% PF on basic, flat ₹200 PT, LOP priced at gross/working
// days, advance deduction capped at each Recovering advance's balance.
// `db` defaults to the shared client; a caller already inside a transaction passes its
// own client so the whole calculation runs on that one connection — otherwise a burst of
// concurrent transactions each holding a connection while waiting for a second one can
// exhaust the pool and stall.
// An advance only comes off a payroll month on/after the one the employee asked for (YYYY-MM strings compare
// correctly). No month on file (older requests) = recover from whichever month is processed next.
const dueInMonth = (a: { deductFromMonth: string | null }, month: string) => !a.deductFromMonth || a.deductFromMonth <= month;

// Company rule: from December 2026, salary is priced on 25 working days whatever the calendar month holds.
// Earlier months keep the real calendar count they were paid on (payroll is recomputed on every read, so
// applying 25 to them would change months already settled). Attendance and leave always use the real calendar.
// Mirrored by payrollDaysIn() in public/js/app.js.
export const PAYROLL_DAYS_PER_MONTH = 25;
export const FIXED_PAYROLL_DAYS_FROM = "2026-12";

export async function computePayrollRow(employeeId: string, month: string, db: Prisma.TransactionClient = prisma) {
  const entry = await db.payrollEntry.findUnique({
    where: { employeeId_month: { employeeId, month } },
    include: { payments: { orderBy: { paidDate: "asc" } }, instalments: true },
  });
  if (!entry) return null;

  const gross = Number(entry.gross);
  const basic = Math.round(gross * 0.6);
  const hra = Math.round(gross * 0.2);
  const special = gross - basic - hra;
  // PF and professional tax are not deducted (company decision) — kept as 0 so the
  // payslip/API shape doesn't change.
  const pf = 0;
  const pt = 0;

  const recoveringAdvances = (await db.advance.findMany({ where: { employeeId, status: "RECOVERING" } })).filter((a) => dueInMonth(a, month));
  const advDeduction = recoveringAdvances.reduce((sum, a) => sum + Math.min(Number(a.monthlyDeduction), Number(a.balance)), 0);

  const fixedDays = month >= FIXED_PAYROLL_DAYS_FROM;
  const monthWorkingDays = fixedDays ? PAYROLL_DAYS_PER_MONTH : await workingDaysInMonth(month, db);
  // A month can hold 26-27 real working days; leave for all of them must not cost more than the full salary.
  const rawLopDays = await computeLopDays(employeeId, month, db);
  const lopDays = fixedDays ? Math.min(rawLopDays, monthWorkingDays) : rawLopDays;
  const perDayRate = monthWorkingDays ? gross / monthWorkingDays : 0;

  // Joined partway through the month (or after it): pay only the working days from the joining date on.
  // Whatever those days fall short of the month's salary days comes off at the same per-day rate as LOP.
  const employee = await db.employee.findUnique({ where: { id: employeeId }, select: { joinedAt: true } });
  const joinedIso = employee?.joinedAt.toISOString().slice(0, 10) ?? "";
  const joinedMonth = joinedIso.slice(0, 7);
  let preJoiningDays = 0;
  if (joinedMonth > month) preJoiningDays = monthWorkingDays;
  else if (joinedMonth === month) preJoiningDays = Math.max(0, monthWorkingDays - (await workingDaysInMonth(month, db, Number(joinedIso.slice(8, 10)))));
  const preJoiningDeduction = preJoiningDays >= monthWorkingDays ? gross : Math.round(perDayRate * preJoiningDays);
  const lopDeduction = Math.round(perDayRate * lopDays);

  const wfhExcessDays = await computeWfhExcessDays(employeeId, month, db);
  const wfhDeduction = Math.round(perDayRate * 0.25 * wfhExcessDays);

  const totalDeductions = pf + pt + advDeduction + lopDeduction + wfhDeduction + preJoiningDeduction;
  const net = gross - totalDeductions;
  const paid = entry.payments.reduce((sum, p) => sum + Number(p.amount), 0);
  const balance = Math.max(0, net - paid);
  const payStatus = paid <= 0 ? "Unpaid" : balance > 0 ? "Partially Paid" : paid > net ? "Overpaid" : "Paid";

  return {
    employeeId,
    month,
    gross,
    basic,
    hra,
    special,
    pf,
    pt,
    advDeduction,
    lopDays,
    lopDeduction,
    wfhExcessDays,
    wfhDeduction,
    joinedAt: joinedIso || null,
    preJoiningDays,
    preJoiningDeduction,
    monthWorkingDays,
    totalDeductions,
    net,
    paid,
    balance,
    payStatus,
    payments: entry.payments,
    // Derived from the plan + payment records every time (see payrollSchedule.ts).
    schedule: effectiveSchedule(entry.instalments, entry.payments, net, new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)),
  };
}

// A payment that fully clears a month's balance also applies that month's
// deduction to every Recovering advance for the employee — the deduction was
// already taken out of net pay, so this is what actually pays the advance down.
// Shared by HR's manual payroll payment and by an approved withdrawal request
// that happens to clear the balance, so the two can never drift apart.
export async function applyAdvanceRecovery(db: Pick<Prisma.TransactionClient, "advance">, employeeId: string, month: string): Promise<void> {
  const recovering = (await db.advance.findMany({ where: { employeeId, status: "RECOVERING" } })).filter((a) => dueInMonth(a, month));
  for (const a of recovering) {
    const newBalance = Math.max(0, Number(a.balance) - Number(a.monthlyDeduction));
    await db.advance.update({
      where: { id: a.id },
      data: { balance: newBalance, status: newBalance === 0 ? "RECOVERED" : "RECOVERING" },
    });
  }
}

// The payroll month a Withdrawal Request can draw against: the most recent one
// that has fully ended, i.e. the calendar month before today's. (Uses the
// server's local calendar, like workingDaysInMonth — for a couple of hours
// around midnight on the 1st the server and IST can disagree by a month.)
export function closedPayrollMonth(now: Date = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
