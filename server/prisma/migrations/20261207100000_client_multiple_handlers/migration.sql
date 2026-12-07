-- A client can have more than one handler in a department: one row per person instead of one per department.
DROP INDEX "client_assignments_client_id_dept_key";
CREATE UNIQUE INDEX "client_assignments_client_id_dept_employee_id_key" ON "client_assignments"("client_id", "dept", "employee_id");
CREATE INDEX "client_assignments_client_id_dept_idx" ON "client_assignments"("client_id", "dept");

-- Performance Marketing handlers move to client_assignments too. clients.pm_owner_id is kept (mirrors the first handler).
INSERT INTO "client_assignments" ("id", "client_id", "dept", "employee_id", "updated_by", "created_at", "updated_at")
SELECT gen_random_uuid()::text, c."id", 'Performance Marketing', c."pm_owner_id", 'migration', NOW(), NOW()
FROM "clients" c
WHERE c."pm_owner_id" IS NOT NULL
ON CONFLICT DO NOTHING;
