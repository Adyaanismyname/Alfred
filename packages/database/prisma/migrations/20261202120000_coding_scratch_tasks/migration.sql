-- Coding tasks without a repository (scratch work), and "send me the finished files".
-- AlterTable
ALTER TABLE "coding_tasks" ADD COLUMN     "sendFiles" BOOLEAN NOT NULL DEFAULT false,
ALTER COLUMN "repo" DROP NOT NULL;
