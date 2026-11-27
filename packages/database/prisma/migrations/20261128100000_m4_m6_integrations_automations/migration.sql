-- CreateEnum
CREATE TYPE "IntegrationProvider" AS ENUM ('GOOGLE', 'MOODLE', 'QALAM');

-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('CONNECTED', 'NEEDS_REAUTH', 'DISCONNECTED', 'ERROR');

-- CreateEnum
CREATE TYPE "EmailCategory" AS ENUM ('IMPORTANT', 'ACTION_REQUIRED', 'ACADEMIC', 'ROUTINE', 'PROMOTIONAL');

-- CreateEnum
CREATE TYPE "RuleKind" AS ENUM ('SENDER', 'DOMAIN', 'SUBJECT_CONTAINS');

-- CreateEnum
CREATE TYPE "AcademicKind" AS ENUM ('ASSIGNMENT', 'ANNOUNCEMENT', 'QUIZ', 'GRADE', 'MATERIAL');

-- CreateEnum
CREATE TYPE "NotificationStatus" AS ENUM ('PENDING', 'DELIVERED', 'SUPPRESSED', 'FAILED');

-- CreateEnum
CREATE TYPE "ScheduleKind" AS ENUM ('CRON', 'INTERVAL');

-- CreateEnum
CREATE TYPE "AutomationStatus" AS ENUM ('ACTIVE', 'PENDING_CONFIRMATION');

-- CreateEnum
CREATE TYPE "AutomationOrigin" AS ENUM ('DEFAULT', 'USER', 'ASSISTANT');

-- AlterTable
ALTER TABLE "approvals" ADD COLUMN     "preview" JSONB;

-- CreateTable
CREATE TABLE "integration_accounts" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "label" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "status" "AccountStatus" NOT NULL DEFAULT 'CONNECTED',
    "scopes" TEXT[],
    "config" JSONB,
    "authError" TEXT,
    "authErrorAt" TIMESTAMPTZ(3),
    "connectedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSyncAt" TIMESTAMPTZ(3),
    "lastSuccessAt" TIMESTAMPTZ(3),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "integration_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "encrypted_credentials" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "iv" BYTEA NOT NULL,
    "tag" BYTEA NOT NULL,
    "keyVersion" INTEGER NOT NULL,
    "expiresAt" TIMESTAMPTZ(3),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "encrypted_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "oauth_states" (
    "state" TEXT NOT NULL,
    "userId" UUID NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "sealedVerifier" TEXT NOT NULL,
    "features" TEXT[],
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "usedAt" TIMESTAMPTZ(3),

    CONSTRAINT "oauth_states_pkey" PRIMARY KEY ("state")
);

-- CreateTable
CREATE TABLE "sync_states" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "cursor" TEXT,
    "lastRunAt" TIMESTAMPTZ(3),
    "lastSuccessAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "sync_states_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_records" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "gmailId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "fromAddr" TEXT NOT NULL,
    "fromName" TEXT,
    "subject" TEXT NOT NULL,
    "snippet" TEXT NOT NULL,
    "internalDate" TIMESTAMPTZ(3) NOT NULL,
    "labelIds" TEXT[],
    "unread" BOOLEAN NOT NULL,
    "hasAttachments" BOOLEAN NOT NULL DEFAULT false,
    "category" "EmailCategory" NOT NULL,
    "importanceScore" INTEGER NOT NULL,
    "matchedRule" TEXT,
    "firstSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "email_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "importance_rules" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "kind" "RuleKind" NOT NULL,
    "pattern" TEXT NOT NULL,
    "category" "EmailCategory" NOT NULL,
    "boost" INTEGER NOT NULL DEFAULT 50,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "importance_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "calendar_event_refs" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "eventId" TEXT NOT NULL,
    "alfredKey" TEXT NOT NULL,
    "sourceRef" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "calendar_event_refs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "academic_courses" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "externalId" TEXT NOT NULL,
    "code" TEXT,
    "name" TEXT NOT NULL,
    "term" TEXT,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "academic_courses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "academic_records" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "courseId" UUID NOT NULL,
    "kind" "AcademicKind" NOT NULL,
    "externalId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT,
    "dueAt" TIMESTAMPTZ(3),
    "openAt" TIMESTAMPTZ(3),
    "postedAt" TIMESTAMPTZ(3),
    "score" DOUBLE PRECISION,
    "maxScore" DOUBLE PRECISION,
    "url" TEXT,
    "sourceRef" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "firstSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL,
    "lastChangedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "academic_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "record_changes" (
    "id" SERIAL NOT NULL,
    "recordId" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "change" TEXT NOT NULL,
    "diff" JSONB,

    CONSTRAINT "record_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "data" JSONB,
    "status" "NotificationStatus" NOT NULL DEFAULT 'PENDING',
    "channel" TEXT,
    "availableAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "deliveredAt" TIMESTAMPTZ(3),
    "readAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "settings" (
    "userId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,

    CONSTRAINT "settings_pkey" PRIMARY KEY ("userId","key")
);

-- CreateTable
CREATE TABLE "automations" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "status" "AutomationStatus" NOT NULL DEFAULT 'ACTIVE',
    "origin" "AutomationOrigin" NOT NULL DEFAULT 'USER',
    "scheduleKind" "ScheduleKind" NOT NULL,
    "cron" TEXT,
    "intervalMinutes" INTEGER,
    "timezone" TEXT NOT NULL,
    "config" JSONB NOT NULL DEFAULT '{}',
    "catchUpMinutes" INTEGER NOT NULL DEFAULT 60,
    "nextRunAt" TIMESTAMPTZ(3),
    "lastRunAt" TIMESTAMPTZ(3),
    "lastTaskId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "automations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "integration_accounts_userId_provider_externalId_key" ON "integration_accounts"("userId", "provider", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "integration_accounts_userId_label_key" ON "integration_accounts"("userId", "label");

-- CreateIndex
CREATE UNIQUE INDEX "encrypted_credentials_accountId_kind_key" ON "encrypted_credentials"("accountId", "kind");

-- CreateIndex
CREATE INDEX "oauth_states_expiresAt_idx" ON "oauth_states"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "sync_states_accountId_kind_key" ON "sync_states"("accountId", "kind");

-- CreateIndex
CREATE INDEX "email_records_accountId_internalDate_idx" ON "email_records"("accountId", "internalDate" DESC);

-- CreateIndex
CREATE INDEX "email_records_accountId_category_unread_idx" ON "email_records"("accountId", "category", "unread");

-- CreateIndex
CREATE UNIQUE INDEX "email_records_accountId_gmailId_key" ON "email_records"("accountId", "gmailId");

-- CreateIndex
CREATE UNIQUE INDEX "importance_rules_userId_kind_pattern_key" ON "importance_rules"("userId", "kind", "pattern");

-- CreateIndex
CREATE UNIQUE INDEX "calendar_event_refs_accountId_alfredKey_key" ON "calendar_event_refs"("accountId", "alfredKey");

-- CreateIndex
CREATE UNIQUE INDEX "academic_courses_accountId_externalId_key" ON "academic_courses"("accountId", "externalId");

-- CreateIndex
CREATE INDEX "academic_records_kind_dueAt_idx" ON "academic_records"("kind", "dueAt");

-- CreateIndex
CREATE INDEX "academic_records_courseId_kind_idx" ON "academic_records"("courseId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "academic_records_accountId_kind_externalId_key" ON "academic_records"("accountId", "kind", "externalId");

-- CreateIndex
CREATE INDEX "record_changes_recordId_id_idx" ON "record_changes"("recordId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_dedupeKey_key" ON "notifications"("dedupeKey");

-- CreateIndex
CREATE INDEX "notifications_status_availableAt_idx" ON "notifications"("status", "availableAt");

-- CreateIndex
CREATE INDEX "notifications_userId_createdAt_idx" ON "notifications"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "automations_enabled_nextRunAt_idx" ON "automations"("enabled", "nextRunAt");

-- CreateIndex
CREATE UNIQUE INDEX "automations_userId_name_key" ON "automations"("userId", "name");

-- AddForeignKey
ALTER TABLE "integration_accounts" ADD CONSTRAINT "integration_accounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "encrypted_credentials" ADD CONSTRAINT "encrypted_credentials_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "integration_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_states" ADD CONSTRAINT "sync_states_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "integration_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_records" ADD CONSTRAINT "email_records_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "integration_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "importance_rules" ADD CONSTRAINT "importance_rules_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "calendar_event_refs" ADD CONSTRAINT "calendar_event_refs_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "integration_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "academic_courses" ADD CONSTRAINT "academic_courses_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "integration_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "academic_records" ADD CONSTRAINT "academic_records_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "integration_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "academic_records" ADD CONSTRAINT "academic_records_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "academic_courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "record_changes" ADD CONSTRAINT "record_changes_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "academic_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settings" ADD CONSTRAINT "settings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "automations" ADD CONSTRAINT "automations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

