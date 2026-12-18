import { createHash, randomUUID } from 'node:crypto';
import type { Sql } from '../db/pool.ts';
import type { Logger } from '../observability/log.ts';
import { enqueueTask } from './queue.ts';
import { ActiveRunExists } from './repository.ts';

export async function scheduleReview(sql: Sql, runId: string): Promise<void> {
   // A task without AutoGate waits for a person. Scheduling the review and
   // then skipping it still showed up as a peer review on a task whose gate
   // had been turned off. A task still held (dependency, escalation, child)
   // stays blocked when the run succeeds, so there is nothing to review.
   const [issue] = await sql<Array<{ auto_gate: boolean; status: string }>>`
      SELECT issue.auto_gate, issue.status::text AS status
        FROM runs AS run
        JOIN issues AS issue ON issue.id = run.issue_id
       WHERE run.id = ${runId}`;
   if (!issue?.auto_gate || issue.status === 'blocked') return;
   await sql`INSERT INTO run_followups (run_id, kind, dedupe_key)
      VALUES (${runId}, 'review', ${`review:${runId}`}) ON CONFLICT (dedupe_key) DO NOTHING`;
}

export async function scheduleMention(
   sql: Sql,
   runId: string,
   targetAgentId: string,
   message: string
): Promise<string> {
   const key = createHash('sha256')
      .update(JSON.stringify([runId, targetAgentId, message]))
      .digest('hex');
   const [row] = await sql`INSERT INTO run_followups (run_id, kind, dedupe_key, target_agent_id, message)
      VALUES (${runId}, 'mention', ${`mention:${key}`}, ${targetAgentId}, ${message})
      ON CONFLICT (dedupe_key) DO UPDATE SET dedupe_key = EXCLUDED.dedupe_key RETURNING id`;
   if (!row) throw new Error('Could not persist the handoff');
   return row.id as string;
}

/** How often an idle worker looks for work when no notification woke it. */
const POLL_MS = 2_000;
/** How often the leases of the jobs in hand are renewed; well inside their five minutes. */
const HEARTBEAT_MS = 15_000;

/**
 * Downstream work owns its capacity; it never occupies an execution slot while
 * waiting for a completion.
 *
 * A pool of `concurrency` slots, refilled the moment one frees. The old one-row
 * claim made all post-run work global-serial; the batch that replaced it waited
 * for its slowest job before claiming the next, so one two-minute QA review
 * held seven idle slots. A new job is also taken as soon as it is scheduled:
 * `berry_run_followup` (migration 267) wakes the worker, and the poll stays as
 * the net for a lost notification. Eight slots by default is small enough not
 * to consume a 16-slot dispatcher with review completions.
 */
export class FollowupWorker {
   readonly #sql: Sql;
   readonly #review: (runId: string) => Promise<unknown>;
   readonly #logger: Logger;
   readonly #workspaceIds: readonly string[] | null;
   readonly #concurrency: number;
   readonly #pollMs: number;
   #running = false;
   #loop: Promise<void> | null = null;
   /** The jobs in hand: id to the claim that holds it, and the work. */
   readonly #active = new Map<string, { claim: string; work: Promise<void> }>();
   #heartbeat: ReturnType<typeof setInterval> | undefined;
   #wake: (() => void) | null = null;
   #woken = false;
   #unlisten: (() => Promise<void>) | null = null;

   constructor(options: {
      sql: Sql;
      review: (runId: string) => Promise<unknown>;
      logger: Logger;
      workspaceIds?: readonly string[];
      concurrency?: number;
      pollMs?: number;
   }) {
      this.#sql = options.sql;
      this.#review = options.review;
      this.#logger = options.logger;
      this.#workspaceIds = options.workspaceIds ?? null;
      this.#concurrency = Math.max(1, Math.floor(options.concurrency ?? 8));
      this.#pollMs = options.pollMs ?? POLL_MS;
   }

   start(): void {
      if (this.#running) return;
      this.#running = true;
      this.#listen();
      this.#loop = this.#run();
   }

   async stop(): Promise<void> {
      this.#running = false;
      await this.#unlisten?.().catch(() => undefined);
      this.#unlisten = null;
      this.#wake?.();
      await this.#loop?.catch(() => undefined);
      this.#loop = null;
      await Promise.allSettled([...this.#active.values()].map((job) => job.work));
   }

   /** Looks for work now rather than at the next poll. */
   nudge(): void {
      this.#woken = true;
      this.#wake?.();
   }

   #listen(): void {
      const listen = (this.#sql as { listen?: Sql['listen'] }).listen;
      if (typeof listen !== 'function') return;
      listen
         .call(this.#sql, 'berry_run_followup', () => this.nudge())
         .then((subscription) => {
            if (!this.#running) return subscription.unlisten();
            this.#unlisten = () => subscription.unlisten();
         })
         .catch((error: unknown) => {
            this.#logger.error('followup worker could not listen; polling only', {
               error: error instanceof Error ? error.message : String(error),
            });
         });
   }

   async #run(): Promise<void> {
      while (this.#running) {
         try {
            await this.#fill();
         } catch (error) {
            this.#logger.error('followup worker failed', {
               error: error instanceof Error ? error.message : String(error),
            });
         }
         await this.#sleep(this.#pollMs);
      }
   }

   /**
    * Claims what fits in the free slots and starts it; returns the work. Used
    * by the pool on every wake, and by `tick`, which waits for it.
    */
   async tick(): Promise<void> {
      await Promise.all(await this.#fill());
   }

   async #fill(): Promise<Array<Promise<void>>> {
      const sql = this.#sql;
      const scope = this.#workspaceIds
         ? sql`AND r.workspace_id IN ${sql([...this.#workspaceIds])}`
         : sql``;
      await sql`UPDATE run_followups AS f SET status = 'cancelled', completed_at = now()
         FROM runs AS r WHERE f.run_id = r.id AND f.status = 'pending'
           AND r.status IN ('failed', 'cancelled') ${scope}`;

      const free = this.#concurrency - this.#active.size;
      if (free <= 0) return [];
      // One claim id per fill; the heartbeat renews every claim in hand with
      // one write, not one timer and one write per review.
      const claim = randomUUID();
      const jobs = await sql`
         WITH picked AS MATERIALIZED (
            SELECT f.id FROM run_followups AS f JOIN runs AS r ON r.id = f.run_id
             WHERE r.status = 'succeeded' AND f.available_at <= now()
               ${scope}
               AND (f.status = 'pending' OR (f.status = 'running' AND f.lease_until < now()))
               ${this.#active.size > 0 ? sql`AND f.id NOT IN ${sql([...this.#active.keys()])}` : sql``}
             ORDER BY f.created_at LIMIT ${free}
             FOR UPDATE OF f SKIP LOCKED
         )
         UPDATE run_followups AS f SET status = 'running', claim_id = ${claim},
            attempts = attempts + 1, lease_until = now() + interval '5 minutes'
         FROM picked WHERE f.id = picked.id RETURNING f.*`;
      const started: Array<Promise<void>> = [];
      for (const job of jobs) {
         const id = job.id as string;
         const work = this.#process(job as Record<string, unknown>, claim).finally(() => {
            this.#active.delete(id);
            if (this.#active.size === 0) this.#beat(false);
            // A freed slot takes the next job now, not at the next poll.
            this.nudge();
         });
         this.#active.set(id, { claim, work });
         started.push(work);
      }
      if (this.#active.size > 0) this.#beat(true);
      return started;
   }

   /** Renews the leases of every job in hand while there is one. */
   #beat(on: boolean): void {
      if (!on) {
         clearInterval(this.#heartbeat);
         this.#heartbeat = undefined;
         return;
      }
      if (this.#heartbeat !== undefined) return;
      this.#heartbeat = setInterval(() => {
         const claims = [...new Set([...this.#active.values()].map((job) => job.claim))];
         if (claims.length === 0) return;
         void this.#sql`UPDATE run_followups SET lease_until = now() + interval '5 minutes'
            WHERE claim_id IN ${this.#sql(claims)} AND status = 'running'`.catch(() => undefined);
      }, HEARTBEAT_MS);
      this.#heartbeat.unref?.();
   }

   #sleep(ms: number): Promise<void> {
      if (this.#woken) {
         this.#woken = false;
         return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
         const finish = (): void => {
            clearTimeout(timer);
            this.#wake = null;
            this.#woken = false;
            resolve();
         };
         const timer = setTimeout(finish, ms);
         timer.unref?.();
         this.#wake = finish;
      });
   }

   async #process(job: Record<string, unknown>, claim: string): Promise<void> {
      const sql = this.#sql;
      const id = job.id as string;
      try {
         if (job.kind === 'review') {
            await this.#review(job.run_id as string);
            await sql`UPDATE run_followups SET status = 'succeeded', completed_at = now(), lease_until = NULL
               WHERE id = ${id} AND claim_id = ${claim}`;
            return;
         }

         // The task and acknowledgement commit together, so a retry cannot
         // dispatch the same handoff twice.
         await sql.begin(async (transaction) => {
            const tx = transaction as unknown as Sql;
            const [owned] = await tx`
               SELECT id FROM run_followups
                WHERE id = ${id} AND claim_id = ${claim} FOR UPDATE`;
            if (!owned) return;
            const [parent] = await tx`
               SELECT workspace_id, issue_id, requested_by FROM runs
                WHERE id = ${job.run_id as string}`;
            if (!parent?.issue_id) throw new Error('Handoff requires an issue');
            const result = await enqueueTask(tx, {
               workspaceId: parent.workspace_id as string,
               issueId: parent.issue_id as string,
               agentId: job.target_agent_id as string,
               kind: 'agent',
               source: 'mention',
               prompt: job.message as string,
               ...(parent.requested_by ? { requestedBy: parent.requested_by as string } : {}),
            });
            await tx`UPDATE run_followups SET status = 'succeeded',
                  result_run_id = ${result.runId}, completed_at = now(), lease_until = NULL
               WHERE id = ${id} AND claim_id = ${claim}`;
         });
      } catch (error) {
         const busy = error instanceof ActiveRunExists;
         const terminal = !busy && Number(job.attempts) >= 5;
         await sql`UPDATE run_followups SET status = ${terminal ? 'failed' : 'pending'},
            attempts = attempts - ${busy ? 1 : 0}, lease_until = NULL,
            available_at = now() + interval '10 seconds',
            error = ${busy ? 'Waiting for the active run' : 'Followup failed; inspect the server log'},
            completed_at = ${terminal ? new Date().toISOString() : null}
            WHERE id = ${id} AND claim_id = ${claim}`;
         if (!busy) {
            this.#logger.error('run followup failed', {
               id,
               runId: job.run_id,
               error: error instanceof Error ? error.message : String(error),
            });
         }
      }
   }
}
