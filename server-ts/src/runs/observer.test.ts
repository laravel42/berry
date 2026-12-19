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

test('silence before the observer started watching is not counted', () => {
   const started = new Date('2026-12-19T04:08:00Z');
   const rows = [row('silent-across-a-restart', '2026-12-19T03:50:00Z')];
   // Two minutes after the server came back: not yet silent for five.
   assert.deepEqual(stalledRuns(rows, new Date('2026-12-19T04:10:00Z'), 5 * 60_000, started), []);
   // Five minutes of silence the observer itself saw.
   assert.deepEqual(stalledRuns(rows, new Date('2026-12-19T04:13:01Z'), 5 * 60_000, started).map((r) => r.id), ['silent-across-a-restart']);
});

const url = process.env.BERRY_TEST_DATABASE_URL;

test('the observer restarts a silent companion run, leaves other runs to the dispatcher, and logs what it did', { skip: url ? false : 'BERRY_TEST_DATABASE_URL is not set' }, async (t) => {
   const { randomUUID } = await import('node:crypto');
   const { openDatabase, closeDatabase } = await import('../db/pool.ts');
   const { seedFixture, cleanupFixture, createIssue } = await import('../runtime/test-fixture.ts');
   const sql = openDatabase({ url: url! });
   const fixture = await seedFixture(sql, 'observer', { aiRuntime: false });
   t.after(async () => {
      await sql`DELETE FROM learning_actions WHERE workspace_id = ${fixture.workspaceId}`;
      await sql`DELETE FROM ai_runtime_connections WHERE workspace_id = ${fixture.workspaceId}`;
      await cleanupFixture(sql, fixture);
      await closeDatabase(sql);
   });
   const companion = randomUUID();
   const hosted = randomUUID();
   await sql`
      INSERT INTO ai_runtime_connections (id, workspace_id, user_id, runtime_key, auth_method, status, metadata) VALUES
         (${companion}, ${fixture.workspaceId}, ${fixture.userId}, 'codex', 'codex_cli', 'connected', ${sql.json({ companionId: randomUUID() } as never)}),
         (${hosted}, ${fixture.workspaceId}, ${fixture.userId}, 'claude', 'workstation', 'connected', '{}'::jsonb)`;
   const running = async (connectionId: string, requestedBy: string | null) => {
      const issueId = await createIssue(sql, fixture);
      await sql`UPDATE issues SET status = 'in_progress', assignee_type = 'agent', assignee_id = ${fixture.agentId} WHERE id = ${issueId}`;
      const runId = randomUUID();
      await sql`
         INSERT INTO runs (id, workspace_id, issue_id, board_id, agent_id, kind, source, status, dispatch_state, started_at, last_event_at,
                           ai_runtime_key, ai_model_id, ai_runtime_connection_id, ai_runtime_user_id, requested_by)
         VALUES (${runId}, ${fixture.workspaceId}, ${issueId}, ${fixture.boardId}, ${fixture.agentId}, 'agent', 'assignment', 'running', 'streaming',
                 now() - interval '30 minutes', now() - interval '20 minutes', 'codex', 'gpt-5', ${connectionId}, ${fixture.userId}, ${requestedBy})`;
      await sql`UPDATE issues SET active_run_id = ${runId} WHERE id = ${issueId}`;
      return { runId, issueId };
   };
   const silentCompanion = await running(companion, null);
   const silentHosted = await running(hosted, fixture.userId);

   let clock = new Date();
   const cancelled: string[] = [];
   const observer = new RunObserver({
      sql,
      markCancelled: async (id) => {
         cancelled.push(id);
         await sql`UPDATE runs SET status = 'cancelled', dispatch_state = 'cancelled', completed_at = now() WHERE id = ${id}`;
         await sql`UPDATE issues SET active_run_id = NULL WHERE active_run_id = ${id}`;
      },
      silentMs: 5 * 60_000,
      now: () => clock,
   });
   // Just started: silence from before it was watching does not count.
   await observer.tick();
   assert.equal(cancelled.length, 0);
   clock = new Date(clock.getTime() + 6 * 60_000);
   await observer.tick();
   // Only the companion run: the dispatcher's sweep owns the other.
   assert.ok(!cancelled.includes(silentHosted.runId));
   assert.deepEqual(cancelled, [silentCompanion.runId]);
   const actions = await sql`SELECT kind FROM learning_actions WHERE run_id = ${silentCompanion.runId} ORDER BY created_at`;
   assert.equal(actions[0]?.kind, 'stall_auto_restart');
   // Nobody asked for it, and it still restarts rather than failing on an empty requester.
   const [restart] = await sql`SELECT origin, requested_by FROM runs WHERE issue_id = ${silentCompanion.issueId} AND id <> ${silentCompanion.runId}`;
   assert.ok(restart, 'a restart was queued');
   assert.equal(restart?.requested_by, null);
});
