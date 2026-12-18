-- When a run last showed it was alive, and wake-ups for whoever follows runs.
--
-- The dispatcher's sweep asked `max(occurred_at)` of every claimed run's
-- events on every beat, which reads the whole event log of a long run.
-- `last_event_at` is that answer kept on the row: the trigger below moves it
-- on every event, and the executor moves it on a runtime's progress
-- heartbeat, which is deliberately not an event (a quiet build or test run
-- must not fill the log with "still here"). Null means no event yet; the
-- sweep falls back to `started_at` as before.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS last_event_at timestamptz;

-- Only runs that can still be swept need it; finished runs are never read.
UPDATE runs
   SET last_event_at = (SELECT max(occurred_at) FROM run_events WHERE run_events.run_id = runs.id)
 WHERE status IN ('queued', 'running');

-- Each new event moves the run's liveness and tells run streams to read now
-- rather than at their next poll. NOTIFY is delivered at commit, so a reader
-- never wakes for a row it cannot see yet, and the identical notifications of
-- one transaction fold into one. The payload is the run id, so a stream wakes
-- only for its own run.
CREATE OR REPLACE FUNCTION berry_run_event_appended() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
   UPDATE runs
      SET last_event_at = GREATEST(COALESCE(last_event_at, NEW.occurred_at), NEW.occurred_at)
    WHERE id = NEW.run_id;
   PERFORM pg_notify('berry_run_event', NEW.run_id::text);
   RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS berry_run_events_appended ON run_events;
CREATE TRIGGER berry_run_events_appended
   AFTER INSERT ON run_events
   FOR EACH ROW
   EXECUTE FUNCTION berry_run_event_appended();

-- Wakes the follow-up worker the moment a review or a handoff is scheduled,
-- instead of on its next two-second poll. The poll stays as the net.
CREATE OR REPLACE FUNCTION berry_notify_run_followup() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
   PERFORM pg_notify('berry_run_followup', '');
   RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS berry_run_followups_pending ON run_followups;
CREATE TRIGGER berry_run_followups_pending
   AFTER INSERT OR UPDATE OF status, available_at ON run_followups
   FOR EACH ROW WHEN (NEW.status = 'pending')
   EXECUTE FUNCTION berry_notify_run_followup();
