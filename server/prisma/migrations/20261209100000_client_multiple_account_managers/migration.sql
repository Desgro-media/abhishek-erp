-- A client can have several account managers. account_manager stays as the first of them.
ALTER TABLE "clients" ADD COLUMN "account_managers" TEXT[] DEFAULT ARRAY[]::TEXT[];
UPDATE "clients" SET "account_managers" = ARRAY["account_manager"] WHERE "account_manager" IS NOT NULL AND btrim("account_manager") <> '';
