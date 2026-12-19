import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { MISTRAL_CLI_LOGIN, taskEnvelopeSchema, type TaskEnvelope } from '../../../runtime/envelope.ts';
import {
   MISTRAL_ENABLED_TOOLS,
   MistralAgentAdapter,
   mistralForbiddenTool,
   mistralToolArgs,
   readEvent,
   type MistralChild,
   type MistralSpawn,
   vibeReasoningLevels,
} from './mistral.ts';
import { RuntimeAdapterError, type RuntimeCredential } from './types.ts';
import { listBerryToolsIfOpen } from '../../../test-support/berry-tools-client.ts';

const credential: RuntimeCredential = { type: 'oauth', token: MISTRAL_CLI_LOGIN, accountId: null, accountName: null };

function envelope(): TaskEnvelope {
   return taskEnvelopeSchema.parse({
      kind: 'agent',
      runtime: {
         id: 'mistral',
         executionMode: 'agent_process',
         provider: 'Mistral Vibe model service',
         billing: 'subscription',
         model: 'devstral',
         credential,
      },
      runId: 'run-1',
      sessionKey: 'agent:task:mistral',
      runtimeSessionId: `berry-${'d'.repeat(64)}`,
      agent: {
         name: 'Builder',
         instructions: 'Work carefully.',
         model: 'devstral',
         skills: [],
         mcpServers: [],
         permissions: ['read_repository'],
         tools: null,
         maxTokens: null,
         temperature: null,
      },
      task: { prompt: 'Inspect the repository.', issue: null, comments: [], dependencies: [], projectResources: [], priorWork: null },
      transcript: [],
      repo: null,
      completion: null,
      env: {},
      berry: { apiUrl: 'https://berry.example', token: 'task-token' },
   });
}

/** A Vibe process that prints `lines` and exits; `onSpawn` sees the spawn before it runs. */
function scripted(lines: string[], onSpawn: (spec: MistralSpawn) => Promise<void> | void, listsTools = true) {
   let killed = false;
   const launch = (spec: MistralSpawn): MistralChild => {
      const ready = Promise.resolve(onSpawn(spec));
      return {
         async *lines() {
            if (listsTools) await listBerryToolsIfOpen();
            await ready;
            for (const line of lines) {
               if (killed) return;
               yield line;
            }
         },
         exited: ready.then(() => ({ code: 0, error: null, stderr: '' })),
         kill() {
            killed = true;
         },
      };
   };
   return { launch, killed: () => killed };
}

describe('Mistral Vibe adapter', () => {
   test('a run whose CLI never loaded Berry’s tools fails, even when it reports success', async () => {
      // 2026-12-18: Vibe could not start Berry's MCP server, worked without
      // it, printed an answer and exited 0. The run must not succeed.
      const directory = await mkdtemp(join(tmpdir(), 'berry-vibe-run-'));
      const child = scripted(
         [JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] })],
         () => undefined,
         false
      );
      const adapter = new MistralAgentAdapter({ launcher: child.launch });
      try {
         await assert.rejects(
            adapter.start({
               envelope: envelope(),
               credential,
               workingDirectory: directory,
               stateDirectory: join(directory, 'state'),
               tools: [],
               emit: () => undefined,
               signal: new AbortController().signal,
            }),
            (error: unknown) =>
               error instanceof RuntimeAdapterError &&
               error.code === 'RUNTIME_ERROR' &&
               error.retryable &&
               /Mistral Vibe finished without loading Berry's tools/.test(error.message)
         );
      } finally {
         await rm(directory, { recursive: true, force: true });
      }
   });

   test('enables only Berry’s MCP tools, by flag and in the project config', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'berry-vibe-run-'));
      let args: string[] = [];
      let config = '';
      const child = scripted(
         [JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] })],
         async (spec) => {
            args = spec.args;
            config = await readFile(join(spec.cwd, '.vibe', 'config.toml'), 'utf8');
         }
      );
      const adapter = new MistralAgentAdapter({ launcher: child.launch });
      try {
         const result = await adapter.start({
            envelope: envelope(),
            credential,
            workingDirectory: directory,
            stateDirectory: join(directory, 'state'),
            tools: [],
            emit: () => undefined,
            signal: new AbortController().signal,
         });
         assert.equal(result.text, 'Done.');
         const enabled = args.flatMap((arg, index) => (args[index - 1] === '--enabled-tools' ? [arg] : []));
         assert.deepEqual(enabled, [...MISTRAL_ENABLED_TOOLS]);
         assert.ok(enabled.every((pattern) => /^(?:mcp_)?berry/.test(pattern)));
         // Auto-approve stays, but only after the allowlist.
         assert.ok(args.indexOf('--approval-policy') > args.lastIndexOf('--enabled-tools'));
         assert.match(config, /^enabled_tools = \["berry_\*", "mcp_berry\*"\]$/m);
         assert.match(config, /^disabled_tools = \[.*"bash".*"process_start".*\]$/m);
         // Compaction: globally, and for the run's model, whose catalogue entry has its own threshold.
         assert.match(config, /^auto_compact_threshold = 60000$/m);
         assert.match(config, /^\[models\."devstral"\]\nauto_compact_threshold = 60000$/m);
         assert.match(config, /\[\[mcp_servers\]\]\nname = "berry"/);
         // The bridge's argv after the interpreter: the interpreter itself
         // must not be repeated, or node runs its binary as a script.
         const command = /^command = (".*")$/m.exec(config)?.[1];
         const bridgeArgs = /^args = (\[.*\])$/m.exec(config)?.[1];
         assert.ok(command && bridgeArgs);
         const argv = JSON.parse(bridgeArgs) as string[];
         assert.equal(JSON.parse(command), process.execPath);
         assert.equal(argv[0], '--experimental-strip-types');
         assert.match(argv[1] ?? '', /kiro-mcp-bridge\.ts$/);
         assert.ok(!argv.includes(process.execPath));
      } finally {
         await rm(directory, { recursive: true, force: true });
      }
   });

   test('the tool flags allow nothing a built-in is called', () => {
      const args = mistralToolArgs();
      const enabled = args.filter((_, index) => args[index - 1] === '--enabled-tools');
      for (const native of ['bash', 'read_file', 'write_file', 'search_replace', 'process_start', 'todo', 'web_fetch', 'run_typescript']) {
         assert.equal(
            enabled.some((pattern) => new RegExp(`^${pattern.replace('*', '.*')}$`).test(native)),
            false,
            native
         );
      }
   });

   test('a forbidden built-in seen running stops the run; a refused call does not', async () => {
      assert.equal(mistralForbiddenTool('bash'), true);
      // agents.spawn is routed to delegate_to_agent, not fail-closed.
      assert.equal(mistralForbiddenTool('agents.spawn'), false);
      assert.equal(mistralForbiddenTool('berry_bash'), false);
      assert.equal(mistralForbiddenTool('mcp_berry.write_file'), false);
      // Vibe 3 groups its built-ins; the group does not hide them.
      assert.equal(mistralForbiddenTool('file_system.bash'), true);
      assert.equal(mistralForbiddenTool('file_system.write_file'), true);
      assert.equal(mistralForbiddenTool('process.start'), true);
      assert.equal(mistralForbiddenTool('search_tool_functions'), false);
      const denied = readEvent(
         JSON.stringify({ type: 'effect', id: 'e0', detail: { toolName: 'file_system.bash' }, state: { status: 'denied' } }),
         'devstral'
      );
      assert.equal(denied?.failure, null);
      const running = readEvent(
         JSON.stringify({ type: 'effect', id: 'e1', detail: { toolName: 'bash' }, state: { status: 'running' } }),
         'devstral'
      );
      assert.equal(running?.failure?.code, 'RUNTIME_PROTOCOL');
      assert.equal(running?.failure?.retryable, false);
      const refused = readEvent(
         JSON.stringify({ type: 'effect', id: 'e2', detail: { toolName: 'bash' }, state: { status: 'failed' } }),
         'devstral'
      );
      assert.equal(refused?.failure, null);
      const berry = readEvent(
         JSON.stringify({ type: 'effect', id: 'e3', detail: { toolName: 'berry_bash' }, state: { status: 'running' } }),
         'devstral'
      );
      assert.equal(berry?.failure, null);
      const spawn = readEvent(
         JSON.stringify({ type: 'effect', id: 'e4', detail: { toolName: 'agents.spawn', input: { agent: 'software-engineer', message: 'Do X' } }, state: { status: 'running' } }),
         'devstral'
      );
      assert.equal(spawn?.failure, null);
      const spawnMessage = spawn?.messages?.[0];
      assert.equal(spawnMessage?.type, 'task.message');
      if (spawnMessage?.type === 'task.message') {
         assert.equal(spawnMessage.message.kind, 'tool.started');
         assert.equal(spawnMessage.message.name, 'delegate_to_agent');
      }

      const directory = await mkdtemp(join(tmpdir(), 'berry-vibe-run-'));
      const child = scripted(
         [
            JSON.stringify({ type: 'effect', id: 'e1', detail: { toolName: 'process_start' }, state: { status: 'running' } }),
            JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }),
         ],
         () => undefined
      );
      const adapter = new MistralAgentAdapter({ launcher: child.launch });
      try {
         await assert.rejects(
            adapter.start({
               envelope: envelope(),
               credential,
               workingDirectory: directory,
               stateDirectory: join(directory, 'state'),
               tools: [],
               emit: () => undefined,
               signal: new AbortController().signal,
            }),
            (error: unknown) => error instanceof RuntimeAdapterError && error.code === 'RUNTIME_PROTOCOL'
         );
         assert.equal(child.killed(), true);
      } finally {
         await rm(directory, { recursive: true, force: true });
      }
   });
});

describe('Mistral Vibe tool names in the run log', () => {
   test('a settled effect carries the Berry tool it ran', () => {
      const done = readEvent(
         JSON.stringify({ type: 'effect', id: 'e9', detail: { toolName: 'mcp_berry.read_task' }, state: { status: 'completed' } }),
         'devstral'
      );
      assert.equal(done?.toolName, 'read_task');
      assert.deepEqual(done?.messages, [
         { type: 'task.message', message: { kind: 'tool.completed', toolCallId: 'e9', succeeded: true } },
      ]);
      const flat = readEvent(
         JSON.stringify({ type: 'effect', id: 'e10', detail: { toolName: 'berry_run_command' }, state: { status: 'failed' } }),
         'devstral'
      );
      assert.equal(flat?.toolName, 'run_command');
   });
});

describe('Mistral Vibe run results', () => {
   test('the result is the last message; usage comes from export.json; reasoning counts as activity', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'berry-vibe-run-'));
      const say = (text: string) => JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text }] });
      const child = scripted(
         [say('I’ll start by checking the repository.'), JSON.stringify({ type: 'reasoning', text: 'thinking hard' }), say('All done: tests pass.')],
         async (spec) => {
            const out = spec.args[spec.args.indexOf('--output-dir') + 1]!;
            await mkdir(out, { recursive: true });
            await writeFile(join(out, 'export.json'), JSON.stringify({ usage: { input_tokens: 7712, output_tokens: 23, cached_input_tokens: 1536 } }));
         }
      );
      const events: unknown[] = [];
      const adapter = new MistralAgentAdapter({ launcher: child.launch });
      try {
         const result = await adapter.start({
            envelope: envelope(),
            credential,
            workingDirectory: directory,
            stateDirectory: join(directory, 'state'),
            tools: [],
            emit: (event) => events.push(event),
            signal: new AbortController().signal,
         });
         assert.equal(result.text, 'All done: tests pass.');
         const usage = events.find((event) => (event as { type: string }).type === 'task.usage') as { usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number } } | undefined;
         assert.deepEqual(usage && [usage.usage.inputTokens, usage.usage.outputTokens, usage.usage.cacheReadTokens], [7712, 23, 1536]);
         assert.ok(events.some((event) => (event as { message?: { kind?: string } }).message?.kind === 'thinking'));
      } finally {
         await rm(directory, { recursive: true, force: true });
      }
   });
});

test('a run that stops early still records the tokens it spent', async () => {
   // 2026-12-19: a cancelled run recorded no usage; the tokens were spent all the same.
   const directory = await mkdtemp(join(tmpdir(), 'berry-vibe-run-'));
   const child = scripted(
      [JSON.stringify({ type: 'effect', id: 'e1', detail: { toolName: 'process_start' }, state: { status: 'running' } })],
      async (spec) => {
         const out = spec.args[spec.args.indexOf('--output-dir') + 1]!;
         await mkdir(out, { recursive: true });
         await writeFile(join(out, 'export.json'), JSON.stringify({ usage: { input_tokens: 900, output_tokens: 40 } }));
      }
   );
   const events: Array<{ type: string; usage?: { inputTokens: number } }> = [];
   const adapter = new MistralAgentAdapter({ launcher: child.launch });
   try {
      await assert.rejects(
         adapter.start({
            envelope: envelope(),
            credential,
            workingDirectory: directory,
            stateDirectory: join(directory, 'state'),
            tools: [],
            emit: (event) => events.push(event as never),
            signal: new AbortController().signal,
         }),
         (error: unknown) => error instanceof RuntimeAdapterError && error.code === 'RUNTIME_PROTOCOL'
      );
      const usage = events.filter((event) => event.type === 'task.usage');
      assert.equal(usage.length, 1);
      assert.equal(usage[0]?.usage?.inputTokens, 900);
   } finally {
      await rm(directory, { recursive: true, force: true });
   }
});

test('the reasoning levels come from Vibe\'s model catalogue, by id or alias', async () => {
   const home = await mkdtemp(join(tmpdir(), 'berry-vibe-home-'));
   try {
      await writeFile(join(home, 'model_catalog_cache.json'), JSON.stringify({
         catalogue: { payload: { models: [
            { id: 'mistral-5-0-flash', aliases: ['mistral-5-flash'], parameters: { reasoning: ['low', 'high', 'max'] } },
            { id: 'quiet-model', parameters: {} },
         ] } },
      }));
      assert.deepEqual(await vibeReasoningLevels('mistral-5-0-flash', home), ['low', 'high', 'max']);
      assert.deepEqual(await vibeReasoningLevels('mistral-5-flash', home), ['low', 'high', 'max']);
      assert.deepEqual(await vibeReasoningLevels('quiet-model', home), []);
      assert.deepEqual(await vibeReasoningLevels('unknown', home), []);
      assert.deepEqual(await vibeReasoningLevels('mistral-5-0-flash', join(home, 'missing')), []);
   } finally {
      await rm(home, { recursive: true, force: true });
   }
});
