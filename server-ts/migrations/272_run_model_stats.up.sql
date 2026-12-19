-- What finished runs learned, one aggregate row per workspace, model and
-- runtime: run count, tokens, the worst silent gap seen, command time and
-- hidden-reasoning characters. The dispatcher's live sweep catches stalls as
-- they happen; this table is what the next run on the same model starts knowing.
CREATE TABLE IF NOT EXISTS run_model_stats (
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    model text NOT NULL DEFAULT '',
    runtime_key text NOT NULL DEFAULT '',
    runs integer NOT NULL DEFAULT 0,
    total_tokens bigint NOT NULL DEFAULT 0,
    max_gap_seconds integer NOT NULL DEFAULT 0,
    total_command_ms bigint NOT NULL DEFAULT 0,
    thinking_chars bigint NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT run_model_stats_pkey PRIMARY KEY (workspace_id, model, runtime_key)
);
