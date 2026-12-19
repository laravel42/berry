import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { closeDatabase, openDatabase, type Sql } from '../db/pool.ts';
import { enqueueTask } from '../runs/queue.ts';
import {
   AiRuntimeRepository,
   AiRuntimeSelectionError,
   NATIVE_AI_RUNTIME,
   completionTiers,
   firstConnectedPlacement,
   modelOf,
   resolveAiRuntimeSelection,
   resolveCompletionRuntime,
   rotatedConnectedPlacement,
   rotatedTierModel,
} from './ai-runtimes.ts';
import type { AiRuntimeId } from './ai-runtime-catalog.ts';
import { cleanupFixture, createIssue, seedFixture, type Fixture } from './test-fixture.ts';

const url = process.env.BERRY_TEST_DATABASE_URL;

describe('personal AI runtime connections', { skip: url ? false : 'BERRY_TEST_DATABASE_URL is not set' }, () => {
   let sql: Sql;
   let fixture: Fixture | null = null;
   let repository: AiRuntimeRepository;
   const extraUsers: string[] = [];

   before(async () => {
      sql = openDatabase({ url: url as string });
      fixture = await seedFixture(sql, 'ai-runtime');
      repository = new AiRuntimeRepository(sql);
   });

   after(async () => {
      if (!sql) return;
      for (const userId of extraUsers) {
         await sql`DELETE FROM workspace_memberships WHERE user_id = ${userId}`;
         await sql`DELETE FROM users WHERE id = ${userId}`;
      }
      await cleanupFixture(sql, fixture);
      await closeDatabase(sql);
   });

   function current(): Fixture {
      if (!fixture) throw new Error('fixture not initialized');
      return fixture;
   }

   async function connect() {
      const world = current();
      return repository.connect({
         workspaceId: world.workspaceId,
         userId: world.userId,
         runtimeId: 'kiro',
         authMethod: 'kiro_cli',
         accountId: '42',
         accountName: 'berry-user',
         metadata: { models: [{ id: 'auto', name: 'Automatic' }] },
      });
   }

   test('preference resolution snapshots the requesting user connection', async () => {
      const world = current();
      const connection = await connect();
      await repository.savePreference(world.workspaceId, world.userId, {
         runtimeId: 'kiro',
         modelId: 'auto',
      });

      const selected = await resolveAiRuntimeSelection(sql, {
         workspaceId: world.workspaceId,
         userId: world.userId,
         overrideRuntimeId: null,
         overrideModelId: null,
      });
      assert.equal(selected.runtimeId, 'kiro');
      assert.equal(selected.modelId, 'auto');
      assert.equal(selected.connectionId, connection.connection.id);
      assert.equal(selected.userId, world.userId);
   });

   test('a connected runtime takes agent work when nobody set a preference', async () => {
      const world = current();
      const connection = await connect();
      await repository.savePreference(world.workspaceId, world.userId, { runtimeId: null, modelId: null });
      const selected = await resolveAiRuntimeSelection(sql, {
         workspaceId: world.workspaceId,
         userId: null,
         overrideRuntimeId: null,
         overrideModelId: null,
      });
      assert.equal(selected.runtimeId, 'kiro');
      assert.equal(selected.modelId, 'auto');
      assert.equal(selected.connectionId, connection.connection.id);
      assert.equal(selected.userId, world.userId);
   });

   test('one member cannot use another member subscription connection', async () => {
      const world = current();
      await connect();
      const userId = randomUUID();
      extraUsers.push(userId);
      await sql`
         INSERT INTO users (id, email, name)
         VALUES (${userId}, ${`other-${userId}@berry.test`}, 'Other member')`;
      await sql`
         INSERT INTO workspace_memberships (workspace_id, user_id, role)
         VALUES (${world.workspaceId}, ${userId}, 'member')`;

      await assert.rejects(
         resolveAiRuntimeSelection(sql, {
            workspaceId: world.workspaceId,
            userId,
            overrideRuntimeId: 'kiro',
            overrideModelId: 'auto',
         }),
         (error: unknown) =>
            error instanceof AiRuntimeSelectionError && error.code === 'AI_RUNTIME_NOT_CONNECTED'
      );
   });

   test('a tier placement beats a newer connection of another runtime', async () => {
      const world = current();
      await connect();
      await repository.connect({
         workspaceId: world.workspaceId,
         userId: world.userId,
         runtimeId: 'claude',
         authMethod: 'oauth',
         accountId: 'claude-account',
         accountName: 'Claude',
         metadata: { models: [{ id: 'sonnet', name: 'Sonnet' }] },
      });
      await repository.saveTierModels(world.workspaceId, world.userId, {
         berry_max: ['kiro/auto'],
         berry_xhigh: [],
         berry_high: [],
         berry_mid: [],
         berry_low: [],
      });
      await sql`UPDATE agents SET model_tier = 'berry_max' WHERE id = ${world.agentId}`;
      try {
         const selected = await resolveAiRuntimeSelection(sql, {
            workspaceId: world.workspaceId,
            userId: world.userId,
            overrideRuntimeId: null,
            overrideModelId: null,
            berryAgentId: world.agentId,
         });
         assert.equal(selected.runtimeId, 'kiro');
         assert.equal(selected.modelId, 'auto');
      } finally {
         await sql`UPDATE agents SET model_tier = NULL WHERE id = ${world.agentId}`;
         await sql`DELETE FROM workspace_tier_models WHERE workspace_id = ${world.workspaceId}`;
      }
   });

   test('a task a reviewer sent back runs on the tier’s next model', async () => {
      const world = current();
      await connect();
      await repository.savePreference(world.workspaceId, world.userId, { runtimeId: null, modelId: null });
      await repository.saveTierModels(world.workspaceId, world.userId, {
         berry_max: ['kiro/first', 'kiro/second'],
         berry_xhigh: [],
         berry_high: [],
         berry_mid: [],
         berry_low: [],
      });
      await sql`UPDATE agents SET model_tier = 'berry_max' WHERE id = ${world.agentId}`;
      const issueId = await createIssue(sql, world, 'Rejected task');
      const select = () =>
         resolveAiRuntimeSelection(sql, {
            workspaceId: world.workspaceId,
            userId: world.userId,
            issueId,
            overrideRuntimeId: null,
            overrideModelId: null,
            berryAgentId: world.agentId,
         });
      try {
         assert.equal((await select()).modelId, 'first');
         await sql`UPDATE issues SET review_rejections = 1 WHERE id = ${issueId}`;
         assert.equal((await select()).modelId, 'second');
         await sql`UPDATE issues SET review_rejections = 2 WHERE id = ${issueId}`;
         assert.equal((await select()).modelId, 'first');
      } finally {
         await sql`UPDATE agents SET model_tier = NULL WHERE id = ${world.agentId}`;
         await sql`DELETE FROM workspace_tier_models WHERE workspace_id = ${world.workspaceId}`;
      }
   });

   test('a light completion runs on berry_low, and on the agent’s tier when berry_low is empty', async () => {
      const world = current();
      await connect();
      await sql`UPDATE agents SET model_tier = 'berry_max' WHERE id = ${world.agentId}`;
      const tiers = (low: string[]) => ({ berry_max: ['kiro/big'], berry_xhigh: [], berry_high: [], berry_mid: [], berry_low: low });
      try {
         await repository.saveTierModels(world.workspaceId, world.userId, tiers(['kiro/small']));
         const pick = (purpose: string) =>
            resolveCompletionRuntime(sql, { workspaceId: world.workspaceId, berryAgentId: world.agentId, userId: null, purpose });
         assert.equal((await pick('chat_title')).modelId, 'small');
         assert.equal((await pick('review_gate')).modelId, 'big');
         assert.equal((await pick('chat')).modelId, 'big');
         await repository.saveTierModels(world.workspaceId, world.userId, tiers([]));
         assert.equal((await pick('chat_title')).modelId, 'big');
      } finally {
         await sql`UPDATE agents SET model_tier = NULL WHERE id = ${world.agentId}`;
         await sql`DELETE FROM workspace_tier_models WHERE workspace_id = ${world.workspaceId}`;
      }
   });

   test('an explicit native override is refused', async () => {
      const world = current();
      await connect();
      await repository.savePreference(world.workspaceId, world.userId, {
         runtimeId: 'kiro',
         modelId: 'auto',
      });
      await assert.rejects(
         resolveAiRuntimeSelection(sql, {
            workspaceId: world.workspaceId,
            userId: world.userId,
            overrideRuntimeId: NATIVE_AI_RUNTIME,
            overrideModelId: null,
         }),
         (error: unknown) =>
            error instanceof AiRuntimeSelectionError && error.code === 'AI_RUNTIME_NOT_CONNECTED'
      );
   });

   test('disconnect returns active runs and clears the personal default', async () => {
      const world = current();
      const connection = await connect();
      await repository.savePreference(world.workspaceId, world.userId, {
         runtimeId: 'kiro',
         modelId: 'auto',
      });
      const issueId = await createIssue(sql, world, 'Personal runtime task');
      const queued = await enqueueTask(sql, {
         workspaceId: world.workspaceId,
         issueId,
         agentId: world.agentId,
         kind: 'agent',
         source: 'assignment',
         requestedBy: world.userId,
      });
      const [run] = await sql<Array<{ ai_runtime_connection_id: string | null }>>`
         SELECT ai_runtime_connection_id FROM runs WHERE id = ${queued.runId}`;
      assert.equal(run?.ai_runtime_connection_id, connection.connection.id);

      const result = await repository.disconnect(world.workspaceId, world.userId, 'kiro');
      assert.deepEqual(result.activeRunIds, [queued.runId]);
      assert.deepEqual(await repository.preference(world.workspaceId, world.userId), {
         runtimeId: null,
         modelId: null,
      });
   });

   test('a runtime outside the catalog cannot be connected as if it worked', async () => {
      // Every catalogued runtime, Cursor included, now runs; what is not in the
      // catalog has no adapter, and connecting it is refused before any row is written.
      const world = current();
      await assert.rejects(
         repository.connect({
            workspaceId: world.workspaceId,
            userId: world.userId,
            runtimeId: 'copilot' as AiRuntimeId,
            authMethod: 'local_login',
            accountId: null,
            accountName: null,
         }),
         (error: unknown) =>
            error instanceof AiRuntimeSelectionError && error.code === 'AI_RUNTIME_UNKNOWN'
      );
      const [row] = await sql`
         SELECT 1 FROM ai_runtime_connections WHERE workspace_id = ${world.workspaceId} AND runtime_key = 'copilot'`;
      assert.equal(row, undefined);
   });
});

describe('tier model choice', () => {
   test('rotation walks the tier’s connected models and wraps round', () => {
      const entries = ['claude/opus', 'kiro/auto', 'codex/gpt', 'claude/sonnet'];
      const connected = new Set(['claude', 'codex']);
      assert.deepEqual(firstConnectedPlacement(entries, connected), { runtimeId: 'claude', modelId: 'opus' });
      assert.deepEqual(rotatedConnectedPlacement(entries, connected, 1), { runtimeId: 'codex', modelId: 'gpt' });
      assert.deepEqual(rotatedConnectedPlacement(entries, connected, 2), { runtimeId: 'claude', modelId: 'sonnet' });
      assert.deepEqual(rotatedConnectedPlacement(entries, connected, 3), { runtimeId: 'claude', modelId: 'opus' });
      assert.equal(rotatedConnectedPlacement(entries, new Set(), 1), null);
      assert.equal(rotatedTierModel(entries, 'claude', 0), 'opus');
      assert.equal(rotatedTierModel(entries, 'claude', 1), 'sonnet');
      assert.equal(rotatedTierModel(entries, 'claude', 4), 'opus');
      assert.equal(rotatedTierModel(entries, 'cursor', 1), null);
   });

   test('light purposes try berry_low first; the review gate and chat keep the agent’s tier', () => {
      assert.deepEqual(completionTiers('berry_max', 'chat_title'), ['berry_low', 'berry_max']);
      assert.deepEqual(completionTiers('berry_high', 'editor_assist'), ['berry_low', 'berry_high']);
      assert.deepEqual(completionTiers('berry_low', 'chat_title'), ['berry_low']);
      assert.deepEqual(completionTiers('berry_max', 'review_gate'), ['berry_max']);
      assert.deepEqual(completionTiers('berry_max', 'chat'), ['berry_max']);
      assert.deepEqual(completionTiers('berry_max', null), ['berry_max']);
   });

   test('a Bedrock connection defaults to a tool-capable Claude, not the first id alphabetically', () => {
      const metadata = {
         models: [
            { id: 'ai21.j2-ultra-v1' },
            { id: 'amazon.nova-lite-v1:0' },
            { id: 'us.anthropic.claude-3-5-haiku-20241022-v1:0' },
            { id: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' },
         ],
      };
      assert.equal(modelOf(metadata, { id: 'bedrock', defaultModel: null }), 'us.anthropic.claude-sonnet-4-5-20250929-v1:0');
      assert.equal(modelOf(metadata, { id: 'openai', defaultModel: null }), 'ai21.j2-ultra-v1');
      assert.equal(modelOf({}, { id: 'bedrock', defaultModel: null }), 'default');
   });
});
