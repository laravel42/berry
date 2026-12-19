DROP TABLE IF EXISTS repository_lessons;
DROP TABLE IF EXISTS run_insights;
ALTER TABLE run_model_stats
    DROP COLUMN IF EXISTS succeeded,
    DROP COLUMN IF EXISTS failed,
    DROP COLUMN IF EXISTS cancelled,
    DROP COLUMN IF EXISTS total_duration_ms;
