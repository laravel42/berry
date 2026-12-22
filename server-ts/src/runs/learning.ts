import type { Sql } from '../db/pool.ts';
import type { Run } from './ledger.ts';
import { onRunTerminal } from './terminal-hooks.ts';
import { refusedNativeLedgerNames } from '../agents/runtime/adapters/disabled-native-tools.ts';

/**
 * What finished runs teach, for any repository and any runtime.
 *
 * After a run's terminal commit (never inside the ledger's transaction: a
 * failed statement there aborts the whole transaction, and the run would never
 * be recorded as ended), its own event log is read once and turned into:
 *
 * - a `run_insights` row: the run's shape (steps, commands, silent gaps,
 *   hidden reasoning) and the waste patterns its commands show, with evidence;
 * - the per-model aggregate in `run_model_stats`, now with outcomes, so a
 *   model that finishes can be told from one that fails;
 * - `repository_lessons`: a pattern seen again on the same repository becomes
 *   a lesson the next run's prompt carries (`lessonsForRepository`), so a run
 *   starts with what the earlier ones had to find out.
 *
 * Every pattern is generic (a test suite run whole, output piped through
 * tail, a database or the dependencies hunted for, a path outside the
 * workspace, a command waited on repeatedly), not specific to one project.
 */

export interface RunEventRow {
   sequence: number;
   occurred_at: string;
   /** `run_events.event_type`. */
   type: string;
   payload: unknown;
}

export interface RunSummary {
   events: number;
   /** Tool calls the agent made: each is one model step or part of one. */
   steps: number;
   commands: number;
   /** Total milliseconds spent inside commands. */
   commandMs: number;
   slowestCommandMs: number;
   /** Longest gap between any two events, in seconds: the run's worst stall. */
   maxGapSeconds: number;
   /** Hidden-reasoning characters: the share of output a person never saw. */
   thinkingChars: number;
}

/** One waste pattern a run's own commands show. */
export interface Finding {
   kind: FindingKind;
   /** How many times the run did it. */
   count: number;
   /** Up to three commands, as the agent wrote them, that show it. */
   evidence: string[];
}

export type FindingKind =
   | 'piped_output'
   | 'database_hunt'
   | 'dependency_hunt'
   | 'outside_workspace'
   | 'repeated_reads'
   | 'slow_command'
   | 'waited_command'
   | 'refused_native_tool';

/**
 * The lesson each pattern becomes once it repeats on a repository. Written
 * for the agent that reads it at the start of its run.
 */
export const LESSONS: Record<FindingKind, string> = {
   piped_output:
      'Earlier runs piped commands through tail or head and misread failures. Run commands unpiped: you get the start and end of the output and the real exit code.',
   database_hunt:
      'Earlier runs on this repository spent steps finding a test database. If the run has DATABASE_URL or TEST_DATABASE_URL, use it; otherwise ask for test services to be declared on the project instead of probing hosts and ports.',
   dependency_hunt:
      'Earlier runs on this repository spent steps inspecting node_modules or other install folders. If dependencies are missing, run the project\'s frozen install once instead of inspecting or copying them.',
   outside_workspace:
      'Earlier runs on this repository read or copied files outside their workspace. Stay inside your checkout: other folders on the machine belong to the person, not to the task.',
   repeated_reads:
      'Earlier runs re-read the same files many times. Read a file once in ranges of about 100 lines and keep what you need.',
   slow_command:
      'Earlier runs on this repository ran commands that took minutes, usually a whole test suite or lint. Run only the tests and checks for the files you changed.',
   waited_command:
      'Earlier runs on this repository waited repeatedly on a command that never finished, usually tests against a service that took one connection at a time. Run such tests one file at a time, or stop a command that makes no progress.',
   refused_native_tool:
      'Earlier runs on this repository called this runtime\'s own built-in tools, which are off; every call was refused and wasted a step. Call the Berry tool that replaces each built-in instead, as the tool note lists.',
};

/** Two runs on a repository showing a pattern make it a lesson the next run gets. */
export const LESSON_MIN_HITS = 2;
/** At most this many lessons in a prompt, the most frequent first. */
export const MAX_LESSONS = 5;
/** A command this slow is worth a finding. */
const SLOW_COMMAND_MS = 2 * 60_000;
/** A file read this often in one run is re-reading. */
const REREAD_TIMES = 4;
/** wait_for_command calls on one run before it counts as waiting on a stuck command. */
const WAITS = 3;

function secondsBetween(a: string, b: string): number {
   const ms = new Date(b).getTime() - new Date(a).getTime();
   return ms > 0 ? ms / 1000 : 0;
}

/** The shape of one run's log: sizes, durations, and the worst silent gap. Pure. */
export function summarizeRunEvents(events: readonly RunEventRow[]): RunSummary {
   const ordered = [...events].sort((a, b) => a.sequence - b.sequence);
   let steps = 0;
   let commands = 0;
   let commandMs = 0;
   let slowestCommandMs = 0;
   let thinkingChars = 0;
   let maxGapSeconds = 0;
   const started = new Set<string>();
   let previousAt: string | null = null;
   for (const event of ordered) {
      if (previousAt !== null) maxGapSeconds = Math.max(maxGapSeconds, secondsBetween(previousAt, event.occurred_at));
      previousAt = event.occurred_at;
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      if (event.type === 'run.tool.started') steps += 1;
      if (event.type === 'run.thinking' && typeof payload.chars === 'number') thinkingChars += payload.chars;
      if (event.type === 'run.command.started' && typeof payload.commandId === 'string') started.add(payload.commandId);
      if (event.type === 'run.command.completed' && typeof payload.commandId === 'string' && started.has(payload.commandId)) {
         if (typeof payload.durationMs === 'number') {
            commands += 1;
            commandMs += payload.durationMs;
            slowestCommandMs = Math.max(slowestCommandMs, payload.durationMs);
         }
      }
   }
   return { events: ordered.length, steps, commands, commandMs, slowestCommandMs, maxGapSeconds, thinkingChars };
}

/** System folders a command may name without leaving its task. */
const SYSTEM_PATH = /^\/(?:tmp|usr|bin|sbin|lib|lib64|etc|dev|proc|sys|opt|var|run|nix)(?:\/|$)/;
/**
 * Where tools and their settings live in a home folder. Reading these is how
 * a task inspects an installed CLI (TEA-16 read Mistral Vibe's own source to
 * find a setting), not a run wandering into the person's work.
 */
const TOOL_HOME_PATH = /^\/(?:home\/[^/]+|Users\/[^/]+|root)\/\.(?:local|cache|config|nvm|cargo|rustup|npm|bun|pnpm|deno|vibe|codex|claude|cursor|kiro|kimi|grok|qoder|berry)(?:\/|$)/;
/** An install folder named in a command, with whatever path leads to it. */
const DEPENDENCY_TOKEN = /(?:^|[\s'"=(])(\S*?)\b(node_modules|site-packages|\.venv|vendor)\b/g;

/** The waste patterns a run's own commands show. Pure, so each rule is testable. */
export function detectFindings(events: readonly RunEventRow[], refusedNativeTools: readonly string[] = []): Finding[] {
   const ordered = [...events].sort((a, b) => a.sequence - b.sequence);
   const refusedNative = new Set(refusedNativeTools);
   // A `.*` entry (Vibe's `process.*` namespace) matches by prefix; the rest are exact.
   const isRefusedNative = (name: string) => refusedNative.has(name) || refusedNativeTools.some((entry) => entry.endsWith('.*') && name.startsWith(entry.slice(0, -1)));
   const hits = new Map<FindingKind, { count: number; evidence: string[] }>();
   const add = (kind: FindingKind, evidence: string) => {
      const entry = hits.get(kind) ?? { count: 0, evidence: [] };
      entry.count += 1;
      if (entry.evidence.length < 3) entry.evidence.push(evidence.replace(/\s+/g, ' ').slice(0, 200));
      hits.set(kind, entry);
   };
   const commands = new Map<string, { command: string; cwd: string | null }>();
   const reads = new Map<string, number>();
   let waits = 0;
   for (const event of ordered) {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      if (event.type === 'run.tool.started' && payload.name === 'wait_for_command') waits += 1;
      if (event.type === 'run.tool.completed' && typeof payload.name === 'string' && payload.status === 'failed' && isRefusedNative(payload.name)) {
         add('refused_native_tool', String(payload.name));
      }
      if (event.type === 'run.tool.started' && payload.name === 'read_repository_file' && typeof payload.path === 'string') {
         reads.set(payload.path, (reads.get(payload.path) ?? 0) + 1);
      }
      if (event.type === 'run.command.started' && typeof payload.commandId === 'string') {
         const command = String(payload.command ?? '');
         const cwd = typeof payload.cwd === 'string' ? payload.cwd : null;
         commands.set(payload.commandId, { command, cwd });
         if (/\|\s*(?:tail|head)\b/.test(command)) add('piped_output', command);
         if (/\b(?:psql|pg_isready|mysqladmin|redis-cli)\b|\/dev\/tcp\/[^/\s]+\/(?:5432|3306|6379|27017)\b|\becho\s+["']?\$?\{?\w*DATABASE_URL/.test(command)) {
            add('database_hunt', command);
         }
         // Inspecting the checkout's own install folders, not an installed
         // tool's (an absolute path outside the checkout is a tool being read).
         if (/\b(?:ls|find|readlink|du|diff)\b/.test(command)) {
            for (const match of command.matchAll(DEPENDENCY_TOKEN)) {
               const lead = match[1] ?? '';
               const root = cwd ? cwd.split('/').slice(0, 5).join('/') : null;
               if (!lead.startsWith('/') || (root && lead.startsWith(root))) {
                  add('dependency_hunt', command);
                  break;
               }
            }
         }
         // Absolute paths outside the run's own checkout and the system folders.
         const root = cwd ? cwd.split('/').slice(0, 5).join('/') : null;
         for (const match of command.matchAll(/(?:^|[\s'"=(<>])(\/[A-Za-z0-9._\-/]+)/g)) {
            const path = match[1]!;
            if (SYSTEM_PATH.test(path) || TOOL_HOME_PATH.test(path) || path === '/') continue;
            if (root && (path === root || path.startsWith(`${root}/`))) continue;
            if (path.startsWith('/home/') || path.startsWith('/Users/') || path.startsWith('/root')) {
               add('outside_workspace', command);
               break;
            }
         }
         // `cat x`, `sed -n 'a,bp' x`, `head x`: the file read.
         const read = /^\s*(?:cat|sed\s+-n\s+'[^']*'|head(?:\s+-n\s*\d+)?|tail(?:\s+-n\s*\d+)?)\s+([^\s|;&]+)\s*$/.exec(command)?.[1];
         if (read) reads.set(read, (reads.get(read) ?? 0) + 1);
      }
      if (event.type === 'run.command.completed' && typeof payload.commandId === 'string' && typeof payload.durationMs === 'number') {
         if (payload.durationMs >= SLOW_COMMAND_MS) add('slow_command', `${commands.get(payload.commandId)?.command ?? '?'} (${Math.round(payload.durationMs / 1000)}s)`);
      }
   }
   for (const [path, times] of reads) if (times >= REREAD_TIMES) add('repeated_reads', `${path} read ${times} times`);
   if (waits >= WAITS) {
      hits.set('waited_command', { count: waits, evidence: [`wait_for_command called ${waits} times`] });
   }
   // Hunting means doing it more than once; one check is ordinary.
   for (const kind of ['database_hunt', 'dependency_hunt'] as const) {
      if ((hits.get(kind)?.count ?? 0) < 2) hits.delete(kind);
   }
   return [...hits.entries()].map(([kind, entry]) => ({ kind, count: entry.count, evidence: entry.evidence }));
}

/**
 * Records what one finished agent run teaches. Best effort and idempotent: a
 * run already recorded is left alone, and nothing here can fail the run.
 */
export async function recordRunLearning(sql: Sql, runId: string): Promise<void> {
   const [run] = await sql`
      SELECT r.id, r.workspace_id, r.kind, r.status::text AS status, r.ai_model_id, r.ai_runtime_key, r.total_tokens,
             r.started_at, r.completed_at,
             (SELECT s.repository FROM run_repository_snapshots s WHERE s.run_id = r.id) AS repository
        FROM runs r WHERE r.id = ${runId}`;
   if (!run || run.kind !== 'agent') return;
   const status = String(run.status);
   if (status !== 'succeeded' && status !== 'failed' && status !== 'cancelled') return;
   const events = (await sql`
      SELECT sequence, occurred_at, event_type AS type, payload FROM run_events
       WHERE run_id = ${runId} ORDER BY sequence`) as unknown as RunEventRow[];
   const summary = summarizeRunEvents(events);
   const findings = detectFindings(events, refusedNativeLedgerNames((run.ai_runtime_key as string | null) ?? ''));
   // What the provider served from its cache, against everything the run sent.
   const [usage] = await sql`
      SELECT COALESCE(SUM(input_tokens), 0)::bigint AS input, COALESCE(SUM(cache_read_tokens), 0)::bigint AS cached
        FROM task_usage WHERE run_id = ${runId}`;
   const inputTokens = Number(usage?.input ?? 0);
   const cachedTokens = Number(usage?.cached ?? 0);
   const durationMs =
      run.started_at && run.completed_at ? Math.max(0, new Date(run.completed_at as string).getTime() - new Date(run.started_at as string).getTime()) : 0;
   const model = (run.ai_model_id as string | null) ?? '';
   const runtime = (run.ai_runtime_key as string | null) ?? '';
   const repository = (run.repository as string | null) ?? null;
   const workspaceId = run.workspace_id as string;
   await sql.begin(async (transaction) => {
      const tx = transaction as unknown as Sql;
      const inserted = await tx`
         INSERT INTO run_insights (run_id, workspace_id, repository, model, runtime_key, status, duration_ms, steps, commands,
                                   command_ms, max_gap_seconds, thinking_chars, findings, input_tokens, cache_read_tokens)
         VALUES (${runId}, ${workspaceId}, ${repository}, ${model}, ${runtime}, ${status}, ${durationMs}, ${summary.steps},
                 ${summary.commands}, ${summary.commandMs}, ${Math.round(summary.maxGapSeconds)}, ${summary.thinkingChars},
                 ${tx.json(findings as never)}, ${inputTokens}, ${cachedTokens})
         ON CONFLICT (run_id) DO NOTHING
         RETURNING run_id`;
      // Already recorded: a cancel's notification can repeat.
      if (inserted.length === 0) return;
      const tokens = Number(run.total_tokens ?? 0);
      const gap = Math.round(summary.maxGapSeconds);
      await tx`
         INSERT INTO run_model_stats (workspace_id, model, runtime_key, runs, total_tokens, max_gap_seconds, total_command_ms,
                                      thinking_chars, succeeded, failed, cancelled, total_duration_ms, input_tokens, cache_read_tokens, updated_at)
         VALUES (${workspaceId}, ${model}, ${runtime}, 1, ${tokens}, ${gap}, ${summary.commandMs}, ${summary.thinkingChars},
                 ${status === 'succeeded' ? 1 : 0}, ${status === 'failed' ? 1 : 0}, ${status === 'cancelled' ? 1 : 0}, ${durationMs}, ${inputTokens}, ${cachedTokens}, now())
         ON CONFLICT (workspace_id, model, runtime_key) DO UPDATE SET
            runs = run_model_stats.runs + 1,
            total_tokens = run_model_stats.total_tokens + EXCLUDED.total_tokens,
            max_gap_seconds = GREATEST(run_model_stats.max_gap_seconds, EXCLUDED.max_gap_seconds),
            total_command_ms = run_model_stats.total_command_ms + EXCLUDED.total_command_ms,
            thinking_chars = run_model_stats.thinking_chars + EXCLUDED.thinking_chars,
            succeeded = run_model_stats.succeeded + EXCLUDED.succeeded,
            failed = run_model_stats.failed + EXCLUDED.failed,
            cancelled = run_model_stats.cancelled + EXCLUDED.cancelled,
            total_duration_ms = run_model_stats.total_duration_ms + EXCLUDED.total_duration_ms,
            input_tokens = run_model_stats.input_tokens + EXCLUDED.input_tokens,
            cache_read_tokens = run_model_stats.cache_read_tokens + EXCLUDED.cache_read_tokens,
            updated_at = now()`;
      if (!repository) return;
      for (const finding of findings) {
         await tx`
            INSERT INTO repository_lessons (workspace_id, repository, kind, lesson, evidence)
            VALUES (${workspaceId}, ${repository}, ${finding.kind}, ${LESSONS[finding.kind]},
                    ${tx.json({ runId, count: finding.count, examples: finding.evidence } as never)})
            ON CONFLICT (workspace_id, repository, kind) DO UPDATE SET
               hits = repository_lessons.hits + 1,
               lesson = EXCLUDED.lesson,
               evidence = EXCLUDED.evidence,
               last_seen_at = now()`;
      }
   });
}

/**
 * The lessons a new run on this repository starts with: patterns at least
 * two earlier runs hit, not dismissed by a person, the most frequent first.
 */
export async function lessonsForRepository(sql: Sql, workspaceId: string, repository: string): Promise<string[]> {
   const rows = await sql`
      SELECT lesson FROM repository_lessons
       WHERE workspace_id = ${workspaceId} AND repository = ${repository}
         AND dismissed_at IS NULL AND hits >= ${LESSON_MIN_HITS}
       ORDER BY hits DESC, last_seen_at DESC
       LIMIT ${MAX_LESSONS}`;
   return rows.map((row) => row.lesson as string);
}

/**
 * Records every finished agent run, after its terminal commit. Returns the
 * unsubscribe. A failure is reported, never thrown: learning must not fail a run.
 */
export function learnFromFinishedRuns(deps: { sql: Sql; onError?: (runId: string, error: unknown) => void }): () => void {
   return onRunTerminal(async (run: Run) => {
      if (run.kind !== 'agent') return;
      await recordRunLearning(deps.sql, run.id).catch((error: unknown) => deps.onError?.(run.id, error));
   });
}
