-- CreateTable
CREATE TABLE "marketing_months" (
    "month" TEXT NOT NULL,
    "applications" INTEGER NOT NULL,
    "updated_by" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "marketing_months_pkey" PRIMARY KEY ("month")
);
