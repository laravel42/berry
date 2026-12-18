-- Berry migration 266: a review keeps its findings, not only its reason.
--
-- The reason was all the next run was told when a task was sent back; the
-- reviewer's findings (path, severity, what is wrong and how to fix it) were
-- written into the comment and then lost. The next run's prompt now lists
-- them as a checklist the author answers one by one. Each element is
-- {"severity": "high"|"medium"|"low", "path": text|null, "message": text}.
ALTER TABLE issue_auto_reviews ADD COLUMN IF NOT EXISTS findings jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE issue_auto_reviews DROP CONSTRAINT IF EXISTS issue_auto_reviews_findings_ck;
ALTER TABLE issue_auto_reviews
    ADD CONSTRAINT issue_auto_reviews_findings_ck CHECK (
        jsonb_typeof(findings) = 'array' AND pg_column_size(findings) <= 65536
    ) NOT VALID;
