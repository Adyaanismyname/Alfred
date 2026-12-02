-- The tool selector's choice for a run, kept so that a resumed run is offered the same tools.
ALTER TABLE "agent_runs" ADD COLUMN "toolSelection" JSONB;
