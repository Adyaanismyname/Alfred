-- AlterEnum
ALTER TYPE "AcademicKind" ADD VALUE 'EVENT';

-- AlterTable
ALTER TABLE "academic_courses" ADD COLUMN     "contentsSyncedAt" TIMESTAMPTZ(3),
ADD COLUMN     "current" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "endAt" TIMESTAMPTZ(3),
ADD COLUMN     "lastSeenAt" TIMESTAMPTZ(3),
ADD COLUMN     "removedAt" TIMESTAMPTZ(3),
ADD COLUMN     "startAt" TIMESTAMPTZ(3),
ADD COLUMN     "teachers" TEXT[];

-- AlterTable
ALTER TABLE "academic_records" ADD COLUMN     "closeAt" TIMESTAMPTZ(3),
ADD COLUMN     "cmid" TEXT,
ADD COLUMN     "data" JSONB,
ADD COLUMN     "removedAt" TIMESTAMPTZ(3),
ADD COLUMN     "status" TEXT;

-- AlterTable
ALTER TABLE "record_changes" ADD COLUMN     "notifiedAt" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "record_changes_notifiedAt_idx" ON "record_changes"("notifiedAt");


-- AlterTable
ALTER TABLE "academic_courses" ADD COLUMN     "progress" INTEGER;

