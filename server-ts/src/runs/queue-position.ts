import type { Sql } from '../db/pool.ts';

/**
 * Where a queued run stands, for the task page: a run that has not started
 * showed as a task "in progress" with an empty log, and nothing said it was
 * waiting, or for what.
 *
 * The order is the dispatcher's own claim order (priority, then age) within
 * the run's lane: single model calls and chat replies have their own slots.
 * It is a moment's answer: a per-agent limit or a paused runtime can let a
 * later run start first.
 */
export interface QueuePosition {
   /** False once the run has started or ended; the rest is then empty. */
   queued: boolean;
   /** 1 is next in line. */
   position: number;
   /** Runs of the same lane working now. */
   running: number;
   /** Set when the run's AI runtime is paused after repeated failures. */
   paused: { reason: string | null; retryAfter: string | null } | null;
}

export async function queuePosition(sql: Sql, runId: string): Promise<QueuePosition> {
   const [run] = await sql`
      SELECT id, status, priority, created_at, kind, chat_session_id, workspace_id, ai_runtime_key
        FROM runs WHERE id = ${runId}`;
   if (!run || run.status !== 'queued') return { queued: false, position: 0, running: 0, paused: null };
   const interactive = run.kind === 'completion' || run.chat_session_id !== null;
   const [counts] = await sql`
      SELECT
         count(*) FILTER (WHERE r.status = 'queued' AND r.dispatch_state = 'pending'
                            AND (r.priority > ${run.priority as number}
                                 OR (r.priority = ${run.priority as number}
                                     AND (r.created_at, r.id) < (${run.created_at as string}::timestamptz, ${runId}::uuid))))::int AS ahead,
         count(*) FILTER (WHERE r.status = 'running')::int AS running
        FROM runs AS r
       WHERE (r.kind = 'completion' OR r.chat_session_id IS NOT NULL) = ${interactive}
         AND r.status IN ('queued', 'running')`;
   const [health] = run.ai_runtime_key
      ? await sql`
           SELECT last_failure_message, retry_after FROM ai_runtime_health
            WHERE workspace_id = ${run.workspace_id as string} AND runtime_key = ${run.ai_runtime_key as string}
              AND state = 'tripped'`
      : [];
   return {
      queued: true,
      position: Number(counts?.ahead ?? 0) + 1,
      running: Number(counts?.running ?? 0),
      paused: health
         ? {
              reason: (health.last_failure_message as string | null) ?? null,
              retryAfter: health.retry_after ? new Date(health.retry_after as string).toISOString() : null,
           }
         : null,
   };
}
