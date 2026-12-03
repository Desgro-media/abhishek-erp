-- AlterEnum: one more "couldn't reach them" pipeline stage, right after Not Connected 2. Additive.
ALTER TYPE "LeadStage" ADD VALUE 'NOT_RESPONDING' AFTER 'NOT_CONNECTED_2';
