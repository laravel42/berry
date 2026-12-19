// db-only: every test here needs BERRY_TEST_DATABASE_URL; scripts/test.ts leaves this file out without one.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { AgentRepository } from '../agents/repository.ts';
import { personalTokenResolver } from '../auth/credentials.ts';
import { CommentRepository } from '../core/comments.ts';
import { BoardRepository } from '../core/boards.ts';
import { ProjectRepository } from '../core/projects.ts';
import { IssueRepository } from '../core/issues.ts';
import { closeDatabase, openDatabase, type Sql } from '../db/pool.ts';
import { createApp, type BerryApp } from '../http/app.ts';
import { Registry } from '../http/registry.ts';
import { SecretsRepository } from '../identity/secrets.ts';
import { dropWorld, HELLO, seedWorld, testSealer, type World } from '../plugins/fixture.test-support.ts';
import { parsePackage } from '../plugins/manifest.ts';
import { PluginRepository } from '../plugins/repository.ts';
import { PluginRuntimeStore } from '../plugins/runtime-store.ts';
import { publicApiMounts } from './public-api.ts';

const url = process.env.BERRY_TEST_DATABASE_URL;

describe('/v1 public API', { skip: url ? false : 'BERRY_TEST_DATABASE_URL is not set' }, () => {
   let sql: Sql;
   let app: BerryApp;
   let w1: World;
   let w2: World;
   let viewerId = '';
   const tokens = { full: '', readOnly: '', plugin: '', pluginAgents: '', viewer: '' };
   let installations: PluginRepository;
   let installationId = '';

   before(async () => {
      sql = openDatabase({ url: url as string });
      const runtime = new PluginRuntimeStore({ sql });
      installations = new PluginRepository({ sql, sealer: testSealer() });
      const registry = new Registry();
      registry.registerAll(
         publicApiMounts({
            personalTokens: personalTokenResolver(sql),
            sql,
            issues: new IssueRepository(sql),
            comments: new CommentRepository(sql),
            boards: new BoardRepository(sql),
            projects: new ProjectRepository(sql),
            agents: new AgentRepository(sql),
            plugins: runtime,
            installations,
         })
      );
      app = createApp(registry);
      w1 = await seedWorld(sql, 'v1-a');
      w2 = await seedWorld(sql, 'v1-b');

      const secrets = new SecretsRepository(sql);
      const make = async (key: string, scopes: ['issues:read'] | null) =>
         (await secrets.createPersonalToken({
            userId: w1.userId, name: key, expiresAt: null, idempotencyKey: key.repeat(16),
            fingerprint: Buffer.alloc(32, key), scopes,
         })).secret;
      tokens.full = await make('f', null);
      tokens.readOnly = await make('r', ['issues:read']);

      // A viewer of W1 with a full-access key: reads work, writes are refused by role.
      const [viewer] = await sql`
         INSERT INTO users (id, email, name) VALUES (${randomUUID()}, ${`v-${randomUUID()}@berry.test`}, 'V')
         RETURNING id`;
      viewerId = viewer?.id as string;
      await sql`INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES (${w1.workspaceId}, ${viewerId}, 'viewer')`;
      tokens.viewer = (await secrets.createPersonalToken({
         userId: viewerId, name: 'v', expiresAt: null, idempotencyKey: 'v'.repeat(16),
         fingerprint: Buffer.alloc(32, 'v'), scopes: null,
      })).secret;

      const { installation } = await sql.begin((tx) =>
         installations.install(tx, {
            workspaceId: w1.workspaceId, installedBy: w1.userId,
            // HELLO is not granted storage. resolveToken intersects a token's
            // scopes with the install grant, so without this the storage test
            // would get INSUFFICIENT_SCOPE instead of exercising storage.
            pkg: parsePackage({
               ...HELLO,
               manifest: { ...HELLO.manifest, scopes: ['issues:read', 'comments:write', 'storage:read', 'storage:write', 'agents:read'] },
            }),
            source: 'upload', sourceUrl: null, config: { greeting: 'hi' },
         })
      );
      installationId = installation.id;
      await sql.begin((tx) => installations.setSecret(tx, w1.workspaceId, installation.id, 'API_KEY', 'sk-1'));
      tokens.plugin = (
         await runtime.mintToken({
            workspaceId: w1.workspaceId, installationId: installation.id,
            scopes: ['issues:read', 'comments:write', 'storage:read', 'storage:write'], ttlMs: 60_000,
         })
      ).token;
      tokens.pluginAgents = (
         await runtime.mintToken({
            workspaceId: w1.workspaceId, installationId: installation.id,
            scopes: ['agents:read'], ttlMs: 60_000,
         })
      ).token;
   });
   after(async () => {
      await sql`DELETE FROM personal_api_tokens WHERE user_id = ${viewerId}`;
      await sql`DELETE FROM workspace_memberships WHERE user_id = ${viewerId}`;
      await dropWorld(sql, w1);
      await dropWorld(sql, w2);
      await sql`DELETE FROM users WHERE id = ${viewerId}`;
      await closeDatabase(sql);
   });

   const call = (path: string, token: string, init: RequestInit = {}) =>
      app.request(path, {
         ...init,
         headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
      });

   test('a viewer reads but cannot write issues or comments, whatever the key scopes', async () => {
      assert.equal((await call(`/v1/issues/${w1.identifier}`, tokens.viewer)).status, 200);
      const patch = await call(`/v1/issues/${w1.identifier}`, tokens.viewer, {
         method: 'PATCH', body: JSON.stringify({ title: 'Nope' }),
      });
      assert.equal(patch.status, 403);
      const comment = await call(`/v1/issues/${w1.identifier}/comments`, tokens.viewer, {
         method: 'POST', body: JSON.stringify({ body: 'Nope' }),
      });
      assert.equal(comment.status, 403);
   });
   const code = async (response: Response) =>
      ((await response.json()) as { error: { code: string } }).error.code;

   test('context names the caller and their workspaces', async () => {
      const response = await call('/v1/context', tokens.full);
      assert.equal(response.status, 200);
      const body = (await response.json()) as { principal: { type: string }; scopes: unknown; workspaces: { id: string }[] };
      assert.equal(body.principal.type, 'user');
      assert.equal(body.scopes, null);
      assert.deepEqual(body.workspaces.map((w) => w.id), [w1.workspaceId]);
   });

   test('an issue reads by identifier; another tenant reads as missing', async () => {
      const own = await call(`/v1/issues/${w1.identifier}`, tokens.readOnly);
      assert.equal(own.status, 200);
      assert.equal(((await own.json()) as { identifier: string }).identifier, w1.identifier);
      const foreign = await call(`/v1/issues/${w2.identifier}`, tokens.full);
      assert.equal(foreign.status, 404);
      const random = await call('/v1/issues/ZZZZ-999999', tokens.full);
      assert.equal(random.status, 404);
   });

   test('writing needs the write scope', async () => {
      const denied = await call(`/v1/issues/${w1.identifier}`, tokens.readOnly, {
         method: 'PATCH', body: JSON.stringify({ title: 'Renamed' }),
      });
      assert.equal(denied.status, 403);
      assert.equal(await code(denied), 'INSUFFICIENT_SCOPE');
      const allowed = await call(`/v1/issues/${w1.identifier}`, tokens.full, {
         method: 'PATCH', body: JSON.stringify({ title: 'Renamed', priority: 'high' }),
      });
      assert.equal(allowed.status, 200);
      const body = (await allowed.json()) as { title: string; priority: string };
      assert.equal(body.title, 'Renamed');
      assert.equal(body.priority, 'high');
      const invalid = await call(`/v1/issues/${w1.identifier}`, tokens.full, {
         method: 'PATCH', body: JSON.stringify({ status: 'nope' }),
      });
      assert.equal(invalid.status, 422);
   });

   test('comments are created and listed', async () => {
      const created = await call(`/v1/issues/${w1.identifier}/comments`, tokens.full, {
         method: 'POST', body: JSON.stringify({ body: 'From the API.' }),
      });
      assert.equal(created.status, 201);
      const listed = await call(`/v1/issues/${w1.identifier}/comments`, tokens.full);
      const nodes = ((await listed.json()) as { nodes: { body: string }[] }).nodes;
      assert.ok(nodes.some((n) => n.body === 'From the API.'));
   });

   test('a session-shaped or missing credential is 401', async () => {
      assert.equal((await app.request('/v1/context')).status, 401);
      assert.equal((await call('/v1/context', Buffer.alloc(32, 1).toString('base64url'))).status, 401);
   });

   test('a plugin token sees only its own workspace and its granted scopes', async () => {
      assert.equal((await call(`/v1/issues/${w1.identifier}`, tokens.plugin)).status, 200);
      assert.equal((await call(`/v1/issues/${w2.identifier}`, tokens.plugin)).status, 404);
      const patch = await call(`/v1/issues/${w1.identifier}`, tokens.plugin, {
         method: 'PATCH', body: JSON.stringify({ title: 'x' }),
      });
      assert.equal(await code(patch), 'INSUFFICIENT_SCOPE');
      const context = (await (await call('/v1/context', tokens.plugin)).json()) as { principal: { type: string } };
      assert.equal(context.principal.type, 'plugin');
      const self = await call('/v1/self', tokens.plugin);
      assert.equal(self.status, 200);
      assert.equal(self.headers.get('cache-control'), 'no-store');
      const opened = (await self.json()) as { config: { greeting: string }; secrets: Record<string, string> };
      assert.equal(opened.config.greeting, 'hi');
      assert.deepEqual(opened.secrets, { API_KEY: 'sk-1' });
      assert.equal(installationId.length > 0, true);
      assert.equal(await code(await call('/v1/self', tokens.full)), 'PLUGIN_TOKEN_REQUIRED');
   });

   test('issues are created through the API and listed per board', async () => {
      const created = await call('/v1/issues', tokens.full, {
         method: 'POST',
         body: JSON.stringify({ boardId: w1.boardId, title: 'Filed by API', priority: 'high', dueDate: '2030-01-01' }),
      });
      assert.equal(created.status, 201);
      const issue = (await created.json()) as { id: string; identifier: string; status: string; priority: string; dueDate: string };
      assert.equal(issue.status, 'backlog');
      assert.equal(issue.priority, 'high');
      assert.ok(issue.identifier.length > 0);

      const listed = await call(`/v1/issues?boardId=${w1.boardId}`, tokens.readOnly);
      assert.equal(listed.status, 200);
      const nodes = ((await listed.json()) as { nodes: { title: string }[] }).nodes;
      assert.ok(nodes.some((n) => n.title === 'Filed by API'));

      const initial = await call('/v1/issues', tokens.full, {
         method: 'POST',
         body: JSON.stringify({ boardId: w1.boardId, title: 'Nope', status: 'done' }),
      });
      assert.equal(initial.status, 409);
      const badBoard = await call('/v1/issues', tokens.full, {
         method: 'POST',
         body: JSON.stringify({ boardId: w2.boardId, title: 'Cross-tenant' }),
      });
      assert.equal(badBoard.status, 404);
      const denied = await call('/v1/issues', tokens.readOnly, {
         method: 'POST',
         body: JSON.stringify({ boardId: w1.boardId, title: 'Nope' }),
      });
      assert.equal(await code(denied), 'INSUFFICIENT_SCOPE');
   });

   test('projects are created, listed, read and patched through the API', async () => {
      const denied = await call('/v1/projects', tokens.readOnly, {
         method: 'POST',
         body: JSON.stringify({ workspaceId: w1.workspaceId, name: 'API project' }),
      });
      assert.equal(await code(denied), 'INSUFFICIENT_SCOPE');

      const created = await call('/v1/projects', tokens.full, {
         method: 'POST',
         body: JSON.stringify({ workspaceId: w1.workspaceId, name: 'API project', status: 'active', priority: 'medium', description: 'Made over /v1' }),
      });
      assert.equal(created.status, 201);
      const project = (await created.json()) as { id: string; name: string; status: string; health: string };
      assert.equal(project.name, 'API project');
      assert.equal(project.status, 'active');
      assert.equal(project.health, 'noUpdate');

      const listed = await call(`/v1/projects?workspaceId=${w1.workspaceId}`, tokens.full);
      const nodes = ((await listed.json()) as { nodes: { id: string }[] }).nodes;
      assert.ok(nodes.some((n) => n.id === project.id));

      const fetched = await call(`/v1/projects/${project.id}`, tokens.full);
      assert.equal(fetched.status, 200);

      const patched = await call(`/v1/projects/${project.id}`, tokens.full, {
         method: 'PATCH',
         body: JSON.stringify({ status: 'paused', health: 'atRisk' }),
      });
      assert.equal(patched.status, 200);
      const updated = (await patched.json()) as { status: string; health: string };
      assert.equal(updated.status, 'paused');
      assert.equal(updated.health, 'atRisk');

      // Another tenant's project reads as missing; a project write needs the workspace.
      assert.equal((await call(`/v1/projects/${randomUUID()}`, tokens.full)).status, 404);
      const noWorkspace = await call('/v1/projects', tokens.full, {
         method: 'POST', body: JSON.stringify({ name: 'No workspace' }),
      });
      assert.equal(noWorkspace.status, 422);
      const foreign = await call('/v1/projects', tokens.full, {
         method: 'POST', body: JSON.stringify({ workspaceId: w2.workspaceId, name: 'Cross-tenant' }),
      });
      assert.equal(foreign.status, 404);
   });

   test('a plugin token manages its own workspace only', async () => {
      // The plugin grant holds no project scopes.
      const denied = await call(`/v1/projects?workspaceId=${w1.workspaceId}`, tokens.plugin);
      assert.equal(await code(denied), 'INSUFFICIENT_SCOPE');
      const created = await call('/v1/issues', tokens.plugin, {
         method: 'POST',
         body: JSON.stringify({ boardId: w1.boardId, title: 'Plugin-filed' }),
      });
      assert.equal(await code(created), 'INSUFFICIENT_SCOPE');
   });

   test('storage is plugin-only and round-trips values', async () => {
      assert.equal(await code(await call('/v1/storage', tokens.full)), 'PLUGIN_TOKEN_REQUIRED');
      const put = await call('/v1/storage/sync/cursor', tokens.plugin, {
         method: 'PUT', body: JSON.stringify({ value: { at: 3 } }),
      });
      assert.equal(put.status, 200);
      const got = await call('/v1/storage/sync/cursor', tokens.plugin);
      assert.deepEqual(((await got.json()) as { value: unknown }).value, { at: 3 });
      const listed = await call('/v1/storage?prefix=sync/', tokens.plugin);
      assert.deepEqual(((await listed.json()) as { nodes: { key: string }[] }).nodes.map((n) => n.key), ['sync/cursor']);
      assert.equal((await call('/v1/storage/sync/cursor', tokens.plugin, { method: 'DELETE' })).status, 204);
      assert.equal((await call('/v1/storage/sync/cursor', tokens.plugin)).status, 404);
   });

   test('agents routes need the agents:read scope', async () => {
      const listed = await call(`/v1/agents?workspaceId=${w1.workspaceId}`, tokens.readOnly);
      assert.equal(listed.status, 403);
      assert.equal(await code(listed), 'INSUFFICIENT_SCOPE');
      const plugin = await call(`/v1/agents?workspaceId=${w1.workspaceId}`, tokens.plugin);
      assert.equal(await code(plugin), 'INSUFFICIENT_SCOPE');
      const one = await call(`/v1/agents/${randomUUID()}`, tokens.readOnly);
      assert.equal(await code(one), 'INSUFFICIENT_SCOPE');
   });

   test('agents are listed live and archived with the public shape', async () => {
      const agents = new AgentRepository(sql);
      const created = await agents.create({ workspaceId: w1.workspaceId, name: 'API agent' });
      await agents.archive(created.id, w1.workspaceId, new Date());

      const listed = await call(`/v1/agents?workspaceId=${w1.workspaceId}`, tokens.full);
      assert.equal(listed.status, 200);
      const nodes = ((await listed.json()) as { nodes: Record<string, unknown>[] }).nodes;
      // The seeded Orchestrator and the agent archived above, nothing else.
      assert.equal(nodes.length, 2);
      for (const node of nodes) {
         assert.deepEqual(Object.keys(node).sort(), [
            'archived', 'autonomyLevel', 'id', 'isOrchestrator', 'modelTier', 'name', 'roleKey',
         ]);
      }
      const orchestrator = nodes.find((node) => node.isOrchestrator === true);
      assert.equal(orchestrator?.name, 'Orchestrator');
      assert.equal(orchestrator?.archived, false);
      const archived = nodes.find((node) => node.name === 'API agent');
      assert.equal(archived?.archived, true);
      assert.equal(archived?.isOrchestrator, false);

      // An archived agent still reads by id, flagged as archived.
      const one = await call(`/v1/agents/${created.id}`, tokens.full);
      assert.equal(one.status, 200);
      const body = (await one.json()) as Record<string, unknown>;
      assert.equal(body.name, 'API agent');
      assert.equal(body.archived, true);
   });

   test('an agent reads by id; another tenant and a malformed id read as missing', async () => {
      const [own] = await sql`SELECT id FROM agents WHERE workspace_id = ${w1.workspaceId} AND protected`;
      const ownId = own?.id as string;
      const [foreign] = await sql`SELECT id FROM agents WHERE workspace_id = ${w2.workspaceId} AND protected`;
      const foreignId = foreign?.id as string;

      const read = await call(`/v1/agents/${ownId}`, tokens.full);
      assert.equal(read.status, 200);
      const body = (await read.json()) as Record<string, unknown>;
      assert.deepEqual(Object.keys(body).sort(), [
         'archived', 'autonomyLevel', 'id', 'isOrchestrator', 'modelTier', 'name', 'roleKey',
      ]);
      assert.equal(body.isOrchestrator, true);

      assert.equal((await call(`/v1/agents/${foreignId}`, tokens.full)).status, 404);
      assert.equal((await call(`/v1/agents/${randomUUID()}`, tokens.full)).status, 404);
      assert.equal((await call('/v1/agents/not-a-uuid', tokens.full)).status, 404);
      // A viewer reads: the role ceiling is the product API's own.
      assert.equal((await call(`/v1/agents/${ownId}`, tokens.viewer)).status, 200);
   });

   test('the agents list validates and scopes the workspace', async () => {
      // A personal token names its workspace; a missing or malformed one is 422.
      assert.equal((await call('/v1/agents', tokens.full)).status, 422);
      assert.equal((await call('/v1/agents?workspaceId=nope', tokens.full)).status, 422);
      // Another tenant's workspace reads as missing.
      assert.equal((await call(`/v1/agents?workspaceId=${w2.workspaceId}`, tokens.full)).status, 404);
      // A viewer reads the list too.
      assert.equal((await call(`/v1/agents?workspaceId=${w1.workspaceId}`, tokens.viewer)).status, 200);
   });

   test('a plugin token with agents:read sees only its own workspace', async () => {
      const [foreign] = await sql`SELECT id FROM agents WHERE workspace_id = ${w2.workspaceId} AND protected`;
      const foreignId = foreign?.id as string;

      // No workspaceId needed: a plugin token is bound to its own workspace.
      const listed = await call('/v1/agents', tokens.pluginAgents);
      assert.equal(listed.status, 200);
      const nodes = ((await listed.json()) as { nodes: { name: string }[] }).nodes;
      assert.ok(nodes.some((node) => node.name === 'Orchestrator'));

      assert.equal((await call(`/v1/agents?workspaceId=${w1.workspaceId}`, tokens.pluginAgents)).status, 200);
      assert.equal((await call(`/v1/agents?workspaceId=${w2.workspaceId}`, tokens.pluginAgents)).status, 404);
      assert.equal((await call(`/v1/agents/${foreignId}`, tokens.pluginAgents)).status, 404);
   });
});
