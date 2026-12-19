import { recordRunLearning } from './learning.ts';
import { withinTx, type Sql } from '../db/pool.ts';
import type { Logger } from '../observability/log.ts';
import { retryAfterFault } from './continuation.ts';
import { pickupReadyAgentTasks } from './pickup.ts';
import { appendIssueUpdatedEvent } from './ledger.ts';
import { pausedRuntimeFilter } from './runtime-health.ts';

/**
 * What turns a queued run into a running one.
 *
 * Admitting a run and executing it are deliberately separate: `POST` on a task
 * writes a durable row and answers, and this is what later notices the row and
 * does the work. That separation is why a runtime being down is a recorded
 * `run.failed` rather than an HTTP error on a request that already succeeded.
 *
 * Three jobs, all of them the run's lifecycle *outside* the executor:
 *
 *   - **Claim and execute.** Oldest first, bounded by `concurrency`, because
 *     each run holds a container and a model call. Interactive runs (single
 *     model calls and chat replies) have their own `interactiveConcurrency`
 *     slots, so a backlog of task runs never leaves a chat unanswered.
 *   - **Hold a lease, and watch for cancellation.** The lease is renewed on a
 *     timer, which is what makes an abandoned run detectable — see migration
 *     035. The same beat reads the run's status, so `POST /cancel` reaches an
 *     in-flight run: the ledger marks it cancelled, and this aborts the work
 *     that is still going on behind it.
 *   - **Sweep the abandoned.** A run whose lease expired belonged to a process
 *     that is gone. The runtime may still be working on it, so it is resumed
 *     from there first; only a run the runtime no longer holds is failed as
 *     retryable, which releases the task — a run nobody is working on must
 *     not hold `active_run_id` forever.
 *
 * Several of these can run at once, on one server or many. The claim is a
 * `SKIP LOCKED` select and the authoritative claim is the ledger's own, so two
 * dispatchers reaching for one run means one of them loses and moves on.
 */

/** Why a run nobody will finish is recorded as failed. Always retryable. */
interface AbandonReason {
   code: string;
   message: string;
}

const ABANDONED: AbandonReason = {
   code: 'DISPATCH_ABANDONED',
   message: 'The process running this task stopped before it finished.',
};

/** How long a claim is good for without a renewal. */
const LEASE_MS = 60_000;

/**
 * How long a claimed run may produce no event at all before the sweep treats
 * it as abandoned even though its lease is still fresh. The heartbeat renews
 * the lease while the executor awaits the runtime stream, so a runtime that
 * goes silent would otherwise hold its slot forever; model calls stream
 * deltas, so five minutes without a single event means the stream is dead.
 */
const SILENT_MS = 5 * 60_000;
// A quiet command or verification step is not silence: the runtime beats
// every 30 seconds while one runs (`task.progress`), and the executor moves
// `runs.last_event_at` on each beat.

/** Renewed well inside the lease, so one slow beat is not a lost run. */
const HEARTBEAT_MS = 15_000;

/** How often an idle dispatcher looks for work. */
const POLL_MS = 2_000;

export interface Executor {
   execute(runId: string, signal?: AbortSignal): Promise<unknown>;
   /**
    * Collects a run another process left mid-stream from the runtime still
    * working on it. Null when it cannot be resumed; nothing was recorded then.
    */
   resume?(runId: string, signal: AbortSignal): Promise<unknown>;
}

/**
 * Why a run's signal is aborted when this process stops: it lets go of the
 * run, records nothing, and leaves the runtime working for whichever process
 * resumes it. A cancellation aborts with any other reason.
 */
export class Detached extends Error {
   override readonly name = 'Detached';
   constructor() {
      super('the process collecting this run is stopping');
   }
}

export function isDetached(signal: AbortSignal): boolean {
   return signal.aborted && signal.reason instanceof Detached;
}

/** How long `stop` waits for in-flight runs to let go before it returns. */
const DETACH_GRACE_MS = 3_000;

export interface DispatcherOptions {
   sql: Sql;
   executor: Executor;
   logger: Logger;
   /** How many task runs this process will execute at once. */
   concurrency?: number;
   /**
    * Slots kept for interactive runs: single model calls (`kind: 'completion'`)
    * and chat replies. They do not count against `concurrency`, because a
    * person is waiting on them and a task run can hold a slot for an hour.
    * Defaults to 4 (`BERRY_INTERACTIVE_CONCURRENCY`).
    */
   interactiveConcurrency?: number;
   pollMs?: number;
   leaseMs?: number;
   heartbeatMs?: number;
   /**
    * How long a claimed run may stay silent — no `run_events` row — before
    * the sweep abandons it regardless of lease freshness. Defaults to five
    * minutes: the heartbeat keeps the lease alive while the runtime stream
    * is awaited, so lease expiry alone cannot detect a dead stream.
    */
   silentMs?: number;
   /** How long stop() waits for detached runs to settle. Tests whose runs never settle shorten it. */
   detachGraceMs?: number;
   /**
    * The workspaces this dispatcher serves. Omitted — what a deployment does —
    * means every run in the database.
    *
    * A confined dispatcher claims and sweeps only these workspaces' runs, and
    * so cannot touch a run it was not meant to: the claim and the sweep are
    * otherwise table-wide by design, which is right for a server and wrong for
    * a test, where several files hold one database at once and a dispatcher
    * driven by one of them would otherwise execute, lease and abandon the runs
    * another file is asserting about.
    */
   workspaceIds?: readonly string[];
   /**
    * When set, only runs already bound to one of these AI runtimes are claimed.
    * A server with no AgentCore or HTTP host still runs Kiro and Claude beside
    * itself, and must leave every other queued run for a process that can.
    */
   onlyAiRuntimeKeys?: readonly string[];
}

export class Dispatcher {
   readonly #sql: Sql;
   readonly #executor: Executor;
   readonly #logger: Logger;
   readonly #concurrency: number;
   readonly #interactiveConcurrency: number;
   readonly #pollMs: number;
   readonly #leaseMs: number;
   readonly #heartbeatMs: number;
   readonly #silentMs: number;
   readonly #detachGraceMs: number;
   /** The workspaces this dispatcher serves, or null for all of them. */
   readonly #workspaceIds: readonly string[] | null;
   /** AI runtimes this dispatcher may claim, or null when it claims every run. */
   readonly #aiRuntimeKeys: readonly string[] | null;

   /** Runs this process is executing, and the handle that stops each one. */
   readonly #inflight = new Map<string, AbortController>();
   /** The in-flight runs holding an interactive slot rather than a task slot. */
   readonly #interactive = new Set<string>();
   /** Settles when each in-flight run has let go, so `stop` can wait for it. */
   readonly #settled = new Map<string, Promise<void>>();

   #running = false;
   #loop: Promise<void> | null = null;
   /** Resolved to cut a poll short — a finished run frees a slot immediately. */
   #wake: (() => void) | null = null;
   /**
    * A wake that arrived while a tick was running. Without it a run queued
    * mid-tick waited out the whole next poll: `#wake` belongs to a sleep that
    * had not started yet.
    */
   #woken = false;
   /** Stops listening for queued runs; null when not listening. */
   #unlisten: (() => Promise<void>) | null = null;

   constructor(options: DispatcherOptions) {
      this.#sql = options.sql;
      this.#executor = options.executor;
      this.#logger = options.logger;
      this.#concurrency = Math.max(1, options.concurrency ?? 2);
      this.#interactiveConcurrency = Math.max(1, options.interactiveConcurrency ?? 4);
      this.#pollMs = options.pollMs ?? POLL_MS;
      this.#leaseMs = options.leaseMs ?? LEASE_MS;
      this.#heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
      this.#silentMs = options.silentMs ?? SILENT_MS;
      this.#detachGraceMs = options.detachGraceMs ?? DETACH_GRACE_MS;
      this.#workspaceIds =
         options.workspaceIds && options.workspaceIds.length > 0
            ? [...options.workspaceIds]
            : null;
      this.#aiRuntimeKeys =
         options.onlyAiRuntimeKeys && options.onlyAiRuntimeKeys.length > 0
            ? [...options.onlyAiRuntimeKeys]
            : null;
   }

   /**
    * `AND <column>.workspace_id IN (…)` when this dispatcher is confined, and
    * nothing at all when it serves the whole deployment.
    */
   #scope(alias: string) {
      const ids = this.#workspaceIds;
      if (!ids) return this.#sql``;
      return this.#sql`AND ${this.#sql(alias)}.workspace_id IN ${this.#sql(ids)}`;
   }

   /** `AND <alias>.ai_runtime_key IN (…)` when this dispatcher only runs workstation agents. */
   #aiRuntimes(alias: string) {
      const keys = this.#aiRuntimeKeys;
      if (!keys) return this.#sql``;
      return this.#sql`AND ${this.#sql(alias)}.ai_runtime_key IN ${this.#sql(keys)}`;
   }

   start(): void {
      if (this.#running) return;
      this.#running = true;
      this.#loop = this.#poll();
      this.#listen();
   }

   /**
    * Wakes on `berry_run_queued` (migration 201), sent when any transaction
    * that queued a run commits — from this process or another. Before this a
    * released dependency or an assignment waited for the next poll. The poll
    * stays: a notification lost to a reconnect costs one beat, not a run.
    */
   #listen(): void {
      const listen = (this.#sql as { listen?: Sql['listen'] }).listen;
      if (typeof listen !== 'function') return;
      listen
         .call(this.#sql, 'berry_run_queued', () => this.nudge())
         .then((subscription) => {
            if (!this.#running) return subscription.unlisten();
            this.#unlisten = () => subscription.unlisten();
         })
         .catch((error: unknown) => {
            this.#logger.error('dispatcher could not listen for queued runs; polling only', {
               error: message(error),
            });
         });
   }

   /**
    * Stops claiming, and lets go of what is still in flight.
    *
    * The runs are not failed or cancelled here: the runtime goes on working on
    * them. Each saves how far it was read and gives up its lease at once, and
    * the next dispatcher to sweep — this process on its next boot, or another
    * one right now — resumes it from the runtime, or records it as abandoned
    * when the runtime no longer holds it.
    */
   async stop(): Promise<void> {
      this.#running = false;
      await this.#unlisten?.().catch(() => undefined);
      this.#unlisten = null;
      this.#wake?.();
      for (const controller of this.#inflight.values()) controller.abort(new Detached());
      await this.#loop?.catch(() => undefined);
      this.#loop = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
         Promise.allSettled([...this.#settled.values()]),
         new Promise((resolve) => {
            timer = setTimeout(resolve, this.#detachGraceMs);
            timer.unref?.();
         }),
      ]);
      clearTimeout(timer);
   }

   /** What this process is working on. For `/metrics` and for tests. */
   get inflight(): number {
      return this.#inflight.size;
   }

   /**
    * Looks for work now rather than at the next poll.
    *
    * For a caller that just queued something it is waiting on — a completion
    * holds an HTTP request open until its task finishes.
    */
   nudge(): void {
      this.#woken = true;
      this.#wake?.();
   }

   async #poll(): Promise<void> {
      while (this.#running) {
         try {
            await this.tick();
         } catch (error) {
            // A dispatcher that dies on a failed query stops the product. It
            // says so and tries again on the next beat.
            this.#logger.error('dispatcher poll failed', { error: message(error) });
         }
         await this.#sleep(this.#pollMs);
      }
   }

   /**
    * One beat of the loop: sweep what was abandoned, take what fits.
    *
    * Public because it is the unit of work, and driving it directly is the
    * only way to test the claim without waiting on a timer.
    */
   async tick(): Promise<void> {
      await this.sweep();
      await this.#pickup();
      // Interactive first: a chat reply or a single model call waits on its
      // own slots, never behind the task backlog.
      const freeInteractive = this.#interactiveConcurrency - this.#interactive.size;
      if (freeInteractive > 0) {
         for (const runId of await this.#claim(freeInteractive, 'interactive')) {
            this.#start(runId, 'execute', true);
         }
      }
      const free = this.#concurrency - (this.#inflight.size - this.#interactive.size);
      if (free > 0) {
         for (const runId of await this.#claim(free, 'task')) this.#start(runId);
      }
   }

   /**
    * An agent-assigned task in todo with no run is work that was handed over
    * and never admitted. Assignment is supposed to start it; this is what
    * starts it when that step was skipped, so the claim below has a row.
    */
   async #pickup(): Promise<void> {
      try {
         await pickupReadyAgentTasks(this.#sql, {
            workspaceIds: this.#workspaceIds,
            limit: this.#concurrency,
         });
      } catch (error) {
         this.#logger.error('could not admit ready assigned tasks', { error: message(error) });
      }
   }

   /**
    * Takes up to `limit` runs, oldest first.
    *
    * `SKIP LOCKED` rather than a lock wait: another dispatcher holding a row
    * has already taken it, and queuing behind it would only mean claiming a
    * run that is no longer claimable.
    *
    * A lease is written before the ledger's claim, so a process that dies in
    * between leaves a run that is reclaimable rather than one that is stuck.
    */
   async #claim(limit: number, lane: 'interactive' | 'task'): Promise<string[]> {
      // Priority first, then age. A runtime with a concurrency limit gets at
      // most `limit - busy` new claims per statement: `slot` numbers each
      // runtime's candidates in claim order, so one tick can never hand a
      // limit-1 runtime two runs (a plain `busy < limit` filter is evaluated
      // once for every candidate and would). The window lives in a CTE because
      // Postgres refuses FOR UPDATE beside a window function. Concurrent
      // claims share a short transaction-level lock: capacity is read only
      // after the lock is held, so another process sees committed reservations.
      //
      // The lock is taken in a MATERIALIZED CTE, not `WHERE id IN (SELECT …
      // LIMIT … FOR UPDATE)`: the planner may re-run that subquery per row,
      // and a re-run `SKIP LOCKED` finds the next rows, so LIMIT stops
      // bounding the claim.
      //
      // An agent's own limit (`agents.max_concurrency`, "max concurrent
      // tasks" on its page) is held the same way, per agent: it was stored
      // and shown but never read here, so an agent set to one task ran as
      // many as its runtime allowed. Only task runs count and wait: a single
      // model call under the agent (planning, routing, a verdict, a chat
      // reply) is not one of its tasks.
      //
      // Busy counts are one grouped read each, not a count per queued row.
      // A pending run with no live lease is not busy, including the
      // candidates themselves, so the aggregates do not count the rows this
      // statement is about to claim.
      return withinTx(this.#sql, async (tx) => {
         // Nonblocking and shared across all dispatcher processes. The claim
         // query is a separate statement so READ COMMITTED sees the previous
         // owner's committed leases rather than a snapshot from before locking.
         // One claimer at a time per scope. A dispatcher confined to some
         // workspaces (tests, which share one database and run side by side)
         // locks only those: capacity is counted per agent and runtime, which
         // belong to one workspace, and a shared key made a confined claim
         // come back empty whenever another file's dispatcher was claiming.
         const scope = this.#workspaceIds ? `berry:runs:dispatch-capacity:${[...this.#workspaceIds].sort().join(',')}` : 'berry:runs:dispatch-capacity';
         const [lock] = await tx`SELECT pg_try_advisory_xact_lock(hashtextextended(${scope}, 0)) AS acquired`;
         if (lock?.acquired !== true) return [];
         const rows = await tx`
            WITH runtime_busy AS (
               SELECT runtime_id, count(*)::int AS busy_count
                 FROM runs
                WHERE status IN ('queued', 'running')
                  AND runtime_id IS NOT NULL
                  AND (dispatch_state <> 'pending' OR dispatch_lease_until > now())
                GROUP BY runtime_id
            ),
            agent_busy AS (
               SELECT agent_id, count(*)::int AS busy_count
                 FROM runs
                WHERE kind = 'agent'
                  AND status IN ('queued', 'running')
                  AND (dispatch_state <> 'pending' OR dispatch_lease_until > now())
                GROUP BY agent_id
            ),
            candidate AS (
               SELECT ranked.id, ranked.priority, ranked.created_at FROM (
                  SELECT r.id, r.priority, r.created_at, rt.concurrency_limit,
                         row_number() OVER (PARTITION BY r.runtime_id
                                            ORDER BY r.priority DESC, r.created_at ASC) AS slot,
                         COALESCE(runtime_busy.busy_count, 0) AS busy_count,
                         agent.max_concurrency AS agent_limit,
                         row_number() OVER (PARTITION BY r.agent_id, r.kind
                                            ORDER BY r.priority DESC, r.created_at ASC) AS agent_slot,
                         r.kind,
                         COALESCE(agent_busy.busy_count, 0) AS agent_busy
                    FROM runs AS r
                    LEFT JOIN agent_runtimes AS rt ON rt.id = r.runtime_id
                    LEFT JOIN agents AS agent ON agent.id = r.agent_id
                    LEFT JOIN runtime_busy ON runtime_busy.runtime_id = r.runtime_id
                    LEFT JOIN agent_busy ON agent_busy.agent_id = r.agent_id
                   WHERE r.status = 'queued'
                     AND r.dispatch_state = 'pending'
                     AND NOT EXISTS (SELECT 1 FROM ai_runtime_connections companion_connection WHERE companion_connection.id = r.ai_runtime_connection_id AND companion_connection.metadata ? 'companionId')
                     AND (r.dispatch_lease_until IS NULL OR r.dispatch_lease_until < now())
                     AND (rt.id IS NULL OR rt.status <> 'disabled')
                     AND (r.kind = 'completion' OR r.chat_session_id IS NOT NULL) = ${lane === 'interactive'}
                     ${this.#scope('r')}
                     ${this.#aiRuntimes('r')}
                     ${pausedRuntimeFilter(this.#sql, 'r')}
                     -- One task per chat session at a time (spec 2.2a): a
                     -- session's run waits while another of its runs is running
                     -- or is ahead of it in claim order.
                     AND (r.chat_session_id IS NULL OR NOT EXISTS (
                            SELECT 1 FROM runs AS o
                             WHERE o.chat_session_id = r.chat_session_id AND o.id <> r.id
                               AND (o.status = 'running'
                                    OR (o.status = 'queued'
                                        AND (o.priority > r.priority
                                             OR (o.priority = r.priority
                                                 AND (o.created_at, o.id) < (r.created_at, r.id)))))))
               ) AS ranked
               WHERE (ranked.concurrency_limit IS NULL
                      OR ranked.busy_count + ranked.slot <= ranked.concurrency_limit)
                 AND (ranked.agent_limit IS NULL OR ranked.kind <> 'agent'
                      OR ranked.agent_busy + ranked.agent_slot <= ranked.agent_limit)
            ),
            picked AS MATERIALIZED (
               SELECT r.id FROM runs AS r JOIN candidate AS c ON c.id = r.id
                WHERE r.status = 'queued'
                  AND r.dispatch_state = 'pending'
                  AND (r.dispatch_lease_until IS NULL OR r.dispatch_lease_until < now())
                ORDER BY c.priority DESC, c.created_at ASC
                LIMIT ${limit}
                FOR UPDATE OF r SKIP LOCKED
            )
            UPDATE runs
               SET dispatch_lease_until = now() + ${`${this.#leaseMs} milliseconds`}::interval
              FROM picked
             WHERE runs.id = picked.id
             RETURNING runs.id`;
         return rows.map((row) => row.id as string);
      });
   }

   /**
    * Fails runs whose lease has expired, and runs whose stream has gone silent.
    *
    * `dispatch_state <> 'pending'` is what separates abandoned from waiting: a
    * run still pending has not been claimed by anyone, expired lease or not,
    * and belongs to `#claim` rather than here.
    *
    * The silent check exists because the heartbeat renews the lease for as long
    * as the executor is awaiting the runtime stream: a runtime that stops
    * responding keeps a fresh lease forever, and lease expiry alone would
    * never reap it. A claimed run with no `run_events` row and no progress
    * beat newer than `silentMs` (`runs.last_event_at`) is treated as abandoned.
    *
    * Retryable, and phrased for whoever reads it on the task: nothing about
    * the work was wrong, the process doing it went away.
    */
   async sweep(): Promise<void> {
      const rows = await this.#sql`
         SELECT id, (kind = 'completion' OR chat_session_id IS NOT NULL) AS interactive FROM runs
          WHERE status IN ('queued', 'running')
            AND dispatch_state <> 'pending'
            AND NOT EXISTS (SELECT 1 FROM ai_runtime_connections c WHERE c.id = runs.ai_runtime_connection_id AND c.metadata ? 'companionId')
            AND (
               dispatch_lease_until < now()
               -- Kept on the row (migration 267): every event moves it, and
               -- so does a runtime's progress beat during a quiet command.
               -- Reading max(occurred_at) here scanned each run's whole log.
               OR COALESCE(runs.last_event_at, runs.started_at)
                  < now() - ${`${this.#silentMs} milliseconds`}::interval
            )
            ${this.#scope('runs')}
          LIMIT 20`;

      for (const row of rows) {
         const runId = row.id as string;
         // Never a run this process is executing: its lease is being renewed.
         if (this.#inflight.has(runId)) continue;
         if (this.#executor.resume && (await this.#takeOver(runId))) {
            this.#start(runId, 'resume', row.interactive === true);
            continue;
         }
         await this.#giveUp(runId, false);
      }
   }

   /**
    * Fails a run nobody is collecting, and starts its task once more: the
    * process went away, not the task, as any other fault outside the task is
    * (continuation.ts). `owned` when this process holds its lease.
    */
   async #giveUp(runId: string, owned: boolean, failure: AbandonReason = ABANDONED): Promise<void> {
      try {
         if (!(await this.#abandon(runId, owned, failure))) return;
         // Written straight to the row, so the end-of-run hooks never fired
         // and the learning loop missed exactly the runs that went wrong.
         void recordRunLearning(this.#sql, runId).catch((error: unknown) =>
            this.#logger.error('could not record what an abandoned run taught', { runId, error: message(error) })
         );
         const retry = await retryAfterFault(this.#sql, { runId });
         this.#logger.info('recorded an abandoned run', {
            runId,
            ...(retry.retried ? { retriedAs: retry.runId } : {}),
         });
      } catch (error) {
         this.#logger.error('could not record an abandoned run', {
            runId,
            error: message(error),
         });
      }
   }

   /** Takes an expired run's lease for this process; false when another got there first. */
   async #takeOver(runId: string): Promise<boolean> {
      const rows = await this.#sql`
         UPDATE runs
            SET dispatch_lease_until = now() + ${`${this.#leaseMs} milliseconds`}::interval
          WHERE id = ${runId} AND status IN ('queued', 'running')
            AND dispatch_state <> 'pending'
            AND dispatch_lease_until < now()
          RETURNING id`;
      return rows.length > 0;
   }

   #start(runId: string, mode: 'execute' | 'resume' = 'execute', interactive = false): void {
      const controller = new AbortController();
      this.#inflight.set(runId, controller);
      if (interactive) this.#interactive.add(runId);

      const heartbeat = setInterval(() => {
         void this.beat(runId);
      }, this.#heartbeatMs);
      // The process must be able to exit while a beat is scheduled.
      heartbeat.unref?.();

      const work =
         mode === 'resume' && this.#executor.resume
            ? this.#executor.resume(runId, controller.signal)
            : this.#executor.execute(runId, controller.signal);
      const settled = work
         .then(async (outcome) => {
            if (isDetached(controller.signal)) {
               this.#logger.info('let go of a run for the next process to resume', { runId });
               return;
            }
            if (mode === 'resume' && outcome === null) {
               clearInterval(heartbeat);
               await this.#giveUp(runId, true);
               return;
            }
            this.#logger.info(mode === 'resume' ? 'resumed run finished' : 'run finished', { runId, ...summarise(outcome) });
         })
         .catch(async (error) => {
            // The executor records the run's own failure; this is the line
            // that says which process was carrying it when it happened.
            this.#logger.error('run did not finish', { runId, error: message(error) });
            // The executor itself broke (it could not record an event, say),
            // so nothing recorded the run's end. Record it now, with the real
            // reason: left to the sweep, it read "the process stopped" a
            // minute later, which hid the cause.
            if (!isDetached(controller.signal)) {
               clearInterval(heartbeat);
               await this.#giveUp(runId, true, {
                  code: 'RUN_RECORDING_FAILED',
                  message: `Berry could not record this run: ${message(error)}`.slice(0, 2000),
               });
            }
         })
         .finally(async () => {
            clearInterval(heartbeat);
            // Let go at once rather than when the lease runs out, so the next
            // process resumes the run on its first sweep, not a minute later.
            if (isDetached(controller.signal)) {
               await this.#sql`
                  UPDATE runs SET dispatch_lease_until = now()
                   WHERE id = ${runId} AND status IN ('queued', 'running') AND dispatch_state <> 'pending'`.catch(() => undefined);
            }
            this.#inflight.delete(runId);
            this.#interactive.delete(runId);
            this.#settled.delete(runId);
            // A freed slot is worth a poll now rather than at the next beat.
            this.#wake?.();
         });
      this.#settled.set(runId, settled);
   }

   /**
    * One beat: renew the lease, and stop the run if it was cancelled.
    *
    * Both in one statement, because they are the same question — the row says
    * whether this process should still be working on it. `RETURNING status`
    * with no `WHERE` on status would renew a cancelled run's lease, so the
    * renewal is conditional and the read is not.
    */
   async beat(runId: string): Promise<void> {
      const controller = this.#inflight.get(runId);
      if (!controller) return;
      try {
         const [row] = await this.#sql`
            UPDATE runs
               SET dispatch_lease_until = CASE
                      WHEN status IN ('queued', 'running')
                      THEN now() + ${`${this.#leaseMs} milliseconds`}::interval
                      ELSE dispatch_lease_until
                   END
             WHERE id = ${runId}
             RETURNING status`;

         // Cancelled, or finished by something else. Either way this process
         // is no longer the one doing it, and an aborted model call is one
         // nobody pays for.
         if (!row || !['queued', 'running'].includes(row.status as string)) {
            controller.abort();
         }
      } catch (error) {
         // Not fatal: the lease outlives several beats, so a transient failure
         // here costs nothing. Losing every beat is what ends the run, and
         // that is the case the lease exists for.
         this.#logger.error('lease renewal failed', { runId, error: message(error) });
      }
   }

   /** True when this call recorded the run as abandoned. */
   async #abandon(runId: string, owned = false, failure: AbandonReason = ABANDONED): Promise<boolean> {
      // Written directly rather than through the ledger's `fail`, because that
      // allocates a sequence and appends an event, and this must also hold for
      // a run whose ledger the dead process left mid-write. The status change
      // and the release of the task are what matter; the event follows.
      return await this.#sql.begin(async (transaction) => {
         const tx = transaction as unknown as Sql;
         const [run] = await tx`
            SELECT id, issue_id, board_id, workspace_id, status FROM runs
             WHERE id = ${runId} AND status IN ('queued', 'running')
               -- Silent past the window counts as gone even under a fresh
               -- lease: a process that renews a lease but writes nothing is
               -- the case sweep() looks for, and refusing it here meant such
               -- a run was never reaped.
               AND (${owned} OR dispatch_lease_until < now()
                    OR COALESCE(last_event_at, started_at) < now() - ${`${this.#silentMs} milliseconds`}::interval)
             FOR UPDATE`;
         // Someone else swept it, or it finished between the select and here.
         if (!run) return false;

         await tx`
            UPDATE runs
               SET status = 'failed',
                   failure_code = ${failure.code},
                   failure_message = ${failure.message},
                   failure_retryable = true,
                   dispatch_state = 'failed',
                   dispatch_lease_until = NULL,
                   completed_at = now(),
                   updated_at = now()
             WHERE id = ${runId}`;
         // As the ledger's `fail` does: nobody is working the task now, so a
         // task this run had moved to In progress goes back to To do, and the
         // board is told. Without it the task read "In progress" while its
         // retry sat queued for a slot.
         const released = await tx`
            UPDATE issues
               SET active_run_id = NULL,
                   status = CASE WHEN status = 'in_progress' THEN 'todo'::issue_status ELSE status END,
                   updated_at = now()
             WHERE id = ${run.issue_id} AND active_run_id = ${runId}
             RETURNING id`;
         if (released.length > 0) {
            const [{ now }] = (await tx`SELECT now()::text AS now`) as unknown as [{ now: string }];
            await appendIssueUpdatedEvent(
               tx,
               {
                  id: runId,
                  issueId: run.issue_id as string,
                  workspaceId: run.workspace_id as string,
                  boardId: run.board_id as string,
               },
               now
            );
         }

         const [sequence] = await tx`SELECT berry_allocate_run_event_sequence(${runId}) AS n`;
         await tx`
            INSERT INTO run_events (id, run_id, board_id, issue_id, sequence, event_type, payload, public)
            VALUES (gen_random_uuid(), ${runId}, ${run.board_id}, ${run.issue_id},
                    ${Number(sequence!.n)}, 'run.failed',
                    ${tx.json({
                       failure: { code: failure.code, message: failure.message, retryable: true },
                    } as never)},
                    true)`;
         return true;
      });
   }

   /** Sleeps, unless a finished run wakes it first. */
   #sleep(ms: number): Promise<void> {
      if (this.#woken) {
         this.#woken = false;
         return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
         const finish = (): void => {
            clearTimeout(timer);
            this.#woken = false;
            resolve();
         };
         const timer = setTimeout(finish, ms);
         timer.unref?.();
         this.#wake = finish;
      });
   }
}

function summarise(outcome: unknown): Record<string, unknown> {
   if (!outcome || typeof outcome !== 'object') return {};
   const { status, toolCalls } = outcome as { status?: unknown; toolCalls?: unknown };
   return { status, toolCalls };
}

function message(error: unknown): string {
   return error instanceof Error ? error.message : String(error);
}
