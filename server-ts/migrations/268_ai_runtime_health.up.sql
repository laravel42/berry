-- How each AI runtime of a workspace is doing, so a broken one stops costing
-- tasks.
--
-- On 2026-12-18 one Mistral Vibe config error failed 21 runs in a row: every
-- task that reached the runtime hit the same wall, each run was retried, and
-- nothing paused the runtime. This is a circuit breaker per (workspace,
-- runtime): the ledger counts the runtime's own failures in the same
-- transaction that records each run's end, three in a row trip it, and the
-- dispatcher leaves the runtime's queued runs alone until `retry_after`.
-- After that one run goes through; its success closes the breaker, and its
-- failure trips it again for twice as long (capped).
--
-- The doctor probe (a real CLI run against one Berry tool) writes here too:
-- `doctor_status` and the CLI `version` it ran. A failed probe trips the
-- breaker; a passing one closes it.
CREATE TABLE IF NOT EXISTS ai_runtime_health (
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    runtime_key text NOT NULL,
    state text NOT NULL DEFAULT 'healthy',
    consecutive_failures integer NOT NULL DEFAULT 0,
    last_failure_code text,
    last_failure_message text,
    last_failure_at timestamptz,
    tripped_at timestamptz,
    retry_after timestamptz,
    cooldown_seconds integer NOT NULL DEFAULT 0,
    version text,
    doctor_status text,
    doctor_message text,
    doctor_checked_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, runtime_key),
    CONSTRAINT ai_runtime_health_state_ck CHECK (state IN ('healthy', 'tripped')),
    CONSTRAINT ai_runtime_health_doctor_ck CHECK (doctor_status IS NULL OR doctor_status IN ('passed', 'failed')),
    CONSTRAINT ai_runtime_health_failures_ck CHECK (consecutive_failures >= 0),
    CONSTRAINT ai_runtime_health_cooldown_ck CHECK (cooldown_seconds >= 0)
);

-- The dispatcher's claim asks this for every candidate run.
CREATE INDEX IF NOT EXISTS ai_runtime_health_tripped_idx
    ON ai_runtime_health (workspace_id, runtime_key)
    WHERE state = 'tripped';
