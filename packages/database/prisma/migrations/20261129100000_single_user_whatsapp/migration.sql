-- DropForeignKey
ALTER TABLE "agent_runs" DROP CONSTRAINT "agent_runs_userId_fkey";

-- DropForeignKey
ALTER TABLE "approvals" DROP CONSTRAINT "approvals_userId_fkey";

-- DropForeignKey
ALTER TABLE "automations" DROP CONSTRAINT "automations_userId_fkey";

-- DropForeignKey
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_userId_fkey";

-- DropForeignKey
ALTER TABLE "importance_rules" DROP CONSTRAINT "importance_rules_userId_fkey";

-- DropForeignKey
ALTER TABLE "integration_accounts" DROP CONSTRAINT "integration_accounts_userId_fkey";

-- DropForeignKey
ALTER TABLE "memories" DROP CONSTRAINT "memories_userId_fkey";

-- DropForeignKey
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_userId_fkey";

-- DropForeignKey
ALTER TABLE "settings" DROP CONSTRAINT "settings_userId_fkey";

-- DropForeignKey
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_userId_fkey";

-- DropIndex
DROP INDEX "agent_runs_userId_createdAt_idx";

-- DropIndex
DROP INDEX "automations_userId_name_key";

-- DropIndex
DROP INDEX "conversations_userId_updatedAt_idx";

-- DropIndex
DROP INDEX "importance_rules_userId_kind_pattern_key";

-- DropIndex
DROP INDEX "integration_accounts_userId_label_key";

-- DropIndex
DROP INDEX "integration_accounts_userId_provider_externalId_key";

-- DropIndex
DROP INDEX "memories_userId_key_key";

-- DropIndex
DROP INDEX "memories_userId_status_kind_idx";

-- DropIndex
DROP INDEX "notifications_userId_createdAt_idx";

-- AlterTable
ALTER TABLE "agent_runs" DROP COLUMN "userId";

-- AlterTable
ALTER TABLE "approvals" DROP COLUMN "userId";

-- AlterTable
ALTER TABLE "automations" DROP COLUMN "userId";

-- AlterTable
ALTER TABLE "conversations" DROP COLUMN "userId";

-- AlterTable
ALTER TABLE "importance_rules" DROP COLUMN "userId";

-- AlterTable
ALTER TABLE "integration_accounts" DROP COLUMN "userId";

-- AlterTable
ALTER TABLE "memories" DROP COLUMN "userId";

-- AlterTable
ALTER TABLE "notifications" DROP COLUMN "userId";

-- AlterTable
ALTER TABLE "oauth_states" DROP COLUMN "userId";

-- AlterTable
ALTER TABLE "settings" DROP CONSTRAINT "settings_pkey",
DROP COLUMN "userId",
ADD CONSTRAINT "settings_pkey" PRIMARY KEY ("key");

-- AlterTable
ALTER TABLE "tasks" DROP COLUMN "userId";

-- DropTable
DROP TABLE "users";

-- CreateTable
CREATE TABLE "channel_messages" (
    "channel" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_messages_pkey" PRIMARY KEY ("channel","externalId")
);

-- CreateTable
CREATE TABLE "channel_sessions" (
    "channel" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "channel_sessions_pkey" PRIMARY KEY ("channel","key")
);

-- CreateIndex
CREATE INDEX "channel_messages_receivedAt_idx" ON "channel_messages"("receivedAt");

-- CreateIndex
CREATE INDEX "agent_runs_createdAt_idx" ON "agent_runs"("createdAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "automations_name_key" ON "automations"("name");

-- CreateIndex
CREATE INDEX "conversations_updatedAt_idx" ON "conversations"("updatedAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "importance_rules_kind_pattern_key" ON "importance_rules"("kind", "pattern");

-- CreateIndex
CREATE UNIQUE INDEX "integration_accounts_provider_externalId_key" ON "integration_accounts"("provider", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "integration_accounts_label_key" ON "integration_accounts"("label");

-- CreateIndex
CREATE INDEX "memories_status_kind_idx" ON "memories"("status", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "memories_key_key" ON "memories"("key");

-- CreateIndex
CREATE INDEX "notifications_createdAt_idx" ON "notifications"("createdAt" DESC);

