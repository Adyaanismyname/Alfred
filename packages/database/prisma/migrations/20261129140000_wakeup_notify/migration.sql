-- Wake-ups instead of waiting for the next poll. NOTIFY is delivered on commit and identical payloads in one
-- transaction are merged, so this is cheap. Listeners still poll as a fallback; a missed wake-up only costs latency.

CREATE OR REPLACE FUNCTION alfred_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify(TG_ARGV[0], '');
  RETURN NULL;
END;
$$;

-- A new task delivery is waiting (agent-worker OutboxDispatcher).
CREATE TRIGGER outbox_events_notify AFTER INSERT ON "outbox_events"
  FOR EACH STATEMENT EXECUTE FUNCTION alfred_notify('alfred_outbox');

-- A run changed state or an approval was requested (whatsapp-gateway Settler).
CREATE TRIGGER agent_runs_notify AFTER UPDATE OF "status" ON "agent_runs"
  FOR EACH STATEMENT EXECUTE FUNCTION alfred_notify('alfred_runs');

CREATE TRIGGER approvals_notify AFTER INSERT ON "approvals"
  FOR EACH STATEMENT EXECUTE FUNCTION alfred_notify('alfred_runs');
