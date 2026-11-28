-- CreateTable
CREATE TABLE "cli_programs" (
    "name" TEXT NOT NULL,
    "version" TEXT,
    "docsVersion" TEXT,
    "docsSyncedAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "cli_programs_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "cli_commands" (
    "id" UUID NOT NULL,
    "program" TEXT NOT NULL,
    "command" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "usage" TEXT NOT NULL,
    "flags" TEXT NOT NULL,
    "flagDocs" JSONB NOT NULL,
    "examples" TEXT,
    "jsonFields" TEXT[],
    "useCases" TEXT NOT NULL DEFAULT '',
    "operation" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "helpAt" TIMESTAMPTZ(3),
    "verifiedAt" TIMESTAMPTZ(3) NOT NULL,
    "search" tsvector,

    CONSTRAINT "cli_commands_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "cli_commands_search_idx" ON "cli_commands" USING GIN ("search");

-- CreateIndex
CREATE UNIQUE INDEX "cli_commands_program_command_key" ON "cli_commands"("program", "command");

-- AddForeignKey
ALTER TABLE "cli_commands" ADD CONSTRAINT "cli_commands_program_fkey" FOREIGN KEY ("program") REFERENCES "cli_programs"("name") ON DELETE CASCADE ON UPDATE CASCADE;

