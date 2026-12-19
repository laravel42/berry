-- Reverses 266_review_findings. Documentation only; the runner never applies it.
ALTER TABLE issue_auto_reviews DROP CONSTRAINT IF EXISTS issue_auto_reviews_findings_ck;
ALTER TABLE issue_auto_reviews DROP COLUMN IF EXISTS findings;
