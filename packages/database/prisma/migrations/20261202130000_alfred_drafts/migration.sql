-- Drafts Alfred wrote itself: the only ones it may replace or delete.
-- CreateTable
CREATE TABLE "alfred_drafts" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "draftId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "alfred_drafts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "alfred_drafts_accountId_draftId_key" ON "alfred_drafts"("accountId", "draftId");

-- AddForeignKey
ALTER TABLE "alfred_drafts" ADD CONSTRAINT "alfred_drafts_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "integration_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
