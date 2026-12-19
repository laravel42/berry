import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { FIRST_COOLDOWN_SECONDS, MAX_COOLDOWN_SECONDS, cooldownAfter, isRuntimeFault } from './runtime-health.ts';

describe('runtime health rules', () => {
   test('faults of the runtime count; the task’s own stops and Berry’s restarts do not', () => {
      for (const code of ['RUNTIME_ERROR', 'RUNTIME_PROTOCOL', 'AUTH_EXPIRED', 'RUN_NO_PROGRESS', 'RUN_NO_TOOL_USE']) {
         assert.equal(isRuntimeFault(code), true, code);
      }
      for (const code of ['DISPATCH_ABANDONED', 'RUN_CANCELLED', 'RUNTIME_CANCELLED', 'RUNTIME_LIMIT_REACHED', 'TASK_PREPARATION_FAILED']) {
         assert.equal(isRuntimeFault(code), false, code);
      }
   });

   test('each pause in a row is twice as long, up to the cap', () => {
      assert.equal(cooldownAfter(0), FIRST_COOLDOWN_SECONDS);
      assert.equal(cooldownAfter(FIRST_COOLDOWN_SECONDS), FIRST_COOLDOWN_SECONDS * 2);
      assert.equal(cooldownAfter(MAX_COOLDOWN_SECONDS), MAX_COOLDOWN_SECONDS);
   });
});

const url = process.env.BERRY_TEST_DATABASE_URL;

test('a locked keyring pauses the runtime at the first failure, for a short first pause', { skip: url ? false : 'BERRY_TEST_DATABASE_URL is not set' }, async (t) => {
   const { randomUUID } = await import('node:crypto');
   const { openDatabase, closeDatabase } = await import('../db/pool.ts');
   const { seedFixture, cleanupFixture, createIssue } = await import('../runtime/test-fixture.ts');
   const { recordRuntimeOutcome, AT_ONCE_COOLDOWN_SECONDS } = await import('./runtime-health.ts');
   const sql = openDatabase({ url: url! });
   const fixture = await seedFixture(sql, 'keyring');
   t.after(async () => {
      await sql`DELETE FROM ai_runtime_health WHERE workspace_id = ${fixture.workspaceId}`;
      await cleanupFixture(sql, fixture);
      await closeDatabase(sql);
   });
   const runId = randomUUID();
   const issueId = await createIssue(sql, fixture);
   await sql`
      INSERT INTO runs (id, workspace_id, issue_id, board_id, agent_id, kind, source, status, ai_runtime_key, ai_model_id,
                        started_at, completed_at, failure_code, failure_message, failure_retryable)
      VALUES (${runId}, ${fixture.workspaceId}, ${issueId}, ${fixture.boardId}, ${fixture.agentId}, 'agent', 'assignment', 'failed',
              'mistral', 'mistral-large-4-0', now(), now(), 'AI_RUNTIME_KEYRING_LOCKED', 'keyring locked', false)`;
   const now = new Date().toISOString();
   await sql.begin(async (tx) => {
      await recordRuntimeOutcome(tx as never, runId, { kind: 'failed', code: 'AI_RUNTIME_KEYRING_LOCKED', message: 'The OS keyring has not answered' }, now);
   });
   const [health] = await sql`SELECT state, cooldown_seconds, consecutive_failures FROM ai_runtime_health WHERE workspace_id = ${fixture.workspaceId} AND runtime_key = 'mistral'`;
   assert.equal(health?.state, 'tripped');
   assert.equal(health?.consecutive_failures, 1);
   assert.equal(health?.cooldown_seconds, AT_ONCE_COOLDOWN_SECONDS);
});
