-- The service (department) a client payment was for. Null on older rows = split by invoice line amounts, as before.
ALTER TABLE "invoice_payments" ADD COLUMN "dept" TEXT;
ALTER TABLE "invoice_pending_payments" ADD COLUMN "dept" TEXT;
