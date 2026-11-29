-- CreateTable
CREATE TABLE "coding_tasks" (
    "id" UUID NOT NULL,
    "repo" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "base" TEXT,
    "baseSha" TEXT,
    "branch" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "sessionId" TEXT,
    "instructions" JSONB NOT NULL DEFAULT '[]',
    "pending" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "currentTaskId" UUID,
    "turns" INTEGER NOT NULL DEFAULT 0,
    "result" JSONB,
    "diffStat" JSONB,
    "diff" TEXT,
    "headSha" TEXT,
    "prNumber" INTEGER,
    "prUrl" TEXT,
    "costUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "idempotencyKey" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "finishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "coding_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "coding_tasks_idempotencyKey_key" ON "coding_tasks"("idempotencyKey");

-- CreateIndex
CREATE INDEX "coding_tasks_status_updatedAt_idx" ON "coding_tasks"("status", "updatedAt");

