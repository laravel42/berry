DROP TRIGGER IF EXISTS berry_run_followups_pending ON run_followups;
DROP FUNCTION IF EXISTS berry_notify_run_followup();
DROP TRIGGER IF EXISTS berry_run_events_appended ON run_events;
DROP FUNCTION IF EXISTS berry_run_event_appended();
ALTER TABLE runs DROP COLUMN IF EXISTS last_event_at;
