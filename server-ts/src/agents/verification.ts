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
   /**
    * True when the command did not run again: it had already passed on this
    * exact tree, earlier in the session (see `treeFingerprint`).
    */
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
    * False to run every command whatever it did before. By default a command
    * that already passed on this exact tree in this session is not run again.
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
 * Checks that passed, per session, by tree and command.
 *
 * A run was checked up to three times on one tree: by the agent, at the end
 * of its turn, and again at delivery. The tree is the input; a check that
 * passed on it passes again, so the later runs of it are only time. Only
 * passes are kept: a failure is run again, because a flaky test or a
 * service that came up late must get its second chance.
 */
const passedChecks = new WeakMap<ExecutionSession, Map<string, VerificationResult>>();

function passesFor(session: ExecutionSession): Map<string, VerificationResult> {
   let passes = passedChecks.get(session);
   if (!passes) {
      passes = new Map();
      passedChecks.set(session, passes);
   }
   return passes;
}

/**
 * The checkout's content as a git tree id: tracked and untracked files, less
 * what .gitignore and the installed folders leave out. Hashed through a copy
 * of the index, so git's stat cache spares the unchanged files and the real
 * index is never touched. Null when the directory is not a repository or git
 * fails: then nothing is reused.
 */
export async function treeFingerprint(session: ExecutionSession, directory: string): Promise<string | null> {
   const excluded = INSTALLED_DIRECTORIES.map((name) => `':(exclude,glob)**/${name}/**'`).join(' ');
   const script =
      'set -e\n' +
      'index=$(git rev-parse --git-path index)\n' +
      // Inside the git directory, which is never part of the tree it hashes.
      'tmp="$(git rev-parse --git-dir)/berry-fingerprint-index.$$"\n' +
      "trap 'rm -f \"$tmp\"' EXIT\n" +
      'cp "$index" "$tmp" 2>/dev/null || :\n' +
      `GIT_INDEX_FILE="$tmp" git add -A -- . ${excluded} >/dev/null 2>&1\n` +
      'GIT_INDEX_FILE="$tmp" git write-tree\n';
   try {
      const result = await session.exec(script, { cwd: directory, timeoutMs: 60_000 });
      const tree = result.stdout.trim();
      return result.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(tree) ? tree : null;
   } catch {
      return null;
   }
}

/**
 * What a pass is remembered by. Of the environment only the base commit
 * counts: it changes which tests a runner selects, while the rest (a test
 * service's address) differs between two runs of the same tree without
 * changing what they test.
 */
function passKey(tree: string, command: string, env: Record<string, string> | undefined): string {
   return `${tree}\0${env?.BERRY_BASE_COMMIT ?? ''}\0${command}`;
}

/**
 * The variable every command of a run gets: the commit its branch started
 * from. `git diff --name-only "$BERRY_BASE_COMMIT"` lists what the run
 * changed, and a runner that accepts a base (Berry's own `test:server` reads
 * it) tests only that. Empty when the run has no base.
 */
export function baseCommitEnv(baseCommit: string | null | undefined): Record<string, string> {
   return baseCommit && /^[0-9a-f]{7,64}$/.test(baseCommit) ? { BERRY_BASE_COMMIT: baseCommit } : {};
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
   // Taken once, before any check runs: a result describes the tree it ran on.
   const passes = options.reuse === false || options.commands.length === 0 ? null : passesFor(options.session);
   const tree = passes ? await treeFingerprint(options.session, options.directory) : null;

   const runOne = async (command: string, spent: number): Promise<VerificationResult> => {
      const key = tree === null ? null : passKey(tree, command, options.env);
      const earlier = key === null ? undefined : passes?.get(key);
      if (earlier) return { ...earlier, reused: true };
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
      if (key !== null && result.passed && error === null) passes?.set(key, result);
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
      const verdict = result.passed ? 'passed' : `failed (exit ${result.exitCode})`;
      const again = result.reused ? ', on this same tree earlier in the run, so it was not run again' : '';
      return `- \`${result.command}\` — ${verdict} in ${seconds(result.durationMs)}${again}`;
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
