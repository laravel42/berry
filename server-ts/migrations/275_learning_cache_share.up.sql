-- Berry migration 275: how much of each run's prompt the provider served from
-- its cache. A runtime that caches resends only what is new on each step; one
-- that does not reprocesses the whole conversation every step, and its steps
-- slow down as the run goes on. Summed from task_usage per run and per model.
ALTER TABLE run_insights
    ADD COLUMN IF NOT EXISTS input_tokens bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS cache_read_tokens bigint NOT NULL DEFAULT 0;

ALTER TABLE run_model_stats
    ADD COLUMN IF NOT EXISTS input_tokens bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS cache_read_tokens bigint NOT NULL DEFAULT 0;
