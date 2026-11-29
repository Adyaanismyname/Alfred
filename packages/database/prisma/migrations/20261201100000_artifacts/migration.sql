-- Artifacts: where a stored file came from, and how long it is kept.
ALTER TABLE "attachments" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'whatsapp',
ADD COLUMN "sourceRef" TEXT,
ADD COLUMN "expiresAt" TIMESTAMPTZ(3);

-- Existing rows: LMS downloads were marked by textSource, reports by direction.
UPDATE "attachments" SET "source" = 'lms' WHERE "textSource" LIKE 'lms:%';
UPDATE "attachments" SET "source" = 'generated' WHERE "direction" = 'OUT';

CREATE INDEX "attachments_source_sourceRef_idx" ON "attachments"("source", "sourceRef");
CREATE INDEX "attachments_sha256_idx" ON "attachments"("sha256");

-- Delivery receipts, tracked apart from provider acceptance (status SENT).
ALTER TABLE "channel_outbound" ADD COLUMN "delivery" TEXT,
ADD COLUMN "deliveredAt" TIMESTAMPTZ(3);
