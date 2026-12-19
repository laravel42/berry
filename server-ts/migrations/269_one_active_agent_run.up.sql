-- Berry migration 269: one active agent run per task, not one active run.
--
-- A completion attached to a task (an AutoGate review, a planner call) does
-- not claim it (runs/queue.ts): the agent run, or another completion, can
-- still start beside it. The index from migration 002 counted every kind, so
-- enqueueing beside a running review failed with a raw unique violation.

DROP INDEX IF EXISTS runs_one_active_per_issue_key;
CREATE UNIQUE INDEX runs_one_active_per_issue_key
    ON runs (issue_id)
    WHERE status IN ('queued', 'running') AND kind = 'agent';
