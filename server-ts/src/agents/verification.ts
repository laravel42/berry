import type { ExecutionSession } from '../execution/driver.ts';
import { INSTALLED_DIRECTORIES } from './installed-directories.ts';

/**
 * The evidence a pull request arrives with.
 *
 * "Nothing merges because an agent said it was finished" needs something other
 * than the agent's word, and this is it: the project's own commands, run in
 * the tree that is about to be pushed, with their exit codes recorded.
 *
 * Three rules shape it.
 *
 * A failing command does **not** stop the delivery. The reviewer is the point
 * — they need to see the failure, on the branch, with the diff that caused it.
 * Withholding the pull request would hide the one thing they most need to
 * look at.
 *
 * Every command is bounded, and the whole set is bounded again. A verification
 * step that hangs must not hold a run open indefinitely, and a suite that
 * prints a hundred megabytes must not become the pull request body.
 *
 * The commands come from the project rather than from the branch, so a run
 * cannot weaken its own evidence by editing the file that defines it.
 */

export interface VerificationResult {
   command: string;
   /** Null when the command never reported one — a timeout, or a broken substrate. */
   exitCode: number | null;
   passed: boolean;
   durationMs: number;
   /** The tail of the combined output, for a reviewer. Bounded. */
   output: string;
   /** Set when the substrate failed rather than the command. */
   error: string | null;
   /** True when a pass on this exact tree was already recorded: the command did not run again. */
   reused?: boolean;
}

export interface VerificationReport {
   results: VerificationResult[];
   /** True only when every command ran and every one passed. */
   passed: boolean;
   /** False when the set was cut short by the overall budget. */
   complete: boolean;
   durationMs: number;
}

export interface VerifyOptions {
   session: ExecutionSession;
   /** The checkout, so commands run where the code is. */
   directory: string;
   commands: string[];
   /**
    * Set for every command. `BERRY_BASE_COMMIT` (see `baseCommitEnv`) is the
    * commit the run started from, so a project's test runner can run only the
    * tests the change reaches instead of the whole suite.
    */
   env?: Record<string, string>;
   /** Per command. A hung step must not hold the run open. */
   commandTimeoutMs?: number;
   /** Across the whole set, so ten slow steps cannot add up to an hour. */
   totalBudgetMs?: number;
   clock?: () => Date;
   /** Called about every 30 seconds while the checks run: liveness for the stream. */
   onProgress?: () => void;
   /** Test seam for the interval above. */
   progressIntervalMs?: number;
   /**
    * Reuse a pass already recorded for this session on the same tree (the
    * default); `false` runs every command again. A failure or an errored run
    * is never reused.
    */
   reuse?: boolean;
}

/** How often a running verification says it is still going. */
const PROGRESS_INTERVAL_MS = 30_000;

const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_TOTAL_BUDGET_MS = 20 * 60_000;

/** Per command. A reviewer reads the end of a failure, not the middle of a build. */
const MAX_OUTPUT_BYTES = 4 * 1024;

/**
 * The variable every command of a run gets: the commit its branch started
 * from. `git diff --name-only "$BERRY_BASE_COMMIT"` lists what the run
 * changed, and a runner that accepts a base (Berry's own `test:server` reads
 * it) tests only that. Empty when the run has no base.
 */
export function baseCommitEnv(baseCommit: string | null | undefined): Record<string, string> {
   return baseCommit && /^[0-9a-f]{7,64}$/.test(baseCommit) ? { BERRY_BASE_COMMIT: baseCommit } : {};
}

/**
 * Passes already recorded per session, keyed by tree fingerprint + base
 * commit + command. A WeakMap so a session that ends releases its results.
 */
const passingResults = new WeakMap<ExecutionSession, Map<string, VerificationResult>>();

/**
 * The tree the directory is in, as `git write-tree` of a temporary copy of
 * the index — the real index is never touched. Installed folders are
 * excluded: a change under node_modules is an install, not work. Null
 * outside a git repository, where nothing is reused.
 */
async function treeFingerprint(session: ExecutionSession, directory: string): Promise<string | null> {
   const excludes = INSTALLED_DIRECTORIES.flatMap((d) => [`':(exclude)${d}/**'`, `':(exclude)**/${d}/**'`]).join(' ');
   const command = [
      'd=$(git rev-parse --git-dir 2>/dev/null) || exit 1',
      't="$d/berry-fingerprint.$$"',
      'cp "$d/index" "$t" 2>/dev/null || :',
      `GIT_INDEX_FILE="$t" git add -A -- . ${excludes}`,
      'rc=$?',
      'if [ "$rc" -eq 0 ]; then GIT_INDEX_FILE="$t" git write-tree; fi',
      'rm -f "$t"',
      'exit $rc',
   ].join('; ');
   try {
      const result = await session.exec(command, { cwd: directory, timeoutMs: 60_000 });
      if (result.exitCode !== 0) return null;
      const tree = result.stdout.trim();
      return tree === '' ? null : tree;
   } catch {
      return null;
   }
}

export async function verify(options: VerifyOptions): Promise<VerificationReport> {
   const clock = options.clock ?? (() => new Date());
   const startedAt = clock().getTime();
   const budget = options.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS;
   const perCommand = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
   // A suite can take twenty minutes and print nothing the stream carries;
   // the beat keeps the run from being failed as idle meanwhile.
   const beat = options.onProgress;
   const timer = beat ? setInterval(() => {
      try {
         beat();
      } catch {
         // Liveness only; the checks go on.
      }
   }, options.progressIntervalMs ?? PROGRESS_INTERVAL_MS) : null;
   timer?.unref?.();

   const results: VerificationResult[] = [];
   let complete = true;

   // A pass on this exact tree, for this base commit and command, is not run
   // again. Outside a repository there is no fingerprint and nothing is reused.
   const reuse = options.reuse !== false && options.commands.length > 0;
   const fingerprint = reuse ? await treeFingerprint(options.session, options.directory) : null;
   let cache = reuse ? passingResults.get(options.session) : undefined;
   if (reuse && cache === undefined) {
      cache = new Map();
      passingResults.set(options.session, cache);
   }
   const baseCommit = options.env?.BERRY_BASE_COMMIT ?? '';
   const keyFor = (command: string): string => fingerprint + '' + baseCommit + ':' + command;

   const runOne = async (command: string, spent: number): Promise<VerificationResult> => {
      if (fingerprint !== null && cache !== undefined) {
         const earlier = cache.get(keyFor(command));
         if (earlier !== undefined) return { ...earlier, reused: true };
      }
      const began = clock().getTime();
      let exitCode: number | null = null;
      let error: string | null = null;
      let output = '';

      try {
         const result = await options.session.exec(command, {
            cwd: options.directory,
            ...(options.env ? { env: options.env } : {}),
            // Whichever is smaller: a command may not exceed what is left.
            timeoutMs: Math.min(perCommand, budget - spent),
         });
         exitCode = result.exitCode;
         // stdout then stderr, because a test runner reports its summary on one
         // and its failures on the other and a reviewer wants both.
         output = tail(`${result.stdout}${result.stderr}`, MAX_OUTPUT_BYTES);
      } catch (cause) {
         // The substrate broke, which is not the same as the command failing —
         // and must not be recorded as a verification that did not pass.
         error = cause instanceof Error ? cause.message : String(cause);
      }

      const result: VerificationResult = {
         command,
         exitCode,
         passed: exitCode === 0,
         durationMs: Math.max(0, clock().getTime() - began),
         output,
         error,
      };
      // Only a clean pass is remembered; a failure or a broken substrate runs again.
      if (fingerprint !== null && cache !== undefined && result.passed && result.error === null) {
         cache.set(keyFor(command), result);
      }
      return result;
   };

   try {
      // Consecutive read-only checks (a type check beside a lint) run side by
      // side; anything else — a test suite, a build — runs alone, in order.
      for (const group of groups(options.commands)) {
         const spent = clock().getTime() - startedAt;
         if (spent >= budget) {
            // Said rather than silently dropped: a report missing its last two
            // commands reads as though they passed.
            complete = false;
            break;
         }
         results.push(...(await Promise.all(group.map((command) => runOne(command, spent)))));
      }
   } finally {
      if (timer) clearInterval(timer);
   }

   return {
      results,
      // A set that was cut short has not passed, whatever the commands that
      // did run reported.
      passed: complete && results.length > 0 && results.every((result) => result.passed),
      complete,
      durationMs: Math.max(0, clock().getTime() - startedAt),
   };
}

/**
 * A check that only reads the tree: a type check with no output, or a lint
 * that fixes nothing. Deliberately narrow — a package script is trusted only
 * under one of these names, and anything chained, redirected or fixing is not
 * read-only, whatever it is called.
 */
export function isReadOnlyCheck(command: string): boolean {
   const text = command.trim();
   if (/[;&|<>`$()]|\n/.test(text)) return false;
   if (/--fix\b|--write\b|\bformat\b/.test(text)) return false;
   if (/^(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+(?:lint|typecheck|type-check|check-types)$/.test(text)) return true;
   if (/^(?:npx\s+|pnpm\s+exec\s+|yarn\s+|bunx\s+)?tsc\b(?=.*\s--noEmit\b)(?!.*\s--build\b)(?!.*\s-b\b)/.test(text)) return true;
   if (/^(?:npx\s+|pnpm\s+exec\s+|yarn\s+|bunx\s+)?eslint\b/.test(text)) return true;
   return false;
}

/** The commands, in order, with each run of consecutive read-only checks grouped. */
function groups(commands: string[]): string[][] {
   const out: string[][] = [];
   let parallel: string[] | null = null;
   for (const raw of commands) {
      const command = raw.trim();
      if (command === '') continue;
      if (isReadOnlyCheck(command)) {
         if (!parallel) {
            parallel = [];
            out.push(parallel);
         }
         parallel.push(command);
      } else {
         parallel = null;
         out.push([command]);
      }
   }
   return out;
}

/**
 * A one-line-per-command summary for a pull request body.
 *
 * Deliberately plain text: it goes into a GitHub description, where a reviewer
 * reads it before opening anything.
 */
export function summarise(report: VerificationReport): string {
   if (report.results.length === 0) return '';
   const lines = report.results.map((result) => {
      if (result.error !== null) return `- \`${result.command}\` — could not run: ${result.error}`;
      if (result.reused) return '- `${result.command}` — passed; not run again on the same tree';
      const verdict = result.passed ? 'passed' : `failed (exit ${result.exitCode})`;
      return `- \`${result.command}\` — ${verdict} in ${seconds(result.durationMs)}`;
   });
   if (!report.complete) {
      lines.push('- _the remaining checks did not run: the verification budget was spent_');
   }
   return lines.join('\n');
}

function seconds(ms: number): string {
   return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** The end, not the beginning: a command explains its failure last. */
function tail(text: string, limit: number): string {
   if (text.length <= limit) return text;
   return `…earlier output omitted…\n${text.slice(text.length - limit)}`;
}
