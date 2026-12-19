-- What the auto-improve observer decided and did, one row per action:
-- stall auto-restarts, model deprioritization, injected hints. The audit
-- trail that turns run telemetry into visible, reviewable behavior.
CREATE TABLE IF NOT EXISTS learning_actions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    run_id uuid REFERENCES runs(id) ON DELETE SET NULL,
    kind text NOT NULL,
    detail jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS learning_actions_workspace_idx ON learning_actions (workspace_id, created_at DESC);
