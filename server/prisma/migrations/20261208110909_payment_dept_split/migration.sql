-- A payment for several services at once: { dept: amount }, set instead of dept.
ALTER TABLE "invoice_payments" ADD COLUMN "dept_split" JSONB;
