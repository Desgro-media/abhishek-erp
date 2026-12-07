-- CreateEnum
CREATE TYPE "ProductionWorkKind" AS ENUM ('SHOOT', 'EDIT');

-- CreateEnum
CREATE TYPE "ProductionWorkStatus" AS ENUM ('SUBMITTED', 'APPROVED', 'REDO');

-- CreateTable
CREATE TABLE "production_work" (
    "id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "task_id" TEXT,
    "employee_id" TEXT NOT NULL,
    "kind" "ProductionWorkKind" NOT NULL,
    "title" TEXT NOT NULL,
    "videos" INTEGER NOT NULL DEFAULT 1,
    "due_date" DATE,
    "done_date" DATE NOT NULL,
    "status" "ProductionWorkStatus" NOT NULL DEFAULT 'SUBMITTED',
    "redos" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,
    "link" TEXT,
    "added" BOOLEAN NOT NULL DEFAULT false,
    "reviewed_by" TEXT,
    "reviewed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "production_work_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "production_work_employee_id_done_date_idx" ON "production_work"("employee_id", "done_date");

-- CreateIndex
CREATE INDEX "production_work_client_id_done_date_idx" ON "production_work"("client_id", "done_date");

-- CreateIndex
CREATE INDEX "production_work_task_id_idx" ON "production_work"("task_id");

-- AddForeignKey
ALTER TABLE "production_work" ADD CONSTRAINT "production_work_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_work" ADD CONSTRAINT "production_work_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "client_tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_work" ADD CONSTRAINT "production_work_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

