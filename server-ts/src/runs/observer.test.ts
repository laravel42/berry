import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunObserver, stalledRuns, type RunningRunRow } from './observer.ts';

const row = (id: string, lastEventAt: string | null, startedAt = '2026-12-19T04:00:00Z'): RunningRunRow => ({
   id, issue_id: 'i', workspace_id: 'w', requested_by: null, last_event_at: lastEventAt, started_at: startedAt,
});

test('stalledRuns flags only runs silent past the threshold', () => {
   const now = new Date('2026-12-19T04:10:00Z');
   const rows = [
      row('fresh', '2026-12-19T04:09:30Z'),       // 30s ago: fine
      row('stalled', '2026-12-19T04:04:00Z'),       // 6 min ago: stalled at 5 min
      row('never-emitted', null, '2026-12-19T04:00:00Z'), // started 10 min ago, no events
      row('just-started', null, '2026-12-19T04:09:59Z'),
   ];
   assert.deepEqual(stalledRuns(rows, now, 5 * 60_000).map((r) => r.id), ['stalled', 'never-emitted']);
});

test('the observer cancels a stalled run, queues a fresh restart, and logs the action', async (t) => {
   const url = process.env.BERRY_TEST_DATABASE_URL;
   if (!url) return t.skip('BERRY_TEST_DATABASE_URL is not set');
   const { openDatabase } = await import('../db/pool.ts');
   const sql = openDatabase({ url });
   t.after(() => sql.end());
   await sql.begin(async (tx) => {
      const ws = '11111111-1111-4111-8111-999999999997';
      const issue = '11111111-1111-4111-8111-999999999996';
      const agent = '11111111-1111-4111-8111-999999999995';
      const board = '11111111-1111-4111-8111-999999999994';
      await tx`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES (${ws}, 't', 't-observer', now(), now()) ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO boards (id, workspace_id, name, slug, columns, issue_counter, created_at, updated_at) VALUES (${board}, ${ws}, 'b', 'b', '[]', 0, now(), now()) ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO agents (id, workspace_id, name, role_key, created_at, updated_at) VALUES (${agent}, ${ws}, 'a', 'software-engineer', now(), now()) ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO issues (id, board_id, number, title, status, priority, created_by, created_at, updated_at) VALUES (${issue}, ${board}, 1, 't', 'in_progress', 'none', NULL, now(), now()) ON CONFLICT DO NOTHING`;
      const runId = '11111111-1111-4111-8111-999999999993';
      await tx`INSERT INTO runs (id, workspace_id, issue_id, board_id, agent_id, kind, source, status, dispatch_state, started_at, last_event_at, created_at)
         VALUES (${runId}, ${ws}, ${issue}, ${board}, ${agent}, 'agent', 'assignment', 'running', 'claimed', now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '10 minutes')
         ON CONFLICT DO NOTHING`;
      const cancelled: string[] = [];
      const observer = new RunObserver({
         sql: tx as never,
         markCancelled: async (id) => { cancelled.push(id); await tx`UPDATE runs SET status = 'cancelled', dispatch_state = 'cancelled', completed_at = now() WHERE id = ${id}`; },
         silentMs: 5 * 60_000,
         now: () => new Date(),
      });
      await observer.tick();
      assert.deepEqual(cancelled, [runId], 'the stalled run was cancelled');
      const [action] = await tx`SELECT kind, run_id FROM learning_actions WHERE run_id = ${runId}`;
      assert.equal(action?.kind, 'stall_auto_restart');
      const [retry] = await tx`SELECT origin FROM runs WHERE issue_id = ${issue} AND id <> ${runId} ORDER BY created_at DESC LIMIT 1`;
      assert.deepEqual(retry?.origin, { runId, fresh: true }, 'the restart starts fresh, without the stalled transcript');
   });
});
