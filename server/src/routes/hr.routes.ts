import { Router } from "express";
import { authenticate } from "../middleware/auth";
import { requireHRAdmin, requireHRAdminOrFinance } from "../middleware/hrAccess";
import * as employees from "../controllers/hr/employees.controller";
import * as attendance from "../controllers/hr/attendance.controller";
import * as leave from "../controllers/hr/leave.controller";
import * as advances from "../controllers/hr/advances.controller";
import * as complaints from "../controllers/hr/complaints.controller";
import * as hiring from "../controllers/hr/hiring.controller";
import * as notices from "../controllers/hr/notices.controller";
import * as policy from "../controllers/hr/policy.controller";
import * as payroll from "../controllers/hr/payroll.controller";
import * as programs from "../controllers/hr/programs.controller";

const router = Router();

// Every HR route requires a logged-in session; most also require
// requireHRAdmin — routes without it do their own "own record only" scoping
// via resolveScopedEmployeeId (see each controller for the exact rule).
router.use(authenticate);

// Employees
router.get("/employees", employees.listEmployees); // HR/Admin only (checked inside)
router.get("/employees/directory", employees.listEmployeeDirectory); // HR/Admin/Sales/Clients — name+dept only (checked inside)
router.get("/employees/colleagues", employees.listColleagues); // any signed-in user: own department (HR/Admin/Sales Head: everyone)
router.get("/employees/me", employees.getMyEmployeeRecord);
router.get("/employees/:id", employees.getEmployee); // self-or-HR (checked inside)
router.post("/employees", requireHRAdmin, employees.createEmployee);
router.patch("/employees/:id", requireHRAdmin, employees.updateEmployee);
router.get("/employees/:id/salary-revisions", employees.listSalaryRevisions); // self-or-HR
router.post("/employees/:id/salary-revisions", requireHRAdmin, employees.addSalaryRevision);
router.post("/employees/:id/grant-access", requireHRAdmin, employees.grantAccess);
router.patch("/employees/:id/access", requireHRAdmin, employees.updateAccess);

// Offboarding lifecycle — HR/Admin only.
router.post("/employees/:id/notice-period", requireHRAdmin, employees.markNoticePeriod);
router.post("/employees/:id/cancel-notice-period", requireHRAdmin, employees.cancelNoticePeriod);
router.post("/employees/:id/confirm-departure", requireHRAdmin, employees.confirmDeparture);
router.post("/employees/:id/reinstate", requireHRAdmin, employees.reinstateEmployee);

// Attendance
router.get("/attendance", requireHRAdmin, attendance.listAttendanceForDate);
router.post("/attendance", requireHRAdmin, attendance.markAttendance);
router.get("/attendance/summary", requireHRAdmin, attendance.getMonthlySummary);
router.get("/attendance/:employeeId/history", attendance.getAttendanceHistory); // self-or-HR

// Leave
router.get("/leave-requests", leave.listLeaveRequests); // self-or-HR (checked inside)
router.post("/leave-requests", leave.createLeaveRequest); // self-service or HR-for-any
router.patch("/leave-requests/:id", requireHRAdmin, leave.decideLeaveRequest);
router.post("/leave-requests/:id/cancel", leave.cancelLeaveRequest); // own pending request, or HR (checked inside)
router.get("/leave-balance", requireHRAdmin, leave.listAllLeaveBalances);
router.get("/leave-balance/:employeeId", leave.getLeaveBalance); // self-or-HR
router.post("/leave-balance/:employeeId/update-balances", requireHRAdmin, leave.updateLeaveBalances);
router.post("/leave-balance/:employeeId/adjustments", requireHRAdmin, leave.addLeaveAdjustment);

// Advances
router.get("/advances", advances.listAdvances); // self-or-HR (checked inside)
router.post("/advances", advances.createAdvance); // self-service or HR-for-any
router.patch("/advances/:id", requireHRAdmin, advances.decideAdvance);

// Complaints — anonymous by design, see complaints.controller.ts
router.post("/complaints", complaints.createComplaint); // any authenticated user
router.get("/complaints", requireHRAdmin, complaints.listComplaints);
router.patch("/complaints/:id", requireHRAdmin, complaints.updateComplaint);

// Hiring
router.get("/positions", requireHRAdmin, hiring.listPositions);
router.post("/positions", requireHRAdmin, hiring.createPosition);
router.patch("/positions/:id", requireHRAdmin, hiring.updatePosition);
router.post("/candidates", requireHRAdmin, hiring.createCandidate);
router.patch("/candidates/:id", requireHRAdmin, hiring.updateCandidate);
router.post("/offer-letter/pdf", requireHRAdmin, hiring.offerLetterPdf);
router.post("/candidates/:id/offer-letter/send", requireHRAdmin, hiring.sendOfferLetter);
router.get("/candidates/:id/resume", requireHRAdmin, hiring.downloadCandidateResume);

// Notices — visible company-wide, writes are HR/Admin only
router.get("/notices", notices.listNotices);
router.post("/notices", requireHRAdmin, notices.createNotice);
router.patch("/notices/:id", requireHRAdmin, notices.updateNotice);
router.delete("/notices/:id", requireHRAdmin, notices.deleteNotice);

// Policy — readable company-wide, writes are HR/Admin only
router.get("/policy", policy.getPolicy);
router.patch("/policy", requireHRAdmin, policy.updatePolicy);
router.post("/policy/holidays", requireHRAdmin, policy.addHoliday);
router.delete("/policy/holidays/:date", requireHRAdmin, policy.removeHoliday);

// Payroll
router.get("/payroll", requireHRAdminOrFinance, payroll.listPayrollForMonth);
router.get("/payroll/mine", payroll.listMyPayroll); // own history only — pinned to the caller's employeeId
router.get("/payroll/:employeeId/:month", payroll.getPayrollEntry); // self-or-HR
router.post("/payroll/entries", requireHRAdmin, payroll.upsertPayrollEntry);

// HR programs. Who may manage is decided inside the handlers (HR/Admin or leadership); everyone signed in can read
// their own invitations and rate programs they attended.
router.get("/programs", programs.listPrograms);
router.get("/programs/mine", programs.myPrograms);
router.get("/programs/calendar", programs.calendarPrograms);
router.post("/programs", programs.createProgram);
router.put("/programs/:id", programs.updateProgram);
router.delete("/programs/:id", programs.deleteProgram);
router.post("/programs/:id/complete", programs.completeProgram);
router.post("/programs/:id/feedback", programs.submitFeedback);
router.get("/programs/:id/responses", programs.programResponses);
router.post("/programs/:id/share-results", programs.shareResults);
router.put("/payroll/:employeeId/:month/schedule", requireHRAdminOrFinance, payroll.setPayrollSchedule);
router.post("/payroll/:employeeId/:month/payments", requireHRAdminOrFinance, payroll.recordPayrollPayment);
router.patch("/payroll/payments/:paymentId", requireHRAdminOrFinance, payroll.updatePayrollPayment);
router.delete("/payroll/payments/:paymentId", requireHRAdminOrFinance, payroll.deletePayrollPayment);
router.delete("/payroll/:employeeId/:month", requireHRAdminOrFinance, payroll.deletePayrollEntry);

export default router;
