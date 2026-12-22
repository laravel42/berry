/**
 * Folders a package manager, interpreter or build tool fills, at any depth.
 * None of them is ever source, whatever the repository's .gitignore says.
 */
export const INSTALLED_DIRECTORIES: readonly string[] = [
   // No 'vendor': Go repositories commit their vendored dependencies, and an
   // added file under vendor/ is work, not an install.
   'node_modules', 'bower_components', '.pnpm-store',
   '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.venv', '.tox',
   '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache',
];

/** Whether a repository path lies inside one of `INSTALLED_DIRECTORIES`. */
export function isInstalledPath(path: string): boolean {
   return path.split('/').slice(0, -1).some((segment) => INSTALLED_DIRECTORIES.includes(segment));
}
