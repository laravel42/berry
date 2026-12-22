import type { Sql } from '../db/pool.ts';

/**
 * A circuit breaker per (workspace, AI runtime). See migration 268.
 *
 * A run's end is counted against its runtime when the runtime caused it: the
 * CLI or provider refused, crashed, could not reach Berry's tools, or ran
 * without making progress. A task-level stop (a limit the agent reached, a
 * repository Berry could not check out), a cancellation, or Berry's own
 * restart says nothing about the runtime and is not counted.
 */

/** Failures in a row, across tasks, that trip the breaker. */
export const TRIP_AFTER = 3;
/** The first pause; each failed probe after it doubles, up to the cap. */
export const FIRST_COOLDOWN_SECONDS = 10 * 60;
export const MAX_COOLDOWN_SECONDS = 2 * 60 * 60;

/**
 * Failure codes the runtime itself is responsible for. Anything not listed
 * is neutral: it neither trips nor closes the breaker.
 */
const RUNTIME_FAULTS: ReadonlySet<string> = new Set([
   'RUNTIME_ERROR',
   'RUNTIME_PROTOCOL',
   'RUNTIME_NOT_INSTALLED',
   'RUNTIME_TIMEOUT',
   'RUN_NO_PROGRESS',
   'RUN_NO_TOOL_USE',
   'AUTH_REQUIRED',
   'AUTH_EXPIRED',
   'MODEL_UNAVAILABLE',
   'AI_RUNTIME_INCOMPATIBLE',
   'AI_RUNTIME_UNAVAILABLE',
   'AI_RUNTIME_AUTH_REQUIRED',
   'AI_RUNTIME_AUTH_EXPIRED',
   'NETWORK_ERROR',
   'AI_RUNTIME_KEYRING_LOCKED',
]);

/**
 * Failures that pause the runtime at once instead of after TRIP_AFTER in a
 * row, for a short first pause: nothing on the runtime can work until a
 * person acts (unlocks the keyring), and the next probe after the pause shows
 * whether they did.
 */
const TRIP_AT_ONCE: ReadonlySet<string> = new Set(['AI_RUNTIME_KEYRING_LOCKED']);
/** The first pause for a failure that trips at once: long enough to unlock, short enough not to wait. */
export const AT_ONCE_COOLDOWN_SECONDS = 2 * 60;

export function isRuntimeFault(code: string): boolean {
   return RUNTIME_FAULTS.has(code);
}

/** The pause after a breaker trips for the `n`th time in a row. */
export function cooldownAfter(previousSeconds: number): number {
   if (previousSeconds <= 0) return FIRST_COOLDOWN_SECONDS;
   return Math.min(previousSeconds * 2, MAX_COOLDOWN_SECONDS);
}

export type RunOutcome = { kind: 'succeeded' } | { kind: 'failed'; code: string; message: string };

/**
 * Counts one run's end against its runtime, in the transaction that records
 * it. Runs without an AI runtime (Berry's own image) are not counted.
 */
export async function recordRuntimeOutcome(tx: Sql, runId: string, outcome: RunOutcome, now: string): Promise<void> {
   const [run] = await tx`
      SELECT workspace_id, ai_runtime_key FROM runs WHERE id = ${runId}`;
   const workspaceId = run?.workspace_id as string | undefined;
   const runtimeKey = run?.ai_runtime_key as string | null | undefined;
   if (!workspaceId || !runtimeKey) return;

   if (outcome.kind === 'succeeded') {
      await tx`
         UPDATE ai_runtime_health
            SET state = 'healthy', consecutive_failures = 0, tripped_at = NULL,
                retry_after = NULL, cooldown_seconds = 0, updated_at = ${now}
          WHERE workspace_id = ${workspaceId} AND runtime_key = ${runtimeKey}
            AND (state <> 'healthy' OR consecutive_failures <> 0)`;
      return;
   }
   if (!isRuntimeFault(outcome.code)) return;

   const message = outcome.message.slice(0, 2000);
   const [row] = await tx`
      INSERT INTO ai_runtime_health
         (workspace_id, runtime_key, consecutive_failures, last_failure_code, last_failure_message, last_failure_at, updated_at)
      VALUES (${workspaceId}, ${runtimeKey}, 1, ${outcome.code}, ${message}, ${now}, ${now})
      ON CONFLICT (workspace_id, runtime_key) DO UPDATE
         SET consecutive_failures = ai_runtime_health.consecutive_failures + 1,
             last_failure_code = EXCLUDED.last_failure_code,
             last_failure_message = EXCLUDED.last_failure_message,
             last_failure_at = EXCLUDED.last_failure_at,
             updated_at = EXCLUDED.updated_at
      RETURNING state, consecutive_failures, cooldown_seconds`;
   const failures = Number(row?.consecutive_failures ?? 0);
   const tripped = row?.state === 'tripped';
   // A tripped runtime whose probe run failed pauses again, for longer. A
   // healthy one trips on the third failure in a row.
   if (tripped || failures >= TRIP_AFTER) {
      await tripRuntime(tx, workspaceId, runtimeKey, Number(row?.cooldown_seconds ?? 0), now);
   } else if (TRIP_AT_ONCE.has(outcome.code)) {
      await tripRuntime(tx, workspaceId, runtimeKey, Number(row?.cooldown_seconds ?? 0), now, AT_ONCE_COOLDOWN_SECONDS);
   }
}

export async function tripRuntime(
   tx: Sql,
   workspaceId: string,
   runtimeKey: string,
   previousCooldown: number,
   now: string,
   firstCooldown?: number
): Promise<void> {
   const cooldown = previousCooldown <= 0 && firstCooldown !== undefined ? firstCooldown : cooldownAfter(previousCooldown);
   await tx`
      INSERT INTO ai_runtime_health (workspace_id, runtime_key, state, tripped_at, retry_after, cooldown_seconds, updated_at)
      VALUES (${workspaceId}, ${runtimeKey}, 'tripped', ${now}, ${now}::timestamptz + make_interval(secs => ${cooldown}), ${cooldown}, ${now})
      ON CONFLICT (workspace_id, runtime_key) DO UPDATE
         SET state = 'tripped',
             tripped_at = COALESCE(ai_runtime_health.tripped_at, EXCLUDED.tripped_at),
             retry_after = EXCLUDED.retry_after,
             cooldown_seconds = EXCLUDED.cooldown_seconds,
             updated_at = EXCLUDED.updated_at`;
}

/** Closes the breaker: a person reconnected the runtime, or its doctor probe passed. */
export async function resetRuntimeHealth(sql: Sql, workspaceId: string, runtimeKey: string): Promise<void> {
   await sql`
      UPDATE ai_runtime_health
         SET state = 'healthy', consecutive_failures = 0, tripped_at = NULL,
             retry_after = NULL, cooldown_seconds = 0, updated_at = now()
       WHERE workspace_id = ${workspaceId} AND runtime_key = ${runtimeKey}`;
}

/**
 * The dispatcher's claim filter: a run whose runtime is paused waits. `alias`
 * is the runs table alias in the claim query.
 */
export function pausedRuntimeFilter(sql: Sql, alias: string) {
   // Paused until `retry_after`; after it, one run at a time goes through as
   // the probe, and the rest wait for its outcome.
   return sql`
      AND NOT EXISTS (
         SELECT 1 FROM ai_runtime_health AS health
          WHERE health.workspace_id = ${sql(alias)}.workspace_id
            AND health.runtime_key = ${sql(alias)}.ai_runtime_key
            AND health.state = 'tripped'
            AND (health.retry_after > now()
                 OR EXISTS (SELECT 1 FROM runs AS probe
                             WHERE probe.workspace_id = health.workspace_id
                               AND probe.ai_runtime_key = health.runtime_key
                               AND probe.status = 'running')))`;
}

export interface RuntimeHealth {
   runtimeKey: string;
   state: 'healthy' | 'tripped';
   consecutiveFailures: number;
   lastFailure: { code: string; message: string; at: string } | null;
   retryAfter: string | null;
   version: string | null;
   doctor: { status: 'passed' | 'failed'; message: string | null; checkedAt: string } | null;
}

/** Every runtime of a workspace that has a record, for the AI runtimes API. */
export async function listRuntimeHealth(sql: Sql, workspaceId: string): Promise<RuntimeHealth[]> {
   const rows = await sql`
      SELECT runtime_key, state, consecutive_failures, last_failure_code, last_failure_message, last_failure_at,
             retry_after, version, doctor_status, doctor_message, doctor_checked_at
        FROM ai_runtime_health WHERE workspace_id = ${workspaceId}
       ORDER BY runtime_key`;
   return rows.map((row) => ({
      runtimeKey: row.runtime_key as string,
      state: row.state as 'healthy' | 'tripped',
      consecutiveFailures: Number(row.consecutive_failures),
      lastFailure: row.last_failure_code
         ? {
              code: row.last_failure_code as string,
              message: (row.last_failure_message as string | null) ?? '',
              at: new Date(row.last_failure_at as string).toISOString(),
           }
         : null,
      retryAfter: row.retry_after ? new Date(row.retry_after as string).toISOString() : null,
      version: (row.version as string | null) ?? null,
      doctor: row.doctor_status
         ? {
              status: row.doctor_status as 'passed' | 'failed',
              message: (row.doctor_message as string | null) ?? null,
              checkedAt: new Date(row.doctor_checked_at as string).toISOString(),
           }
         : null,
   }));
}

/** Records a doctor probe: the CLI version it ran, and whether it passed. A failure trips the breaker. */
export async function recordDoctorResult(
   sql: Sql,
   input: { workspaceId: string; runtimeKey: string; passed: boolean; message: string | null; version: string | null }
): Promise<void> {
   const now = new Date().toISOString();
   await sql.begin(async (transaction) => {
      const tx = transaction as unknown as Sql;
      const [row] = await tx`
         INSERT INTO ai_runtime_health (workspace_id, runtime_key, version, doctor_status, doctor_message, doctor_checked_at, updated_at)
         VALUES (${input.workspaceId}, ${input.runtimeKey}, ${input.version}, ${input.passed ? 'passed' : 'failed'},
                 ${input.message?.slice(0, 2000) ?? null}, ${now}, ${now})
         ON CONFLICT (workspace_id, runtime_key) DO UPDATE
            SET version = COALESCE(EXCLUDED.version, ai_runtime_health.version),
                doctor_status = EXCLUDED.doctor_status,
                doctor_message = EXCLUDED.doctor_message,
                doctor_checked_at = EXCLUDED.doctor_checked_at,
                updated_at = EXCLUDED.updated_at
         RETURNING cooldown_seconds`;
      if (input.passed) {
         await tx`
            UPDATE ai_runtime_health
               SET state = 'healthy', consecutive_failures = 0, tripped_at = NULL, retry_after = NULL, cooldown_seconds = 0
             WHERE workspace_id = ${input.workspaceId} AND runtime_key = ${input.runtimeKey}`;
      } else {
         await tripRuntime(tx, input.workspaceId, input.runtimeKey, Number(row?.cooldown_seconds ?? 0), now);
         await tx`
            UPDATE ai_runtime_health
               SET last_failure_code = 'DOCTOR_FAILED', last_failure_message = ${input.message?.slice(0, 2000) ?? null},
                   last_failure_at = ${now}
             WHERE workspace_id = ${input.workspaceId} AND runtime_key = ${input.runtimeKey}`;
      }
   });
}
