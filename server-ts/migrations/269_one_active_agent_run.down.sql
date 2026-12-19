DROP INDEX IF EXISTS runs_one_active_per_issue_key;
CREATE UNIQUE INDEX runs_one_active_per_issue_key
    ON runs (issue_id)
    WHERE status IN ('queued', 'running');
