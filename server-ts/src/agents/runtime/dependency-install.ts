/**
 * The frozen install each lockfile implies, detected before an agent starts.
 *
 * Every ecosystem's "install exactly what is committed, never resolve
 * something new": `npm ci`, `--frozen-lockfile`, `uv sync --frozen`, and
 * friends. A project can override the detected command with its
 * `install_command` setting (carried on the envelope as `repo.installCommand`).
 */

/** One recognized lockfile, the command that installs from it frozen, and its ecosystem. */
export interface InstallCommand {
   /** The command run in the checkout root. */
   command: string;
   /** The lockfile it installs from. */
   lockfile: string;
   ecosystem: string;
}

/**
 * Tried in order; the first a checkout commits wins. The order prefers the
 * lockfiles that pin hashes over the ones that do not (uv over a bare
 * requirements.txt) and the Node managers in the order the rest of the
 * runtime trusts them (pnpm, yarn, bun, npm).
 */
export const INSTALL_LOCKFILES: ReadonlyArray<readonly [string, string, string]> = [
   ['uv.lock', 'uv sync --frozen', 'python'],
   ['poetry.lock', 'poetry install --no-root', 'python'],
   ['requirements.txt', 'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt', 'python'],
   ['Gemfile.lock', 'bundle config set --local path vendor/bundle && bundle install --frozen', 'ruby'],
   ['composer.lock', 'composer install --no-interaction --no-progress', 'php'],
   ['Cargo.lock', 'cargo fetch', 'rust'],
   ['go.mod', 'go mod download', 'go'],
   ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile', 'node'],
   ['yarn.lock', 'yarn install --frozen-lockfile', 'node'],
   ['bun.lock', 'bun install --frozen-lockfile', 'node'],
   ['bun.lockb', 'bun install --frozen-lockfile', 'node'],
   ['package-lock.json', 'npm ci', 'node'],
];

/** The install lockfiles as plain names, for hashing a checkout's lock state. */
export const INSTALL_LOCKFILE_NAMES: readonly string[] = INSTALL_LOCKFILES.map(([file]) => file);

/**
 * The frozen installs a checkout's lockfiles imply, in trust order — one per
 * recognized lockfile, so a stray requirements.txt does not crowd out the
 * Node lockfile and a monorepo with two ecosystems gets both. Empty when it
 * commits none.
 */
export function detectInstallCommands(present: readonly string[]): InstallCommand[] {
   return INSTALL_LOCKFILES.filter(([lockfile]) => present.includes(lockfile)).map(([lockfile, command, ecosystem]) => ({ command, lockfile, ecosystem }));
}

/** The first of `detectInstallCommands`, for callers that name one. */
export function detectInstallCommand(present: readonly string[]): InstallCommand | null {
   return detectInstallCommands(present)[0] ?? null;
}

/**
 * How long a dependency install may run before the runtime kills it. The
 * default command timeout is ten minutes; a cold `cargo fetch` or a large
 * `uv sync` passes it, so the install gets its own, longer one.
 */
export const INSTALL_TIMEOUT_MS = 20 * 60_000;

/** What one install attempt left behind, reported to the agent and the run log. */
export interface InstallOutcome {
   command: string;
   lockfile: string | null;
   ecosystem: string;
   ok: boolean;
   exitCode: number;
   /** The end of the install's output: where a failure says why. */
   tail: string;
}

/** The last `limit` characters of the install's output, for the run log and the agent's first message. */
export function installTail(stdout: string, stderr: string, limit = 1_500): string {
   const text = `${stdout}${stdout && stderr ? '\n' : ''}${stderr}`.trim();
   if (text.length <= limit) return text;
   return `…${text.slice(text.length - limit)}`;
}
