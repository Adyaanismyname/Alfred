-- The rest of the wake-ups (see 20261129140000_wakeup_notify): every table another process reacts to raises a
-- NOTIFY on commit, so no consumer polls. Consumers arm a timer only for a known due time.
--
-- Row-level, and for updates only when a watched column really changed: a statement-level trigger fires even when
-- an UPDATE matches no rows, so a consumer's own no-op housekeeping UPDATE would wake it again, forever (a circular
-- event dependency). Identical notifications in one transaction are merged by Postgres, so per-row is still cheap.

-- The three triggers from wakeup_notify, rebuilt the same way.
DROP TRIGGER IF EXISTS outbox_events_notify ON "outbox_events";
DROP TRIGGER IF EXISTS agent_runs_notify ON "agent_runs";
DROP TRIGGER IF EXISTS approvals_notify ON "approvals";

-- A task delivery is waiting (agent-worker OutboxDispatcher, Reaper).
CREATE TRIGGER outbox_events_notify AFTER INSERT ON "outbox_events"
  FOR EACH ROW EXECUTE FUNCTION alfred_notify('alfred_outbox');

-- A run changed state or an approval was requested (whatsapp-gateway Settler, agent-worker approval expiry).
CREATE TRIGGER agent_runs_notify AFTER UPDATE OF "status" ON "agent_runs"
  FOR EACH ROW WHEN (OLD."status" IS DISTINCT FROM NEW."status") EXECUTE FUNCTION alfred_notify('alfred_runs');
CREATE TRIGGER approvals_notify AFTER INSERT ON "approvals"
  FOR EACH ROW EXECUTE FUNCTION alfred_notify('alfred_runs');

-- Something for the owner to hear about (whatsapp-gateway NotificationDispatcher). Written by worker, mcp-server, api.
CREATE TRIGGER notifications_notify AFTER INSERT ON "notifications"
  FOR EACH ROW EXECUTE FUNCTION alfred_notify('alfred_notifications');

-- A WhatsApp message to send (whatsapp-gateway outbox; mcp-server tools and the api write it directly), and its
-- outcome (mcp-server whatsapp_send_message waits for it).
CREATE TRIGGER channel_outbound_notify AFTER INSERT ON "channel_outbound"
  FOR EACH ROW EXECUTE FUNCTION alfred_notify('alfred_outbound');
CREATE TRIGGER channel_outbound_status_notify AFTER UPDATE OF "status" ON "channel_outbound"
  FOR EACH ROW WHEN (OLD."status" IS DISTINCT FROM NEW."status") EXECUTE FUNCTION alfred_notify('alfred_outbound');

-- Something with a due time changed (worker Scheduler and AcademicScheduler, mcp-server ScheduledEmailSender).
CREATE TRIGGER automations_insert_notify AFTER INSERT ON "automations"
  FOR EACH ROW EXECUTE FUNCTION alfred_notify('alfred_schedule');
CREATE TRIGGER automations_update_notify AFTER UPDATE ON "automations"
  FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*) EXECUTE FUNCTION alfred_notify('alfred_schedule');
CREATE TRIGGER responsibilities_insert_notify AFTER INSERT ON "responsibilities"
  FOR EACH ROW EXECUTE FUNCTION alfred_notify('alfred_schedule');
CREATE TRIGGER responsibilities_update_notify AFTER UPDATE ON "responsibilities"
  FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*) EXECUTE FUNCTION alfred_notify('alfred_schedule');
CREATE TRIGGER scheduled_emails_insert_notify AFTER INSERT ON "scheduled_emails"
  FOR EACH ROW EXECUTE FUNCTION alfred_notify('alfred_schedule');
CREATE TRIGGER scheduled_emails_update_notify AFTER UPDATE OF "status", "sendAt" ON "scheduled_emails"
  FOR EACH ROW WHEN (OLD."status" IS DISTINCT FROM NEW."status" OR OLD."sendAt" IS DISTINCT FROM NEW."sendAt")
  EXECUTE FUNCTION alfred_notify('alfred_schedule');
CREATE TRIGGER record_changes_notify AFTER INSERT ON "record_changes"
  FOR EACH ROW EXECUTE FUNCTION alfred_notify('alfred_schedule');
CREATE TRIGGER settings_insert_notify AFTER INSERT ON "settings"
  FOR EACH ROW EXECUTE FUNCTION alfred_notify('alfred_schedule');
CREATE TRIGGER settings_update_notify AFTER UPDATE ON "settings"
  FOR EACH ROW WHEN (OLD."value" IS DISTINCT FROM NEW."value") EXECUTE FUNCTION alfred_notify('alfred_schedule');
