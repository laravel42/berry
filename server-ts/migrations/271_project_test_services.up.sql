-- The backing services a project's tests need, one empty instance per run:
-- [{"service": "postgres", "env": ["DATABASE_URL"]}] ("env" names the env
-- variables beyond the service's defaults, e.g. TEST_DATABASE_URL).
--
-- Where they run: 'local' on the machine the run executes on (only when a
-- workstation is connected), 'cloud' as a hosted instance per run, 'auto'
-- to pick. Berry sets the env variables in every command of the run and
-- removes the instance when the run ends.
ALTER TABLE projects
    ADD COLUMN IF NOT EXISTS test_services jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(test_services) = 'array' AND jsonb_array_length(test_services) <= 10);

ALTER TABLE projects
    ADD COLUMN IF NOT EXISTS test_services_location text NOT NULL DEFAULT 'auto'
    CHECK (test_services_location IN ('local', 'cloud', 'auto'));

COMMENT ON COLUMN projects.test_services IS
    'Backing services the project''s tests need, as [{"service": "postgres", "env": ["DATABASE_URL"]}]. Berry starts an empty instance per run and sets the env variables in every command.';
COMMENT ON COLUMN projects.test_services_location IS
    'Where a run''s test services run: local (the run''s own machine, needs a connected workstation), cloud (a hosted instance per run), or auto.';
