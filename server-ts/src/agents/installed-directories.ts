// Dependency and build-output folders that are never part of a source
// fingerprint: they are installed, not edited, so a change inside one must not
// invalidate a passing check.
export const INSTALLED_DIRECTORIES: readonly string[] = [
  'node_modules',
  'bower_components',
  '.pnpm-store',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  '.tox',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
];
