import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { shellQuote } from '../../checkout.ts';

/**
 * A project's own checks, read from the default branch's package.json when
 * the project names none.
 *
 * Projects had no way to name their verify commands, so no run was ever
 * verified. The scripts a repository already keeps are the next best word on
 * what "it works" means there. They are read from the snapshot, before the
 * agent runs: a script the run edits is checked as the default branch wrote
 * it, so a run cannot weaken its own evidence.
 */
export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

export interface PackageChecks {
   manager: PackageManager;
   /**
    * `workspaces` is set on a check the root does not define and its
    * workspace packages do: it runs in each package that has it.
    */
   checks: Array<{ name: string; body: string; workspaces?: true }>;
}

/** Tried in order; the first a project defines is its type check. */
const TYPECHECK_SCRIPTS = ['typecheck', 'type-check', 'check-types', 'check'];

/** The lockfiles that name a manager, in the order they are trusted. */
export const LOCKFILES: ReadonlyArray<readonly [string, PackageManager]> = [
   ['pnpm-lock.yaml', 'pnpm'],
   ['yarn.lock', 'yarn'],
   ['bun.lock', 'bun'],
   ['bun.lockb', 'bun'],
   ['package-lock.json', 'npm'],
];

function scriptsOf(text: string): Record<string, string> | null {
   try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || !('scripts' in parsed)) return null;
      const scripts = parsed.scripts;
      if (!scripts || typeof scripts !== 'object') return null;
      return Object.fromEntries(
         Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== '')
      );
   } catch {
      return null;
   }
}

/** The managers whose "run this script in every workspace that has it" is one plain command. */
const WORKSPACE_RUNNERS: Partial<Record<PackageManager, (name: string) => string>> = {
   npm: (name) => `npm run ${name} --workspaces --if-present`,
   pnpm: (name) => `pnpm -r --if-present run ${name}`,
};

/** The script that is each kind of check in one package: type check, lint, tests. */
function checkScripts(scripts: Record<string, string>): Array<{ name: string; body: string }> {
   const checks: Array<{ name: string; body: string }> = [];
   const typecheck = TYPECHECK_SCRIPTS.find((name) => scripts[name] !== undefined);
   if (typecheck) checks.push({ name: typecheck, body: scripts[typecheck]! });
   if (scripts.lint !== undefined) checks.push({ name: 'lint', body: scripts.lint });
   // npm init's placeholder fails on purpose; it is not a suite.
   if (scripts.test !== undefined && !/no test specified/i.test(scripts.test)) checks.push({ name: 'test', body: scripts.test });
   return checks;
}

/**
 * The type check, lint and test scripts of a package.json, or null when it has
 * none. `members` are the package.json texts of its workspace packages: a
 * kind of check the root lacks and a member has runs across the workspaces,
 * where the manager can say that in one command (npm and pnpm).
 */
export function packageChecks(packageJson: string, lockfiles: readonly string[], members: readonly string[] = []): PackageChecks | null {
   const scripts = scriptsOf(packageJson);
   if (!scripts) return null;
   const manager = LOCKFILES.find(([file]) => lockfiles.includes(file))?.[1] ?? 'npm';
   const checks: PackageChecks['checks'] = checkScripts(scripts);
   if (members.length > 0 && WORKSPACE_RUNNERS[manager]) {
      const kind = (name: string) => (TYPECHECK_SCRIPTS.includes(name) ? 'typecheck' : name);
      const have = new Set(checks.map((check) => kind(check.name)));
      for (const member of members) {
         const own = scriptsOf(member);
         if (!own) continue;
         for (const check of checkScripts(own)) {
            if (have.has(kind(check.name))) continue;
            have.add(kind(check.name));
            checks.push({ ...check, workspaces: true });
         }
      }
      const order = ['typecheck', 'lint', 'test'];
      checks.sort((a, b) => order.indexOf(kind(a.name)) - order.indexOf(kind(b.name)));
   }
   if (checks.length === 0) return null;
   return { manager, checks };
}

/** Workspace packages read at most: a monorepo's checks do not need every one. */
const MAX_MEMBERS = 50;

/** A file's text, only when it is a regular file: a link in the agent's tree is never followed. */
async function readRegular(path: string): Promise<string | null> {
   try {
      const info = await lstat(path);
      if (!info.isFile() || info.size > 1024 * 1024) return null;
      return await readFile(path, 'utf8');
   } catch {
      return null;
   }
}

/** The workspace patterns a package.json or pnpm-workspace.yaml declares. */
export function workspacePatterns(packageJson: string, pnpmWorkspace: string | null): string[] {
   const patterns: string[] = [];
   try {
      const parsed: unknown = JSON.parse(packageJson);
      const declared = parsed && typeof parsed === 'object' && 'workspaces' in parsed ? parsed.workspaces : undefined;
      const list = Array.isArray(declared)
         ? declared
         : declared && typeof declared === 'object' && 'packages' in declared && Array.isArray(declared.packages)
           ? declared.packages
           : [];
      patterns.push(...list.filter((entry): entry is string => typeof entry === 'string'));
   } catch {
      // Not JSON: no workspaces from it.
   }
   if (pnpmWorkspace) {
      // Only the plain shape: a `packages:` key followed by `- pattern` lines.
      let inPackages = false;
      for (const line of pnpmWorkspace.split('\n')) {
         if (/^packages\s*:/.test(line)) {
            inPackages = true;
            continue;
         }
         if (!inPackages) continue;
         const item = /^\s+-\s*['"]?([^'"#]+?)['"]?\s*(#.*)?$/.exec(line);
         if (item) patterns.push(item[1]!.trim());
         else if (/^\S/.test(line)) inPackages = false;
      }
   }
   return [...new Set(patterns)];
}

/**
 * The directories a pattern names: `packages/*` or a plain `apps/web`. Any
 * other glob (`**`, `{a,b}`, a negation) is left out rather than guessed at.
 */
async function expandPattern(directory: string, pattern: string): Promise<string[]> {
   const clean = pattern.replace(/^\.\//, '').replace(/\/+$/, '');
   if (clean === '' || clean.startsWith('!') || clean.split('/').some((part) => part === '..')) return [];
   if (clean.endsWith('/*') && !/[*?[\]{}!]/.test(clean.slice(0, -2))) {
      const parent = clean.slice(0, -2);
      const entries = await readdir(join(directory, parent), { withFileTypes: true }).catch(() => []);
      return entries
         .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
         .map((entry) => `${parent}/${entry.name}`)
         .sort();
   }
   return /[*?[\]{}!]/.test(clean) ? [] : [clean];
}

/**
 * A checkout's package checks, read from its files: the root package.json,
 * the lockfiles, and the package.json of each workspace package it declares.
 */
export async function readPackageChecks(directory: string): Promise<PackageChecks | null> {
   const manifest = await readRegular(join(directory, 'package.json'));
   if (manifest === null) return null;
   const present = await Promise.all(LOCKFILES.map(async ([file]) => ((await readRegular(join(directory, file))) !== null ? file : null)));
   const lockfiles = present.filter((file): file is string => file !== null);
   const patterns = workspacePatterns(manifest, await readRegular(join(directory, 'pnpm-workspace.yaml')));
   const folders = [...new Set((await Promise.all(patterns.map((pattern) => expandPattern(directory, pattern)))).flat())].slice(0, MAX_MEMBERS);
   const members = (await Promise.all(folders.map((folder) => readRegular(join(directory, folder, 'package.json'))))).filter(
      (text): text is string => text !== null
   );
   return packageChecks(manifest, lockfiles, members);
}

/**
 * The commands to run at delivery. A script still as the default branch wrote
 * it runs by name; one the run changed or removed runs as it was written.
 */
export function checkCommands(found: PackageChecks, currentPackageJson: string | null): string[] {
   const current = currentPackageJson === null ? null : scriptsOf(currentPackageJson);
   return found.checks.map(({ name, body, workspaces }) => {
      const across = workspaces ? WORKSPACE_RUNNERS[found.manager] : undefined;
      if (across) return across(name);
      return current?.[name] === body
         ? `${found.manager} run ${name}`
         : `PATH="$PWD/node_modules/.bin:$PATH" sh -c ${shellQuote(body)}`;
   });
}

/**
 * The checks a run is held to, as commands: the project's own when it names
 * any, else the package checks found at the start of the run. Package checks
 * need installed dependencies; without node_modules every one would fail on a
 * missing binary, which says nothing about the work, so there are none.
 */
export async function runChecks(directory: string, configured: readonly string[], found: PackageChecks | null): Promise<string[]> {
   if (configured.length > 0) return [...configured];
   if (!found) return [];
   const installed = await lstat(join(directory, 'node_modules')).then((info) => info.isDirectory(), () => false);
   return installed ? checkCommands(found, await readRegular(join(directory, 'package.json'))) : [];
}

/** The checks named for the agent at the start, before anything is installed. */
export function plannedChecks(configured: readonly string[], found: PackageChecks | null): string[] {
   if (configured.length > 0) return [...configured];
   if (!found) return [];
   return found.checks.map(({ name, workspaces }) => (workspaces && WORKSPACE_RUNNERS[found.manager]?.(name)) || `${found.manager} run ${name}`);
}
