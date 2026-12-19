-- What Berry runs in a run's checkout before the agent starts, when the
-- project names one. It overrides the frozen install Berry detects from the
-- repository's lockfiles (npm ci, uv sync --frozen, cargo fetch, …).
--
-- NULL means "detect it": the lockfile decides. Empty string means "install
-- nothing", for a repository whose dependencies are not installable here.
ALTER TABLE projects
    ADD COLUMN IF NOT EXISTS install_command text
    CHECK (install_command IS NULL OR char_length(install_command) <= 2000);

COMMENT ON COLUMN projects.install_command IS
    'Shell command run in the run''s checkout before the agent starts, overriding the lockfile-detected frozen install. NULL detects from the lockfiles; empty installs nothing.';
