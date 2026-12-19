// db-only: every test here needs BERRY_TEST_DATABASE_URL; scripts/test.ts leaves this file out without one.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { personalTokenResolver } from '../auth/credentials.ts';
import { SessionService } from '../auth/sessions.ts';
import { issueTestToken } from '../auth/test-credentials.ts';
import { closeDatabase, openDatabase, type Sql } from '../db/pool.ts';
import { createApp, type BerryApp } from '../http/app.ts';
import { Registry } from '../http/registry.ts';
import { cleanupUsageWorld, seedUsageWorld, type UsageWorld } from '../usage/test-fixtures.ts';
import { learningMounts } from './learning.ts';

/**
 * What Berry learned, read through the real app: this workspace's models and
 * lessons, whether runs are given a lesson, a person switching one off, and
 * another workspace's lessons out of reach.
 */

const url = process.env.BERRY_TEST_DATABASE_URL;

describe('learning mount', { skip: url ? false : 'BERRY_TEST_DATABASE_URL is not set' }, () => {
   let sql: Sql;
   let app: BerryApp;
   let token = '';
   let mine: UsageWorld;
   let theirs: UsageWorld;

   before(async () => {
      sql = openDatabase({ url: url! });
      const sessions = new SessionService({ sql, auth: null, bearer: [personalTokenResolver(sql)] });
      const registry = new Registry();
      registry.registerAll(learningMounts({ sessions, sql }));
      app = createApp(registry);
      mine = await seedUsageWorld(sql, 'learning');
      theirs = await seedUsageWorld(sql, 'learning-other');
      token = await issueTestToken(sql, mine.userId);
      await sql`
         INSERT INTO run_model_stats (workspace_id, model, runtime_key, runs, succeeded, failed, total_tokens, total_duration_ms, input_tokens, cache_read_tokens)
         VALUES (${mine.workspaceId}, 'mistral-5-0-flash', 'mistral', 4, 3, 1, 4000, 400000, 3800000, 0)`;
      await sql`
         INSERT INTO repository_lessons (workspace_id, repository, kind, lesson, hits) VALUES
            (${mine.workspaceId}, 'acme/app', 'piped_output', 'Run commands unpiped.', 3),
            (${mine.workspaceId}, 'acme/app', 'slow_command', 'Run only what you changed.', 1),
            (${theirs.workspaceId}, 'other/app', 'database_hunt', 'Theirs.', 5)`;
   });

   after(async () => {
      for (const world of [mine, theirs]) {
         if (!world?.workspaceId) continue;
         await sql`DELETE FROM repository_lessons WHERE workspace_id = ${world.workspaceId}`;
         await sql`DELETE FROM run_model_stats WHERE workspace_id = ${world.workspaceId}`;
      }
      await cleanupUsageWorld(sql, mine);
      await cleanupUsageWorld(sql, theirs);
      await closeDatabase(sql);
   });

   const call = (path: string, init: RequestInit = {}) =>
      app.request(path, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });

   test('models carry outcomes and averages; lessons say whether runs are given them', async () => {
      const response = await call(`/api/v1/learning/${mine.workspaceId}`);
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
         models: Array<{ model: string; successRate: number; averageTokens: number; averageDurationMs: number }>;
         lessons: Array<{ kind: string; givenToRuns: boolean; repository: string }>;
      };
      assert.equal(body.models[0]?.model, 'mistral-5-0-flash');
      assert.equal(body.models[0]?.successRate, 0.75);
      assert.equal(body.models[0]?.averageTokens, 1000);
      assert.equal(body.models[0]?.averageDurationMs, 100000);
      // Nothing served from a cache across 3.8M input tokens: flagged.
      assert.equal((body.models[0] as unknown as { notCaching: boolean }).notCaching, true);
      const byKind = Object.fromEntries(body.lessons.map((lesson) => [lesson.kind, lesson]));
      assert.equal(byKind.piped_output?.givenToRuns, true);
      // Seen once: kept, not yet told to runs.
      assert.equal(byKind.slow_command?.givenToRuns, false);
      // Another workspace's lesson never appears.
      assert.ok(body.lessons.every((lesson) => lesson.repository === 'acme/app'));
   });

   test('a person switches a lesson off and back on; an unknown one is a 404', async () => {
      const off = await call(`/api/v1/learning/${mine.workspaceId}/lessons`, {
         method: 'PATCH',
         body: JSON.stringify({ repository: 'acme/app', kind: 'piped_output', dismissed: true }),
      });
      assert.equal(off.status, 200);
      const [row] = await sql`SELECT dismissed_at FROM repository_lessons WHERE workspace_id = ${mine.workspaceId} AND kind = 'piped_output'`;
      assert.notEqual(row?.dismissed_at, null);
      const on = await call(`/api/v1/learning/${mine.workspaceId}/lessons`, {
         method: 'PATCH',
         body: JSON.stringify({ repository: 'acme/app', kind: 'piped_output', dismissed: false }),
      });
      assert.equal(on.status, 200);
      const missing = await call(`/api/v1/learning/${mine.workspaceId}/lessons`, {
         method: 'PATCH',
         body: JSON.stringify({ repository: 'other/app', kind: 'database_hunt', dismissed: true }),
      });
      assert.equal(missing.status, 404);
   });

   test('another workspace reads as missing', async () => {
      assert.equal((await call(`/api/v1/learning/${theirs.workspaceId}`)).status, 404);
   });
});
