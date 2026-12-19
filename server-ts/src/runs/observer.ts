import type { Sql } from '../db/pool.ts';
import { restartTask } from './continuation.ts';

/**
 * The real-time half of Berry's auto-improve loop.
 *
 * The dispatcher's sweep already reaps runs whose process went away, but it
 * deliberately skips companion (workstation) runs — the companion owns those.
 * A workstation CLI that hangs mid-model-call therefore holds its slot
 * forever: no events, fresh lease, nobody acts. This observer watches every
 * running run, companion or not, and when one goes silent past the threshold
 * it cancels it and queues a fresh restart, recording what it decided in
 * `learning_actions` so the pattern is auditable and learnable.
 */

/** How long a running run may produce no event before the observer acts. */
export const OBSERVER_SILENT_MS = 5 * 60_000;
/** How often the observer looks. */
export const OBSERVER_INTERVAL_MS = 30_000;

export interface RunningRunRow {
   id: string;
   issue_id: string | null;
   workspace_id: string;
   requested_by: string | null;
   last_event_at: string | null;
   started_at: string | null;
}

/**
 * Which of these runs are stalled right now. Pure, so the threshold is
 * testable without a database: a run with no event newer than `silentMs`
 * (its started_at when it never emitted one) is silent.
 */
export function stalledRuns(
   rows: readonly RunningRunRow[],
   now: Date,
   silentMs = OBSERVER_SILENT_MS,
   watchingSince: Date | null = null
): RunningRunRow[] {
   const cutoff = now.getTime() - silentMs;
   // Silence is only counted from when this process started watching: while
   // the server was down nothing could record a run's events, so a run that
   // looks silent across a restart may be working fine (a detached run's
   // events wait in its file until the next server follows it).
   const since = watchingSince ? watchingSince.getTime() : -Infinity;
   return rows.filter((row) => {
      const last = row.last_event_at ?? row.started_at;
      if (!last) return false;
      const at = Math.max(new Date(last).getTime(), since);
      return Number.isFinite(at) && at < cutoff;
   });
}

export interface ObserverDeps {
   sql: Sql;
   /** Marks the run cancelled; the runtime process stops with the signal. */
   markCancelled: (runId: string) => Promise<unknown>;
   logger?: { info: (msg: string, fields?: Record<string, unknown>) => void; error: (msg: string, fields?: Record<string, unknown>) => void };
   silentMs?: number;
   now?: () => Date;
}

/**
 * Watches running runs and acts on stalls. `start()` returns a stop function;
 * the interval is unref'd, so it never keeps the process alive on its own.
 */
export class RunObserver {
   readonly #deps: ObserverDeps;
   readonly #silentMs: number;
   readonly #now: () => Date;
   /** When this process began watching; silence before it is not counted. */
   readonly #since: Date;
   #timer: ReturnType<typeof setInterval> | null = null;

   constructor(deps: ObserverDeps) {
      this.#deps = deps;
      this.#silentMs = deps.silentMs ?? OBSERVER_SILENT_MS;
      this.#now = deps.now ?? (() => new Date());
      this.#since = this.#now();
   }

   start(intervalMs = OBSERVER_INTERVAL_MS): () => void {
      if (this.#timer) return () => this.stop();
      this.#timer = setInterval(() => void this.tick().catch(() => undefined), intervalMs);
      this.#timer.unref();
      return () => this.stop();
   }

   stop(): void {
      if (this.#timer) clearInterval(this.#timer);
      this.#timer = null;
   }

   /** One look: find silent runs, cancel them, queue fresh restarts, log the action. */
   async tick(): Promise<void> {
      const now = this.#now();
      // Companion (VS Code) runs only: the dispatcher's sweep already reaps
      // every other silent run and retries it, and two watchers acting on the
      // same run raced each other.
      const rows = await this.#deps.sql<RunningRunRow[]>`
         SELECT r.id, r.issue_id, r.workspace_id, r.requested_by, r.last_event_at, r.started_at
           FROM runs r
           JOIN ai_runtime_connections c ON c.id = r.ai_runtime_connection_id AND c.metadata ? 'companionId'
          WHERE r.status = 'running' AND r.kind = 'agent' AND r.issue_id IS NOT NULL`;
      const stalled = stalledRuns(rows, now, this.#silentMs, this.#since);
      for (const run of stalled) {
         await this.#act(run, now).catch((error: unknown) =>
            this.#deps.logger?.error('run observer could not act on a stalled run', {
               runId: run.id,
               error: error instanceof Error ? error.message : String(error),
            })
         );
      }
   }

   async #act(run: RunningRunRow, now: Date): Promise<void> {
      const sql = this.#deps.sql;
      const nowIso = now.toISOString();
      await sql`
         INSERT INTO learning_actions (workspace_id, run_id, kind, detail, created_at)
         VALUES (${run.workspace_id}, ${run.id}, 'stall_auto_restart', ${sql.json({
            silentForMs: now.getTime() - new Date(run.last_event_at ?? run.started_at ?? nowIso).getTime(),
         })}, ${nowIso})`;
      await this.#deps.markCancelled(run.id);
      // A run nobody asked for (auto-dispatch, a loop) restarts with no
      // requester rather than failing on an empty id after the cancel.
      const outcome = await restartTask(sql, { issueId: run.issue_id as string, requestedBy: run.requested_by ?? null });
      if (!outcome.restarted) {
         await sql`
            INSERT INTO learning_actions (workspace_id, run_id, kind, detail, created_at)
            VALUES (${run.workspace_id}, ${run.id}, 'stall_not_restarted', ${sql.json({ reason: outcome.reason })}, ${nowIso})`;
      }
      this.#deps.logger?.info('run observer restarted a stalled run', {
         runId: run.id,
         restarted: outcome.restarted,
         ...(outcome.restarted ? { newRunId: outcome.runId } : { reason: outcome.reason }),
      });
   }
}
