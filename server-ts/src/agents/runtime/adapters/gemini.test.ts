import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { GEMINI_CLI_LOGIN, taskEnvelopeSchema, type TaskEnvelope } from '../../../runtime/envelope.ts';
import { GeminiAgentAdapter } from './gemini.ts';
import { type RuntimeCredential } from './types.ts';
import { listBerryToolsIfOpen } from '../../../test-support/berry-tools-client.ts';

const credential: RuntimeCredential = {
   type: 'oauth', token: GEMINI_CLI_LOGIN, accountId: null, accountName: 'Google Code Assist',
};

class ScriptedChild {
   readonly sent: unknown[] = [];
   #queue: string[] = [];
   #errQueue: string[] = [];
   #waiters: Array<() => void> = [];
   #done = false;
   readonly exited: Promise<{ code: number | null; error: Error | null }>;
   #finish: (value: { code: number | null; error: Error | null }) => void = () => undefined;

   constructor() {
      this.exited = new Promise((resolve) => {
         this.#finish = resolve;
      });
   }

   write(line: string): void {
      const message = JSON.parse(line) as { id?: number; method?: string };
      this.sent.push(message);
      if (message.method === 'initialize') {
         this.#push({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } });
      } else if (message.method === 'session/new') {
         this.#push({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'sess_g1', models: { currentModelId: 'auto', availableModels: [{ modelId: 'auto', name: 'Auto' }] } } });
      } else if (message.method === 'session/set_model') {
         this.#push({ jsonrpc: '2.0', id: message.id, result: {} });
      } else if (message.method === 'session/prompt') {
         this.#push({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } },
         });
         this.#push({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
      }
   }

   pushLine(line: string): void {
      this.#queue.push(line);
      this.#wake();
   }

   pushError(line: string): void {
      this.#errQueue.push(line);
      this.#wake();
   }

   fail(error: Error): void {
      this.#done = true;
      this.#finish({ code: null, error });
      this.#wake();
   }

   /** Resolve the child with an explicit exit code, like a real process. */
   exit(code: number): void {
      this.#done = true;
      this.#finish({ code, error: null });
      this.#wake();
   }

   kill(): void {
      this.exit(0);
   }

   async *lines(): AsyncIterable<string> {
      await listBerryToolsIfOpen();
      for (;;) {
         if (this.#queue.length > 0) {
            yield this.#queue.shift() ?? '';
            continue;
         }
         if (this.#done) return;
         await new Promise<void>((resolve) => this.#waiters.push(resolve));
      }
   }

   async *errors(): AsyncIterable<string> {
      for (;;) {
         if (this.#errQueue.length > 0) {
            yield this.#errQueue.shift() ?? '';
            continue;
         }
         if (this.#done) return;
         await new Promise<void>((resolve) => this.#waiters.push(resolve));
      }
   }

   #push(message: unknown): void {
      this.pushLine(JSON.stringify(message));
   }

   #wake(): void {
      const waiters = this.#waiters.splice(0);
      for (const wake of waiters) wake();
   }
}

function envelope(): TaskEnvelope {
   return taskEnvelopeSchema.parse({
      kind: 'agent',
      runtime: {
         id: 'gemini-cli',
         executionMode: 'agent_process',
         provider: 'Google Gemini Code Assist',
         billing: 'subscription',
         model: 'auto',
         credential,
      },
      runId: 'run-q',
      sessionKey: 'agent:task:gemini-cli',
      runtimeSessionId: `berry-${'a'.repeat(64)}`,
      agent: {
         name: 'Builder',
         instructions: 'Work carefully.',
         model: 'auto',
         skills: [],
         mcpServers: [],
         permissions: ['read_repository'],
         tools: null,
         maxTokens: null,
         temperature: null,
      },
      task: {
         prompt: 'Inspect the repository.',
         issue: null,
         comments: [],
         dependencies: [],
         projectResources: [],
         priorWork: null,
      },
      transcript: [],
      repo: null,
      completion: null,
      env: {},
      berry: { apiUrl: 'https://berry.example', token: 'task-token' },
   });
}


test('Gemini CLI runs ACP outside the checkout and sends only Berry MCP tools', async () => {
   const directory = await mkdtemp(join(tmpdir(), 'berry-gemini-test-'));
   const children: ScriptedChild[] = [];
   const configs: Promise<string>[] = [];
   const calls: Array<{ command: string; cwd: string; args: string[]; env: Record<string, string> }> = [];
   const bin = join(directory, 'bin');
   await mkdir(bin);
   const executable = join(bin, 'gemini');
   await writeFile(executable, '#!/bin/sh\n');
   await chmod(executable, 0o755);
   const brokenBin = join(directory, 'broken-bin');
   await mkdir(brokenBin);
   const broken = join(brokenBin, 'gemini');
   await writeFile(broken, '#!/bin/sh\n');
   await chmod(broken, 0o755);
   const adapter = new GeminiAgentAdapter({
      loginHome: join(directory, 'login'),
      launcher: (spec) => {
         calls.push(spec);
         const path = spec.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
         if (path) configs.push(readFile(path, 'utf8'));
         const child = new ScriptedChild();
         children.push(child);
         if (spec.args[0] === '--version') queueMicrotask(() => {
            if (spec.command === broken) child.exit(1);
            else { child.pushLine('1.2.3'); child.exit(0); }
         });
         return child;
      },
   });
   const previous = process.env.GEMINI_API_KEY;
   const previousOverride = process.env.BERRY_GEMINI_CLI_PATH;
   const previousPath = process.env.PATH;
   delete process.env.BERRY_GEMINI_CLI_PATH;
   process.env.PATH = [brokenBin, bin, previousPath ?? ''].join(delimiter);
   process.env.GEMINI_API_KEY = 'must-not-forward';
   try {
      const available = await adapter.checkAvailability();
      assert.equal(available.available, true);
      assert.equal(available.version, '1.2.3');
      const models = await adapter.discoverModels(credential);
      assert.deepEqual(models.map((model) => model.id), ['auto']);
      const result = await adapter.start({
         envelope: envelope(), credential, workingDirectory: directory,
         stateDirectory: join(directory, 'state'), tools: [],
         emit: () => undefined, signal: new AbortController().signal,
      });
      assert.equal(result.text, 'Done.');
      assert.equal(result.sessionId, 'sess_g1');
      const run = calls.at(-1);
      assert.ok(run);
      assert.notEqual(run.cwd, directory);
      assert.equal(run.args[0], '--acp');
      assert.equal(run.command, executable);
      assert.ok(calls.some((call) => call.command === broken && call.args[0] === '--version'));
      assert.ok(calls.filter((call) => call.args[0] === '--acp').every((call) => call.command === executable));
      assert.equal(run.env.GEMINI_API_KEY, undefined);
      assert.equal(run.env.GEMINI_CLI_HOME, join(directory, 'login'));
      const config = configs.at(-1);
      assert.ok(config);
      assert.equal(JSON.parse(await config).security.auth.enforcedType, 'oauth-personal');
      const child = children.at(-1);
      assert.ok(child);
      const sent = child.sent as Array<{ method?: string; params?: { mcpServers?: Array<{ name: string }> } }>;
      assert.deepEqual(sent.find((message) => message.method === 'session/new')?.params?.mcpServers?.map((server) => server.name), ['berry']);
   } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousOverride === undefined) delete process.env.BERRY_GEMINI_CLI_PATH;
      else process.env.BERRY_GEMINI_CLI_PATH = previousOverride;
      if (previous === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = previous;
      await adapter.disconnect();
      await rm(directory, { recursive: true, force: true });
   }
});

test('Gemini CLI rejects an API token without starting a subprocess', async () => {
   const adapter = new GeminiAgentAdapter({ launcher: () => { throw new Error('must not start'); } });
   const key = { ...credential, type: 'api_key' as const, token: 'not-a-cli-login' };
   assert.equal((await adapter.connectionStatus(key)).status, 'missing');
   await assert.rejects(adapter.discoverModels(key), /Sign in/);
});
