import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordRunLearning, summarizeRunEvents, type RunEventRow } from './learning.ts';

const ev = (sequence: number, occurredAt: string, type: string, payload: unknown = {}): RunEventRow => ({
   sequence,
   occurred_at: occurredAt,
   type,
   payload,
});

test('summarizeRunEvents measures commands, the worst silent gap, and hidden reasoning', () => {
   const events: RunEventRow[] = [
      ev(1, '2026-12-19T04:00:00Z', 'run.started'),
      ev(2, '2026-12-19T04:00:01Z', 'run.thinking', { chars: 500 }),
      ev(3, '2026-12-19T04:00:01Z', 'run.command.started', { commandId: 'c1', command: 'bun install' }),
      ev(4, '2026-12-19T04:00:11Z', 'run.command.completed', { commandId: 'c1', exitCode: 0, durationMs: 10_000 }),
      ev(5, '2026-12-19T04:00:11Z', 'run.thinking', { chars: 200 }),
      // A four-minute silent stretch: the run's worst stall.
      ev(6, '2026-12-19T04:04:11Z', 'run.output.delta', { text: 'finally' }),
      ev(7, '2026-12-19T04:04:12Z', 'run.command.started', { commandId: 'c2', command: 'cat x' }),
      ev(8, '2026-12-19T04:04:12Z', 'run.command.completed', { commandId: 'c2', exitCode: 0, durationMs: 7 }),
   ];
   const summary = summarizeRunEvents(events);
   assert.equal(summary.events, 8);
   assert.equal(summary.commands, 2);
   assert.equal(summary.commandMs, 10_007);
   assert.equal(summary.slowestCommandMs, 10_000);
   assert.equal(summary.maxGapSeconds, 240);
   assert.equal(summary.thinkingChars, 700);
});

test('summarizeRunEvents on an empty log is all zeros', () => {
   assert.deepEqual(summarizeRunEvents([]), { events: 0, commands: 0, commandMs: 0, slowestCommandMs: 0, maxGapSeconds: 0, thinkingChars: 0 });
});

test('recordRunLearning folds a finished run into the per-model stats', async (t) => {
   const url = process.env.BERRY_TEST_DATABASE_URL;
   if (!url) return t.skip('BERRY_TEST_DATABASE_URL is not set');
   const { openDatabase } = await import('../db/pool.ts');
   const sql = openDatabase({ url });
   t.after(() => sql.end());
   await sql.begin(async (tx) => {
      const runId = '11111111-1111-4111-8111-999999999999';
      await tx`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES (${'11111111-1111-4111-8111-999999999998'}, 't', 't-learning', now(), now()) ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO runs (id, workspace_id, issue_id, board_id, agent_id, kind, source, status, total_tokens, ai_model_id, ai_runtime_key, created_at, started_at)
         SELECT ${runId}, ${'11111111-1111-4111-8111-999999999998'}, NULL, NULL, NULL, 'agent', 'assignment', 'succeeded', 1234, 'mistral-5-0-flash', 'vibe', now(), now()
         WHERE NOT EXISTS (SELECT 1 FROM runs WHERE id = ${runId})`;
      await tx`INSERT INTO run_events (id, run_id, sequence, occurred_at, type, payload) VALUES
         (${'11111111-1111-4111-8111-999999999991'}, ${runId}, 1, now(), 'run.started', '{}'),
         (${'11111111-1111-4111-8111-999999999992'}, ${runId}, 2, now() + interval '300 seconds', 'run.output.delta', '{"text":"late"}')`;
      await recordRunLearning(tx as never, runId, new Date().toISOString());
      const [row] = await tx`SELECT runs, total_tokens, max_gap_seconds, model FROM run_model_stats WHERE workspace_id = ${'11111111-1111-4111-8111-999999999998'}`;
      assert.ok(row);
      assert.equal(row.runs, 1);
      assert.equal(Number(row.total_tokens), 1234);
      assert.equal(row.max_gap_seconds, 300);
      assert.equal(row.model, 'mistral-5-0-flash');
   });
});
