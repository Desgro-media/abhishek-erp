// Payroll rules that apply from December 2026. Payroll is recomputed on every read, so earlier months keep
// the rules they were paid on. Mirrored by payrollDaysIn() in public/js/app.js.
//   - salary is priced on a fixed 25 working days a month;
//   - leave / WFH marked before the joining date is ignored: those days are already unpaid as "before
//     joining", so counting them again as Loss of Pay would deduct the same day twice.
export const PAYROLL_DAYS_PER_MONTH = 25;
export const PAYROLL_RULES_FROM = "2026-12";
export const usesCurrentPayrollRules = (month: string) => month >= PAYROLL_RULES_FROM;
