import { z } from "zod";
import { MOVABLE_STAGES, LOST_REASONS } from "../services/leadStage";

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD");

export const clientCreateSchema = z.object({
  name: z.string().min(1),
  industry: z.string().optional(),
  city: z.string().optional(),
  services: z.array(z.string()).default([]),
  accountManager: z.string().optional(),
  // Several account managers; when given it wins over accountManager.
  accountManagers: z.array(z.string()).optional(),
  salesPerson: z.string().optional(),
  billingType: z.enum(["PREPAID", "POSTPAID"]).default("PREPAID"),
});
export const clientUpdateSchema = z.object({
  name: z.string().min(1).optional(),
  industry: z.string().optional(),
  city: z.string().optional(),
  services: z.array(z.string()).optional(),
  status: z.enum(["ACTIVE", "PAUSED", "CHURNED"]).optional(),
  accountManager: z.string().optional(),
  accountManagers: z.array(z.string()).optional(),
  salesPerson: z.string().optional(),
  billingType: z.enum(["PREPAID", "POSTPAID"]).optional(),
});

// A note on one conversation with a lead.
export const leadNoteSchema = z.object({
  body: z.string().trim().min(1, "Write what was discussed").max(4000),
  nextAction: z.string().trim().max(500).optional(),
});

export const leadCreateSchema = z.object({
  name: z.string().min(1),
  phone: z.string().optional(),
  email: z.string().email().optional(),
  source: z.string().min(1),
  serviceInterested: z.string().min(1),
  leadOwner: z.string().optional(),
});
// Public get-started form. owner/status are NOT accepted from the client and the owner is left unassigned. The source
// is "Meta" unless `from` is "organic" (the page was opened as get-started.html?src=organic, e.g. the Instagram bio link).
// `website` is the honeypot (humans never see it).
export const SERVICE_INTERESTED_OPTIONS = ["Marketing Consultation", "Web Development", "Production", "Graphic Design", "Performance Marketing"] as const;
export const publicLeadSchema = z.object({
  name: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(5, "Enter your phone number").max(30).regex(/^[0-9+()\-\s]+$/, "Enter a valid phone number"),
  serviceInterested: z.enum(SERVICE_INTERESTED_OPTIONS),
  notes: z.string().trim().max(1000).optional().or(z.literal("")),
  website: z.string().optional(),
  from: z.string().max(40).optional(),
});
export const leadUpdateSchema = leadCreateSchema.partial().extend({
  status: z.enum(["NEW", "CONTACTED", "QUALIFIED", "CONVERTED", "LOST"]).optional(),
  // Explicit null (not just omission) puts a lead back in the Open queue.
  leadOwner: z.string().nullable().optional(),
});

export const quoteItemSchema = z.object({ dept: z.string().min(1), amount: z.number().positive() });
export const quoteCreateSchema = z.object({
  clientId: z.string().uuid().optional(),
  leadId: z.string().uuid().optional(),
  items: z.array(quoteItemSchema).min(1),
  // No title: it's generated server-side (QT/DDMMYY/serial) and any client-sent value is dropped.
}).refine((d) => !!d.clientId !== !!d.leadId, { message: "Exactly one of clientId or leadId is required" });
export const quoteUpdateSchema = z.object({
  // Explicit null (not just omission) clears the other party field when
  // reassigning a quote between a client and a lead — see the controller.
  clientId: z.string().uuid().nullable().optional(),
  leadId: z.string().uuid().nullable().optional(),
  items: z.array(quoteItemSchema).min(1).optional(),
}).refine((d) => d.clientId === undefined || d.leadId === undefined || !(d.clientId && d.leadId), { message: "A quote can't have both a client and a lead" });

export const quotePendingPaymentSchema = z.object({
  amount: z.number().positive(),
  paymentDate: dateStr,
  note: z.string().optional(),
});
export const quoteApprovalSchema = z.object({
  accountId: z.string().uuid(),
  date: dateStr, // date received — set/confirmed by Finance, see invoicePendingApprovalSchema
  commissionRate: z.number().min(0).max(100).optional(),
  dept: z.string().trim().min(1).max(80).optional(), // the service this payment is for — see services/finance/paymentDept.ts
});
export const quoteConvertSchema = z.object({
  issuedAt: dateStr,
  dueAt: dateStr,
});

export const taskCreateSchema = z.object({
  title: z.string().min(1),
  assignedTo: z.string().optional(),
  assigneeUserId: z.string().optional(),
  dueAt: dateStr,
});
export const taskUpdateSchema = z.object({
  title: z.string().min(1).optional(),
  assignedTo: z.string().optional(),
  assigneeUserId: z.string().optional(),
  dueAt: dateStr.optional(),
  status: z.enum(["TODO", "IN_PROGRESS", "REVIEW", "DONE"]).optional(),
  revisions: z.number().int().min(0).optional(),
});

export const contentItemCreateSchema = z.object({
  title: z.string().min(1),
  type: z.string().min(1),
  platforms: z.array(z.string()).default([]),
  assignee: z.string().optional(),
  assigneeUserId: z.string().optional(),
  stage: z.enum(["IDEA", "SCRIPTING", "PRODUCTION", "EDIT", "GRAPHIC", "REVIEW", "SCHEDULED", "PUBLISHED"]).default("IDEA"),
  dueAt: dateStr,
  notes: z.string().optional(),
});
export const contentItemUpdateSchema = contentItemCreateSchema.partial();

export const metaCampaignCreateSchema = z.object({
  name: z.string().min(1),
  objective: z.string().min(1),
  platform: z.string().min(1),
  status: z.enum(["ACTIVE", "PAUSED"]).default("ACTIVE"),
  spend: z.number().nonnegative(),
  impressions: z.number().int().nonnegative(),
  clicks: z.number().int().nonnegative(),
  leads: z.number().int().nonnegative(),
  startAt: dateStr,
});
export const metaCampaignUpdateSchema = metaCampaignCreateSchema.partial();

// ---- Client collaboration data ----
// Optional text: trimmed, and a blank string means "not set" (stored as null).
const optText = (max: number) => z.string().trim().max(max).optional().transform((v) => (v ? v : null));
// Asset links are rendered as <a href>, so only http(s) is accepted — never javascript: or data: URLs.
const httpUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((v) => /^https?:\/\/[^\s]+$/i.test(v), "Must be a http(s) link");

export const adAccessSchema = z.object({
  platform: z.string().trim().min(1).max(100),
  accountId: optText(100),
  accessEmail: z
    .string()
    .trim()
    .max(200)
    .refine((v) => v === "" || z.string().email().safeParse(v).success, "Invalid email")
    .optional()
    .transform((v) => (v ? v : null)),
  status: z.enum(["GRANTED", "PENDING", "REVOKED"]),
  notes: optText(1000),
});
export const campaignBriefSchema = z.object({
  objective: optText(500),
  audience: optText(500),
  budget: optText(200),
});
export const brandAssetSchema = z.object({
  name: z.string().trim().min(1).max(200),
  link: z
    .union([httpUrl, z.literal("")])
    .optional()
    .transform((v) => (v ? v : null)),
  notes: optText(500),
});
export const clientMeetingSchema = z.object({
  date: dateStr,
  attendees: z.string().trim().min(1).max(500),
  notes: z.string().trim().min(1).max(5000),
});

// One day of DesGro's own Meta ad numbers. Money is capped well above any real daily spend so a
// stray extra zero is caught rather than stored. The "no future dates" rule needs today's date, so
// it lives in the controller.
export const ownAdMetricSchema = z.object({
  date: dateStr,
  spend: z.number().nonnegative().max(100_000_000),
  revenue: z.number().nonnegative().max(1_000_000_000),
  leads: z.number().int().nonnegative().max(1_000_000),
  purchases: z.number().int().nonnegative().max(1_000_000),
  note: z.string().trim().max(300).optional(),
});

// A Performance Marketing client's daily ad numbers have exactly the shape of DesGro's own.
export const clientAdMetricSchema = ownAdMetricSchema;

// DesGro's own numbers can also be logged against one ERP service (validated against the service list in the controller);
// "" / missing = not tied to a service.
export const ownAdMetricServiceSchema = ownAdMetricSchema.extend({ service: z.string().trim().max(60).optional(), id: z.string().uuid().optional() });

// Currencies a client's ad numbers can be tracked in: India plus the GCC states (and USD, which GCC ad accounts often bill in).
export const AD_CURRENCIES = ["INR", "AED", "SAR", "QAR", "KWD", "BHD", "OMR", "USD"] as const;
export const adCurrencySchema = z.object({ currency: z.enum(AD_CURRENCIES) });

// Moving a lead along the pipeline. WON isn't accepted (only a real conversion makes a lead Won) and LOST
// has its own endpoint because it needs a reason.
export const leadStageSchema = z.object({ stage: z.enum(MOVABLE_STAGES) });
export const leadLostSchema = z.object({
  reason: z.enum(LOST_REASONS),
  note: z.string().trim().max(500).optional().transform((v) => (v ? v : null)),
});

// ---- Lead payments, convert, threshold ----
export const leadPaymentSchema = z.object({
  amount: z.number().positive().max(100_000_000).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, "At most 2 decimal places"),
  paymentDate: dateStr,
  mode: z.enum(["BANK_TRANSFER", "UPI", "CASH", "CHEQUE"]),
  note: z.string().trim().max(500).optional().transform((v) => (v ? v : null)),
});
export const leadConvertSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  industry: z.string().trim().max(100).optional(),
  city: z.string().trim().max(100).optional(),
  services: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  billingType: z.enum(["PREPAID", "POSTPAID"]).optional(),
  onboardedAt: dateStr.optional(),
});
export const leadSettingsSchema = z.object({ conversionThreshold: z.number().positive().max(100_000_000) });

// ---- Service-board cards (Client > Services). Stage / type / platform names are checked against the service's board in the controller.
const optDate = dateStr.nullable().optional();
const cardFields = {
  title: z.string().trim().min(1).max(200),
  type: z.string().trim().max(80).optional(),
  stage: z.string().trim().max(80).optional(),
  platforms: z.array(z.string().max(60)).max(20).optional(),
  assignedTo: z.string().trim().max(120).optional(),
  assigneeUserId: z.string().optional(),
  clientAssigned: z.boolean().optional(),
  start: optDate,
  due: optDate,
  notes: z.string().trim().max(2000).optional(),
};
export const boardCardCreateSchema = z.object({ service: z.string().min(1).max(60), ...cardFields });
export const boardCardUpdateSchema = z.object(cardFields).partial();
export const boardProjectCreateSchema = z.object({
  service: z.string().min(1).max(60),
  type: z.string().min(1).max(80),
  name: z.string().trim().min(1).max(160),
  start: dateStr,
  assignedTo: z.string().trim().max(120).optional(),
  assigneeUserId: z.string().optional(),
  // The dated schedule, worked out on the page from the working-day calendar; titles must match the type's task list.
  tasks: z.array(z.object({ title: z.string().min(1).max(200), start: dateStr, due: dateStr })).min(1).max(40),
});

// "Start / retain a consultation month": the dated schedule is worked out on the page; titles must match the month's task list.
export const boardCycleCreateSchema = z.object({
  start: dateStr,
  retained: z.boolean(),
  assignedTo: z.string().trim().max(120).optional(),
  assigneeUserId: z.string().optional(),
  tasks: z.array(z.object({ title: z.string().min(1).max(200), start: dateStr, due: dateStr })).min(1).max(40),
});

// A department's edit of its client board (Departments → Board setup). `was` on a stage names the column it used to be, so renaming
// a column moves its cards with it; a column with no `was` is new; a column left out is removed (its cards fall back to the one before).
const nm = z.string().trim().min(1).max(80);
export const boardSetupSchema = z.object({
  stages: z.array(z.object({ name: nm, was: nm.optional() })).min(2).max(12),
  types: z.array(nm).max(30).optional(),
  platforms: z.array(nm).max(20).optional(),
  monthlyTasks: z.array(z.object({ name: z.string().trim().min(1).max(200), days: z.number().int().min(1).max(60), type: nm.default("Other"), newOnly: z.boolean().optional() })).min(1).max(30).optional(),
  projectTasks: z.record(nm, z.array(z.object({ name: z.string().trim().min(1).max(200), days: z.number().int().min(1).max(60) })).min(1).max(40)).optional(),
});

// ---- Per-service client meetings (Client > Services). A scheduled one shows in the Calendar; a held one needs its minutes.
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Expected HH:MM");
export const MEETING_MODES = ["Google Meet", "In person", "Call"] as const;
export const serviceMeetingSchema = z.object({
  service: z.string().min(1).max(60),
  status: z.enum(["SCHEDULED", "HELD"]),
  date: dateStr,
  time: hhmm.or(z.literal("")).optional(),
  mode: z.enum(MEETING_MODES).optional(),
  attendees: z.string().trim().max(500).default(""),
  agenda: z.string().trim().max(1000).default(""),
  notes: z.string().trim().max(5000).default(""),
  actionItems: z.string().trim().max(2000).default(""),
});

// ---- A website client's links and setup.
const webUrl = z.string().trim().max(500).refine((u) => u === "" || /^https?:\/\/\S+$/i.test(u), "Must start with http:// or https://");
export const webDetailsSchema = z.object({
  stagingUrl: webUrl, liveUrl: webUrl,
  domain: z.string().trim().max(200), hosting: z.string().trim().max(200), platform: z.string().trim().max(200), notes: z.string().trim().max(2000),
});
