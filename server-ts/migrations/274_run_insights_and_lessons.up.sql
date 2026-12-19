-- Berry migration 274: what each run taught, and what a repository's runs keep
-- teaching.
--
-- run_model_stats (272) only summed: it could not tell a model that finishes
-- from one that fails. It now counts outcomes and wall time too.
--
-- run_insights: one row per finished agent run, written after the run's
-- terminal commit (runs/learning.ts): its shape (steps, commands, silent gaps,
-- hidden reasoning) and the waste patterns found in its own commands, with the
-- evidence.
--
-- repository_lessons: a pattern seen again on the same repository becomes a
-- lesson; once two runs hit it, the next run's prompt carries it, so a run
-- starts with what the last ones had to find out.

ALTER TABLE run_model_stats
    ADD COLUMN IF NOT EXISTS succeeded integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS failed integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS cancelled integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_duration_ms bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS run_insights (
    run_id uuid PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    repository text,
    model text NOT NULL DEFAULT '',
    runtime_key text NOT NULL DEFAULT '',
    status text NOT NULL,
    duration_ms bigint NOT NULL DEFAULT 0,
    steps integer NOT NULL DEFAULT 0,
    commands integer NOT NULL DEFAULT 0,
    command_ms bigint NOT NULL DEFAULT 0,
    max_gap_seconds integer NOT NULL DEFAULT 0,
    thinking_chars bigint NOT NULL DEFAULT 0,
    findings jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(findings) = 'array'),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS run_insights_workspace_idx ON run_insights (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS repository_lessons (
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    repository text NOT NULL,
    kind text NOT NULL CHECK (char_length(kind) BETWEEN 1 AND 60),
    lesson text NOT NULL CHECK (char_length(lesson) BETWEEN 1 AND 600),
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
    hits integer NOT NULL DEFAULT 1,
    -- A person can switch one off; it is then kept but never sent to a run.
    dismissed_at timestamptz,
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, repository, kind)
);
