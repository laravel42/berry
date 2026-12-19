import type { Sql } from '../db/pool.ts';

/**
 * What a run's own event log says about how it went, learned in real time.
 *
 * Every run already writes its ledger to `run_events`; this turns a finished
 * run's log into one aggregate row per (workspace, model, runtime), so the
 * next run on the same model starts knowing what the last one paid: how long
 * its longest silent stretch was, how slow its commands were, how many
 * tokens it burned. The stall itself is caught live by the dispatcher's
 * sweep (`SILENT_MS`); this is the learning that outlives the run.
 */

export interface RunEventRow {
   sequence: number;
   occurred_at: string;
   type: string;
   payload: unknown;
}

export interface RunSummary {
   events: number;
   commands: number;
   /** Total milliseconds spent inside commands. */
   commandMs: number;
   slowestCommandMs: number;
   /** Longest gap between any two events, in seconds: the run's worst stall. */
   maxGapSeconds: number;
   /** Hidden-reasoning characters: the share of output a person never saw. */
   thinkingChars: number;
}

function secondsBetween(a: string, b: string): number {
   const ms = new Date(b).getTime() - new Date(a).getTime();
   return ms > 0 ? ms / 1000 : 0;
}

/** The shape of one run's log: sizes, durations, and the worst silent gap. Pure, so it is testable without a database. */
export function summarizeRunEvents(events: readonly RunEventRow[]): RunSummary {
   const ordered = [...events].sort((a, b) => a.sequence - b.sequence);
   let commands = 0;
   let commandMs = 0;
   let slowestCommandMs = 0;
   let thinkingChars = 0;
   let maxGapSeconds = 0;
   const started = new Map<string, { at: string; command: string }>();
   let previousAt: string | null = null;
   for (const event of ordered) {
      if (previousAt !== null) maxGapSeconds = Math.max(maxGapSeconds, secondsBetween(previousAt, event.occurred_at));
      previousAt = event.occurred_at;
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      if (event.type === 'run.thinking' && typeof payload.chars === 'number') thinkingChars += payload.chars;
      if (event.type === 'run.command.started' && typeof payload.commandId === 'string') {
         started.set(payload.commandId, { at: event.occurred_at, command: String(payload.command ?? '') });
      }
      if (event.type === 'run.command.completed' && typeof payload.commandId === 'string') {
         const open = started.get(payload.commandId);
         if (open && typeof payload.durationMs === 'number') {
            commands += 1;
            commandMs += payload.durationMs;
            slowestCommandMs = Math.max(slowestCommandMs, payload.durationMs);
         }
      }
   }
   return {
      events: ordered.length,
      commands,
      commandMs,
      slowestCommandMs,
      maxGapSeconds,
      thinkingChars,
   };
}

/**
 * Folds one finished run into the per-model stats. Best effort: a learning
 * row must never fail the run it describes.
 */
export async function recordRunLearning(tx: Sql, runId: string, now: string): Promise<void> {
   const [run] = await tx`
      SELECT workspace_id, ai_model_id, ai_runtime_key, total_tokens, status FROM runs WHERE id = ${runId}`;
   if (!run) return;
   const events = await tx`
      SELECT sequence, occurred_at, type, payload FROM run_events
       WHERE run_id = ${runId} ORDER BY sequence`;
   const summary = summarizeRunEvents(events as unknown as RunEventRow[]);
   await tx`
      INSERT INTO run_model_stats (workspace_id, model, runtime_key, runs, total_tokens, max_gap_seconds, total_command_ms, thinking_chars, updated_at)
      VALUES (${run.workspace_id as string}, ${((run.ai_model_id as string | null) ?? '')}, ${((run.ai_runtime_key as string | null) ?? '')},
              1, ${Number(run.total_tokens ?? 0)}, ${Math.round(summary.maxGapSeconds)}, ${summary.commandMs}, ${summary.thinkingChars}, ${now})
      ON CONFLICT (workspace_id, model, runtime_key) DO UPDATE SET
         runs = run_model_stats.runs + 1,
         total_tokens = run_model_stats.total_tokens + ${Number(run.total_tokens ?? 0)},
         max_gap_seconds = GREATEST(run_model_stats.max_gap_seconds, ${Math.round(summary.maxGapSeconds)}),
         total_command_ms = run_model_stats.total_command_ms + ${summary.commandMs},
         thinking_chars = run_model_stats.thinking_chars + ${summary.thinkingChars},
         updated_at = ${now}`;
}
