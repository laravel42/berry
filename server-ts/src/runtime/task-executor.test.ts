import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';
import { nullRunMemory } from '../agentcore/memory.ts';
import { ScriptedModel, call, say, type ScriptedTurn } from '../agents/runtime/scripted-model.ts';
import { inProcessTransport } from '../agents/runtime/container/in-process-transport.ts';
import { SessionRegistry } from '../agents/runtime/container/sessions.ts';
import { closeDatabase, openDatabase, type Sql } from '../db/pool.ts';
import { GitHubClient } from '../integrations/github.ts';
import { enqueueTask } from '../runs/queue.ts';
import { EnvelopeBuilder } from './envelope-builder.ts';
import type { LifecycleEvent } from './lifecycle.ts';
import { AvailabilityCache, OutputCoalescer, RuntimeTaskExecutor, availabilityKeyFor, emptyRepositoryRun, type UsageRecorder } from './task-executor.ts';
import { cleanupFixture, createIssue, seedFixture, type Fixture } from './test-fixture.ts';
import { RunNotResumable, type RuntimeTarget, type RuntimeTransport } from './transport.ts';
import { Detached } from '../runs/dispatcher.ts';

const url = process.env.BERRY_TEST_DATABASE_URL;
const TARGET: RuntimeTarget = { id: null, driver: 'http', arn: null, qualifier: 'DEFAULT', region: null, endpointUrl: 'http://test' };

function scripted(events: LifecycleEvent[], stopped: string[] = []): RuntimeTransport {
   return {
      async *invoke() {
         for (const event of events) yield event;
      },
      async stop({ runtimeSessionId }) {
         stopped.push(runtimeSessionId);
      },
   };
}

/** The sealed token an API runtime's run is sent with; never a real one. */
const API_TOKEN = { type: 'api_key' as const, token: 'sk-ant-test', accountId: null, accountName: null };

/**
 * Moves the fixture onto an API-token runtime. A subscription CLI (the
 * fixture's Claude) runs on this workstation, never through the transport;
 * an API-token runtime is the work that runs on the compute host, which is
 * what these tests drive.
 */
async function onComputeHost(sql: Sql, fixture: Fixture): Promise<void> {
   await sql`
      UPDATE ai_runtime_connections SET runtime_key = 'anthropic', auth_method = 'api_token'
       WHERE workspace_id = ${fixture.workspaceId}`;
   await sql`
      UPDATE workspace_tier_models
         SET berry_max = ARRAY['anthropic/claude-test'], berry_xhigh = ARRAY['anthropic/claude-test'],
             berry_high = ARRAY['anthropic/claude-test'], berry_mid = ARRAY['anthropic/claude-test'],
             berry_low = ARRAY['anthropic/claude-test']
       WHERE workspace_id = ${fixture.workspaceId}`;
}

describe('runtime task executor', { skip: url ? false : 'BERRY_TEST_DATABASE_URL is not set' }, () => {
   let sql: Sql;
   let fixture: Fixture | null = null;
   const usage: Array<Parameters<UsageRecorder>[1]> = [];
   const recordUsage: UsageRecorder = async (_sql, input) => void usage.push(input);

   before(async () => {
      sql = openDatabase({ url: url! });
      fixture = await seedFixture(sql, 'executor');
      await onComputeHost(sql, fixture);
   });
   afterEach(async () => {
      usage.length = 0;
      await sql`DELETE FROM runs WHERE workspace_id = ${fixture!.workspaceId}`;
   });
   after(async () => {
      await cleanupFixture(sql, fixture);
      await closeDatabase(sql);
   });

   const builder = () =>
      new EnvelopeBuilder({
         sql, publicUrl: 'https://berry.test', defaultModel: 'scripted', memory: nullRunMemory(), sealer: null,
         github: (token) => new GitHubClient({ token }),
         runtimeCredential: async () => API_TOKEN,
      });
   const executor = (transport: RuntimeTransport) =>
      new RuntimeTaskExecutor({ sql, transport, builder: builder(), defaultTarget: TARGET, recordUsage, memory: nullRunMemory() });

   async function issueTask(): Promise<{ runId: string; issueId: string }> {
      const issueId = await createIssue(sql, fixture!);
      const { runId } = await enqueueTask(sql, {
         workspaceId: fixture!.workspaceId, agentId: fixture!.agentId, issueId, kind: 'agent', source: 'assignment',
      });
      return { runId, issueId };
   }

   test('the real runtime handler drives an issue run to succeeded, with events and usage', async () => {
      const { runId, issueId } = await issueTask();
      const transport = inProcessTransport({
         registry: new SessionRegistry(),
         // A task run must show work: one completed tool call, then the report.
         modelFactory: () => new ScriptedModel([call('run_command', { command: 'true' }), say('The fix is in.')] as ScriptedTurn[]),
         region: 'us-east-1',
         workRoot: mkdtempSync(join(tmpdir(), 'berry-exec-')),
         loadTools: async () => [],
      });
      const outcome = await executor(transport).execute(runId);
      assert.equal(outcome?.status, 'succeeded');
      const [run] = await sql`SELECT status, summary, input_tokens, runtime_session_id FROM runs WHERE id = ${runId}`;
      assert.equal(run!.status, 'succeeded');
      assert.equal(run!.summary, 'The fix is in.');
      assert.ok(Number(run!.input_tokens) > 0);
      assert.match(run!.runtime_session_id as string, /^berry-[0-9a-f]{64}$/);
      const types = (await sql`SELECT event_type FROM run_events WHERE run_id = ${runId} ORDER BY sequence`).map((r) => r.event_type);
      assert.ok(types.includes('run.started') && types.includes('run.output.delta') && types.includes('run.completed'));
      // Usage is recorded per model call: the tool call's turn and the report's.
      assert.equal(usage.length, 2);
      assert.ok(usage.every((entry) => entry.agentId === fixture!.agentId));
      const [issue] = await sql`SELECT status, active_run_id FROM issues WHERE id = ${issueId}`;
      assert.deepEqual({ ...issue }, { status: 'in_review', active_run_id: null });
      const tokens = await sql`SELECT revoked_at FROM task_tokens WHERE run_id = ${runId}`;
      assert.ok(tokens.every((t) => t.revoked_at !== null));
   });

   test('a stream that ends without a verdict is RUNTIME_STREAM_ENDED, retryable', async () => {
      const { runId } = await issueTask();
      const outcome = await executor(scripted([{ type: 'task.started' }])).execute(runId);
      assert.equal(outcome?.status, 'failed');
      assert.deepEqual(outcome?.failure, {
         code: 'RUNTIME_STREAM_ENDED',
         message: 'The runtime stopped reporting before the task finished.',
         retryable: true,
      });
   });

   test('task.failed from the runtime is recorded as sent', async () => {
      const { runId } = await issueTask();
      const stopped: string[] = [];
      const outcome = await executor(
         scripted([{ type: 'task.started' }, { type: 'task.failed', failure: { code: 'MODEL_REFUSED', message: 'no', retryable: false } }], stopped)
      ).execute(runId);
      assert.equal(outcome?.failure?.code, 'MODEL_REFUSED');
      // An issue's session stays warm for the next run on it.
      assert.deepEqual(stopped, []);
   });

   test('a cancelled run stops the runtime session', async () => {
      const { runId } = await issueTask();
      const stopped: string[] = [];
      const controller = new AbortController();
      const hanging: RuntimeTransport = {
         async *invoke({ signal }) {
            yield { type: 'task.started' } as LifecycleEvent;
            controller.abort();
            // Aborted just above: a listener added to an already-aborted
            // signal never fires, so waiting unconditionally would hang the test.
            if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
         },
         async stop({ runtimeSessionId }) {
            stopped.push(runtimeSessionId);
         },
      };
      const outcome = await executor(hanging).execute(runId, controller.signal);
      assert.equal(outcome?.status, 'cancelled');
      assert.equal(stopped.length, 1);
   });

   test('a run let go of keeps its token and session, and the next process collects the rest of it', async () => {
      const { runId } = await issueTask();
      const stopped: string[] = [];
      const controller = new AbortController();
      const asked: Array<{ runtimeSessionId: string; after: number }> = [];
      const runtime: RuntimeTransport = {
         async *invoke({ signal }) {
            yield { type: 'task.started' } as LifecycleEvent;
            yield { type: 'task.message', message: { kind: 'output', channel: 'assistant', text: 'working' } } as LifecycleEvent;
            controller.abort(new Detached());
            if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
         },
         async *resume({ runtimeSessionId, after }) {
            asked.push({ runtimeSessionId, after });
            yield { type: 'task.message', message: { kind: 'output', channel: 'assistant', text: ' and done' } } as LifecycleEvent;
            yield { type: 'task.completed', result: { text: 'All done.', truncated: false, delivery: null } } as LifecycleEvent;
         },
         async stop({ runtimeSessionId }) {
            stopped.push(runtimeSessionId);
         },
      };
      assert.equal(await executor(runtime).execute(runId, controller.signal), null);
      const [left] = await sql`SELECT status, runtime_cursor, runtime_session_id FROM runs WHERE id = ${runId}`;
      assert.equal(left!.status, 'running');
      assert.equal(left!.runtime_cursor, 2);
      assert.deepEqual(stopped, [], 'the runtime goes on working');
      assert.equal((await sql`SELECT 1 FROM task_tokens WHERE run_id = ${runId} AND revoked_at IS NULL`).length, 1);

      const outcome = await executor(runtime).resume(runId, new AbortController().signal);
      assert.equal(outcome?.status, 'succeeded');
      assert.deepEqual(asked, [{ runtimeSessionId: left!.runtime_session_id, after: 2 }]);
      const [run] = await sql`SELECT status, summary FROM runs WHERE id = ${runId}`;
      assert.equal(run!.status, 'succeeded');
      assert.equal(run!.summary, 'All done.');
      assert.equal((await sql`SELECT 1 FROM task_tokens WHERE run_id = ${runId} AND revoked_at IS NULL`).length, 0);
   });

   test('replaying a legacy usage frame after a stale cursor retains its identity', async () => {
      const { runId } = await issueTask();
      const controller = new AbortController();
      const report: LifecycleEvent = { type: 'task.usage', usage: { model: 'm', inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } };
      const runtime: RuntimeTransport = {
         async *invoke() {
            yield { type: 'task.started' } as LifecycleEvent;
            yield report;
            controller.abort(new Detached());
         },
         async *resume() {
            yield report;
            yield { type: 'task.completed', result: { text: 'done', truncated: false, delivery: null } } as LifecycleEvent;
         },
         stop: async () => {},
      };
      assert.equal(await executor(runtime).execute(runId, controller.signal), null);
      await sql`UPDATE runs SET runtime_cursor = 1 WHERE id = ${runId}`;
      await executor(runtime).resume(runId, new AbortController().signal);
      assert.equal(usage.length, 2);
      assert.ok(usage[0]?.eventId);
      assert.equal(usage[0]?.eventId, usage[1]?.eventId, 'the durable recorder can deduplicate across processes');
   });

   test('a run its runtime no longer holds is not resumed, and nothing is recorded', async () => {
      const { runId } = await issueTask();
      const controller = new AbortController();
      const runtime: RuntimeTransport = {
         async *invoke({ signal }) {
            yield { type: 'task.started' } as LifecycleEvent;
            controller.abort(new Detached());
            if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
         },
         async *resume() {
            throw new RunNotResumable('the runtime answered 404');
         },
         async stop() {},
      };
      await executor(runtime).execute(runId, controller.signal);
      assert.equal(await executor(runtime).resume(runId, new AbortController().signal), null);
      const [run] = await sql`SELECT status FROM runs WHERE id = ${runId}`;
      assert.equal(run!.status, 'running');
   });

   test('a completion on a task still stores its result, so the waiter can read it', async () => {
      const issueId = await createIssue(sql, fixture!);
      const { runId } = await enqueueTask(sql, {
         workspaceId: fixture!.workspaceId, agentId: fixture!.orchestratorId, kind: 'completion', source: 'completion',
         prompt: 'x', issueId,
      });
      await sql`UPDATE runs SET completion_spec = ${sql.json({ purpose: 'review_gate', system: 's', jsonSchema: null, model: null } as never)} WHERE id = ${runId}`;
      const outcome = await executor(
         scripted([
            { type: 'task.started' },
            { type: 'task.completed', result: { text: 'ok', truncated: false, structured: { approved: true }, delivery: null } },
         ])
      ).execute(runId);
      assert.equal(outcome?.status, 'succeeded');
      const [run] = await sql`SELECT issue_id, result FROM runs WHERE id = ${runId}`;
      assert.equal(run!.issue_id, issueId);
      assert.deepEqual((run!.result as { structured: unknown }).structured, { approved: true });
   });

   test('a completion task stores its result and writes no run events', async () => {
      const { runId } = await enqueueTask(sql, {
         workspaceId: fixture!.workspaceId, agentId: fixture!.orchestratorId, kind: 'completion', source: 'completion', prompt: 'x',
      });
      await sql`UPDATE runs SET completion_spec = ${sql.json({ purpose: 't', system: 's', jsonSchema: null, model: null } as never)} WHERE id = ${runId}`;
      const stopped: string[] = [];
      const outcome = await executor(
         scripted([
            { type: 'task.started' },
            { type: 'task.usage', usage: { model: 'm', inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } },
            { type: 'task.completed', result: { text: 'hi', truncated: false, structured: { a: 1 }, delivery: null } },
         ], stopped)
      ).execute(runId);
      assert.equal(outcome?.status, 'succeeded');
      // Nothing reuses a completion's session, so it is not left idle.
      const [run] = await sql`SELECT status, result, total_tokens, runtime_session_id FROM runs WHERE id = ${runId}`;
      assert.deepEqual(stopped, [run!.runtime_session_id]);
      assert.equal(run!.status, 'succeeded');
      assert.deepEqual((run!.result as { structured: unknown }).structured, { a: 1 });
      assert.equal(Number(run!.total_tokens), 5);
      const events = await sql`SELECT 1 FROM run_events WHERE run_id = ${runId}`;
      assert.equal(events.length, 0);
   });

   test('a completion keeps its exchange for the Logs page, with the secrets redacted', async () => {
      const { runId } = await enqueueTask(sql, {
         workspaceId: fixture!.workspaceId, agentId: fixture!.orchestratorId, kind: 'completion', source: 'completion', prompt: 'x',
      });
      await sql`UPDATE runs SET completion_spec = ${sql.json({ purpose: 't', system: 's', jsonSchema: null, model: null } as never)} WHERE id = ${runId}`;
      let sentToken = '';
      const transport: RuntimeTransport = {
         async *invoke({ envelope, observe }) {
            sentToken = envelope.berry.token;
            observe?.request({
               method: 'POST', url: 'http://runtime.test/invocations',
               headers: { 'authorization': `Bearer ${'s'.repeat(40)}`, 'content-type': 'application/json' },
            });
            observe?.response({ status: 200, headers: { 'content-type': 'text/event-stream' } });
            yield { type: 'task.started' };
            yield { type: 'task.completed', result: { text: 'hi', truncated: false, structured: null, delivery: null } };
         },
         stop: async () => undefined,
      };
      assert.equal((await executor(transport).execute(runId))?.status, 'succeeded');
      const [row] = await sql`SELECT request, payload, response, events FROM run_exchanges WHERE run_id = ${runId}`;
      const request = row!.request as { url: string; headers: Record<string, string> };
      assert.equal(request.url, 'http://runtime.test/invocations');
      assert.equal(request.headers.authorization, '[redacted]');
      assert.equal(request.headers['content-type'], 'application/json');
      assert.equal((row!.response as { status: number }).status, 200);
      const payload = row!.payload as { berry: { token: string }; task: { prompt: string } };
      assert.equal(payload.berry.token, '[redacted]');
      assert.equal(payload.task.prompt, 'x');
      assert.ok(sentToken !== '' && !JSON.stringify(row).includes(sentToken));
      const kept = row!.events as Array<{ at: string; event: { type: string } }>;
      assert.deepEqual(kept.map((entry) => entry.event.type), ['task.started', 'task.completed']);
      assert.ok(kept.every((entry) => !Number.isNaN(Date.parse(entry.at))));
   });

   test('an agent task keeps its envelope and the shape of its stream, not its output deltas', async () => {
      const { runId } = await issueTask();
      await executor(scripted([
         { type: 'task.started' },
         { type: 'task.message', message: { kind: 'output', channel: 'assistant', text: 'thinking aloud' } },
         { type: 'task.failed', failure: { code: 'X', message: 'no', retryable: false } },
      ])).execute(runId);
      const [row] = await sql`SELECT payload, events FROM run_exchanges WHERE run_id = ${runId}`;
      assert.ok(row, 'the envelope is kept for the Logs page');
      assert.equal((row.payload as { berry: { token: string } }).berry.token, '[redacted]');
      // The run's own transcript holds the text; the log keeps only the shape.
      const kept = row.events as Array<{ event: { type: string } }>;
      assert.deepEqual(kept.map((entry) => entry.event.type), ['task.started', 'task.failed']);
   });
});

describe('empty repository run', () => {
   const delivery = {
      committed: false,
      commit: null,
      branch: 'software-engineer/ber-100',
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      files: [],
      baseCommit: 'abc',
   };

   test('a repository run with no report and no commit produced nothing', () => {
      assert.equal(
         emptyRepositoryRun({ repository: true, summary: null, delivery, pullRequest: null }),
         true,
      );
   });

   test('an answer, a commit, or earlier work on the branch is a result', () => {
      assert.equal(emptyRepositoryRun({ repository: true, summary: 'The theme tokens are in place.', delivery, pullRequest: null }), false);
      assert.equal(emptyRepositoryRun({ repository: true, summary: null, delivery: { ...delivery, committed: true, commit: 'def' }, pullRequest: null }), false);
      assert.equal(emptyRepositoryRun({ repository: true, summary: null, delivery, pullRequest: 12 }), false);
      assert.equal(emptyRepositoryRun({ repository: false, summary: null, delivery: null, pullRequest: null }), false);
   });
});

describe('adapter availability cache', () => {
   const target: RuntimeTarget = { id: 'rt-1', driver: 'http', arn: null, qualifier: 'DEFAULT', region: null, endpointUrl: 'http://runtime:8080' };

   test('a yes is believed for its TTL, then asked again', () => {
      let now = 0;
      const cache = new AvailabilityCache({ ttlMs: 1_000, clock: () => now });
      const key = availabilityKeyFor(target, 'claude');
      assert.equal(cache.has(key), false);
      cache.remember(key);
      now = 999;
      assert.equal(cache.has(key), true);
      now = 1_000;
      assert.equal(cache.has(key), false);
   });

   test('keys are per host and runtime, and a forgotten key is asked again', () => {
      const cache = new AvailabilityCache();
      cache.remember(availabilityKeyFor(target, 'claude'));
      assert.equal(cache.has(availabilityKeyFor(target, 'codex')), false);
      assert.equal(cache.has(availabilityKeyFor({ ...target, endpointUrl: 'http://other:8080' }, 'claude')), false);
      assert.equal(cache.has(availabilityKeyFor(null, 'claude')), false);
      cache.forget(availabilityKeyFor(target, 'claude'));
      assert.equal(cache.has(availabilityKeyFor(target, 'claude')), false);
   });

   test('the cache is bounded, oldest out first', () => {
      const cache = new AvailabilityCache({ max: 2 });
      cache.remember('a');
      cache.remember('b');
      cache.remember('c');
      assert.equal(cache.has('a'), false);
      assert.equal(cache.has('b'), true);
      assert.equal(cache.has('c'), true);
   });
});

describe('output coalescing', () => {
   test('deltas are written as one, in order, and the cursor moves once per delta after the write', async () => {
      const log: string[] = [];
      const output = new OutputCoalescer({
         write: async (channel, text) => {
            log.push(`${channel}:${text}`);
         },
         advance: async () => {
            log.push('advance');
         },
         flushMs: 60_000,
      });
      await output.add('assistant', 'Hel');
      await output.add('assistant', 'lo');
      assert.deepEqual(log, []);
      await output.add('other', '!');
      assert.deepEqual(log, ['assistant:Hello', 'advance', 'advance']);
      await output.flush();
      assert.deepEqual(log, ['assistant:Hello', 'advance', 'advance', 'other:!', 'advance']);
      output.close();
   });

   test('a size threshold or the timer writes held output without another frame', async () => {
      const writes: string[] = [];
      const output = new OutputCoalescer({
         write: async (_channel, text) => {
            writes.push(text);
         },
         advance: async () => undefined,
         flushMs: 20,
         flushBytes: 8,
      });
      await output.add('assistant', '12345678');
      assert.deepEqual(writes, ['12345678']);
      await output.add('assistant', 'tail');
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.deepEqual(writes, ['12345678', 'tail']);
      output.close();
   });

   test('a failed write surfaces on the next flush', async () => {
      const output = new OutputCoalescer({
         write: async () => {
            throw new Error('database gone');
         },
         advance: async () => undefined,
         flushMs: 60_000,
      });
      await output.add('assistant', 'x');
      await assert.rejects(output.flush(), /database gone/);
      output.close();
   });
});
