-- CreateEnum
CREATE TYPE "InboxStatus" AS ENUM ('RECEIVED', 'BUFFERED', 'DISPATCHED', 'HANDLED', 'FAILED');

-- CreateEnum
CREATE TYPE "OutboundStatus" AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED');

-- CreateEnum
CREATE TYPE "ResponsibilityStatus" AS ENUM ('OPEN', 'DONE', 'DROPPED');

-- DropIndex
DROP INDEX "channel_messages_receivedAt_idx";

-- AlterTable
ALTER TABLE "approvals" ADD COLUMN     "promptedAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "channel_messages" ADD COLUMN     "attachmentId" UUID,
ADD COLUMN     "chatId" TEXT NOT NULL,
ADD COLUMN     "error" TEXT,
ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'text',
ADD COLUMN     "quotedId" TEXT,
ADD COLUMN     "quotedText" TEXT,
ADD COLUMN     "runId" UUID,
ADD COLUMN     "sentAt" TIMESTAMPTZ(3) NOT NULL,
ADD COLUMN     "status" "InboxStatus" NOT NULL DEFAULT 'RECEIVED',
ADD COLUMN     "text" TEXT,
ADD COLUMN     "viaVoice" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "channel_outbound" (
    "id" UUID NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'whatsapp',
    "dedupeKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "refType" TEXT,
    "refId" TEXT,
    "text" TEXT,
    "attachmentId" UUID,
    "asVoice" BOOLEAN NOT NULL DEFAULT false,
    "replyToId" TEXT,
    "status" "OutboundStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "providerMessageId" TEXT,
    "sentAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_outbound_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attachments" (
    "id" UUID NOT NULL,
    "direction" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "text" TEXT,
    "textSource" TEXT,
    "caption" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "responsibilities" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "details" TEXT,
    "status" "ResponsibilityStatus" NOT NULL DEFAULT 'OPEN',
    "dueAt" TIMESTAMPTZ(3),
    "nextFollowUpAt" TIMESTAMPTZ(3),
    "followUpCount" INTEGER NOT NULL DEFAULT 0,
    "lastFollowUpAt" TIMESTAMPTZ(3),
    "source" TEXT NOT NULL DEFAULT 'USER_STATED',
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "responsibilities_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "channel_outbound_dedupeKey_key" ON "channel_outbound"("dedupeKey");

-- CreateIndex
CREATE INDEX "channel_outbound_status_availableAt_idx" ON "channel_outbound"("status", "availableAt");

-- CreateIndex
CREATE INDEX "channel_outbound_providerMessageId_idx" ON "channel_outbound"("providerMessageId");

-- CreateIndex
CREATE INDEX "attachments_createdAt_idx" ON "attachments"("createdAt" DESC);

-- CreateIndex
CREATE INDEX "responsibilities_status_nextFollowUpAt_idx" ON "responsibilities"("status", "nextFollowUpAt");

-- CreateIndex
CREATE INDEX "channel_messages_status_receivedAt_idx" ON "channel_messages"("status", "receivedAt");

