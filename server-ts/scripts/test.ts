/**
 * Runs the server's tests: `node --test` over the test files, with three
 * savings that keep a run short.
 *
 * - Without BERRY_TEST_DATABASE_URL, a file whose first line is `// db-only:`
 *   is left out. Every test in it would skip, but starting its process and
 *   loading its imports still cost about a quarter of the suite's CPU.
 * - Node's compile cache is on (NODE_COMPILE_CACHE, unless the caller set
 *   one), so the processes stop compiling the same modules again.
 * - `--changed=<git ref>` (or BERRY_TEST_CHANGED_SINCE) runs only the test
 *   files that import, directly or through other modules, a file changed
 *   since that ref, committed or not. A pull request touches a few modules,
 *   so this is a few dozen files rather than all of them. Anything the import
 *   graph cannot see (a dependency, a migration, a fixture, this script)
 *   runs everything. In a Berry agent run, BERRY_BASE_COMMIT (the commit the
 *   run started from) is set for every command, so the agent's own test run
 *   and the checks before delivery test only what the run changed.
 *
 * Other arguments pass through to `node --test`
 * (`--test-name-pattern=…`, `--test-only`, …).
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';

const SERVER = resolve(dirname(new URL(import.meta.url).pathname), '..');
const TEST_PATTERNS = ['src/**/*.test.ts', 'sandbox/docker/runtime/**/*.test.ts'];
const SOURCE_PATTERNS = ['src/**/*.ts', 'sandbox/docker/runtime/**/*.ts'];
const DB_ONLY = '// db-only:';

/** Outside server-ts, the only files that change what the server's tests do. */
const REPOSITORY_WIDE = new Set(['package.json', 'bun.lock', 'bunfig.toml']);

const passthrough: string[] = [];
let since = (process.env.BERRY_TEST_CHANGED_SINCE ?? process.env.BERRY_BASE_COMMIT ?? '').trim();
for (const arg of process.argv.slice(2)) {
   if (arg.startsWith('--changed=')) since = arg.slice('--changed='.length).trim();
   else passthrough.push(arg);
}

const database = (process.env.BERRY_TEST_DATABASE_URL ?? '').trim() !== '';
const all = TEST_PATTERNS.flatMap((pattern) => globSync(pattern, { cwd: SERVER })).sort();
let files = since === '' ? all : affected(since, all);
files = files.filter((file) => database || !readFileSync(resolve(SERVER, file), 'utf8').startsWith(DB_ONLY));

if (files.length === 0) {
   console.log(`No test file depends on what changed since ${since}.`);
   process.exit(0);
}

const child = spawn(process.execPath, ['--test', '--experimental-strip-types', ...passthrough, ...files], {
   cwd: SERVER,
   stdio: 'inherit',
   env: { ...process.env, NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE ?? 'node_modules/.cache/node-compile' },
});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));

/** The test files (relative to server-ts) a change since `ref` can affect; every one when that cannot be told. */
function affected(ref: string, tests: string[]): string[] {
   // Outside a repository, or with a base this checkout does not have (a
   // provider commit in a snapshot checkout, a branch never fetched), the
   // change cannot be told: run everything rather than fail.
   let root: string;
   try {
      root = git(['rev-parse', '--show-toplevel']).trim();
      if ((process.env.BERRY_TEST_CHANGED_FILES ?? '').trim() === '') git(['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
   } catch {
      return everything(`${ref} is not a commit in this checkout`, tests);
   }
   // BERRY_TEST_CHANGED_FILES (repository paths, comma-separated) stands in
   // for the diff, to see what a change would select without making it.
   const stated = (process.env.BERRY_TEST_CHANGED_FILES ?? '').trim();
   const changed = new Set(
      (stated !== ''
         ? stated.split(',')
         : [
              git(['diff', '--name-only', `${ref}...HEAD`]),
              git(['diff', '--name-only', 'HEAD']),
              git(['ls-files', '--others', '--exclude-standard']),
           ]
      )
         .join('\n')
         .split('\n')
         .map((line) => line.trim())
         .filter((line) => line !== '')
   );
   const serverPrefix = relative(root, SERVER) + '/';
   const sources = new Set<string>();
   for (const path of changed) {
      if (REPOSITORY_WIDE.has(path)) return everything(`${path} changed`, tests);
      if (!path.startsWith(serverPrefix)) continue; // apps/vscode is looked at below
      const inServer = path.slice(serverPrefix.length);
      // Deleted files still matter: whatever imported them is affected.
      const traced = inServer.endsWith('.ts') && (inServer.startsWith('src/') || inServer.startsWith('sandbox/docker/runtime/'));
      if (!traced) return everything(`${inServer} is outside the import graph`, tests);
      sources.add(inServer);
   }
   if (sources.size === 0 && ![...changed].some((path) => path.startsWith('apps/vscode/'))) return [];

   // Who imports each module, from the relative specifiers in every source file.
   const importers = new Map<string, Set<string>>();
   // Imports, and any other quoted relative path to a module: a test that
   // spawns `../workstation/host.ts` or a bridge by its URL depends on it too.
   const SPECIFIER = /['"](\.{1,2}\/[^'"\s]+\.(?:ts|mjs|js))['"]/g;
   for (const file of SOURCE_PATTERNS.flatMap((pattern) => globSync(pattern, { cwd: SERVER }))) {
      const text = readFileSync(resolve(SERVER, file), 'utf8');
      for (const match of text.matchAll(SPECIFIER)) {
         const target = relative(SERVER, resolve(SERVER, dirname(file), match[1]!)).split(sep).join('/');
         if (!importers.has(target)) importers.set(target, new Set());
         importers.get(target)!.add(file.split(sep).join('/'));
      }
   }

   const reached = new Set<string>(sources);
   const queue = [...sources];
   while (queue.length > 0) {
      for (const importer of importers.get(queue.pop()!) ?? []) {
         if (!reached.has(importer)) {
            reached.add(importer);
            queue.push(importer);
         }
      }
   }
   // A test that runs the VS Code companion's bundle depends on what goes into
   // it: apps/vscode, and the runtime sources it is built from.
   const bundleChanged =
      [...changed].some((path) => path.startsWith('apps/vscode/')) ||
      [...sources].some((path) => path.startsWith('src/agents/runtime/'));
   const selected = tests.filter(
      (test) =>
         existsSync(resolve(SERVER, test)) &&
         (reached.has(test.split(sep).join('/')) ||
            (bundleChanged && readFileSync(resolve(SERVER, test), 'utf8').includes('apps/vscode/dist/')))
   );
   console.log(`${sources.size} changed server file(s) since ${ref}: running ${selected.length} of ${tests.length} test files.`);
   return selected;
}

function everything(reason: string, tests: string[]): string[] {
   console.log(`Running every test file: ${reason}.`);
   return tests;
}

function git(args: string[]): string {
   return execFileSync('git', args, { cwd: SERVER, encoding: 'utf8' });
}
