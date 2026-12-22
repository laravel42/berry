import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCommandTool, waitForCommandTool } from './command-tool.ts';
import { CommandJobs } from './command-jobs.ts';
import { ExecutionUnavailable, type ExecEvent, type ExecutionSession } from '../../execution/driver.ts';
import type { RunLedger } from '../../runs/ledger.ts';
import { StateStore, type ToolContext } from '@strands-agents/sdk';
import { WORKDIR_KEY } from './command-tool.ts';

/**
 * The tool that turns a run into something you can watch.
 *
 * The ledger and the session are both fakes, so these run offline. What they
 * pin is the behaviour a live run depends on: a failing command reaching the
 * model as a result, the command itself reaching the log, and neither the
 * ledger nor the prompt being drowned by a noisy build.
 */

interface Recorded {
   type: 'started' | 'output' | 'completed';
   [key: string]: unknown;
}

function fakeLedger(): { ledger: RunLedger; events: Recorded[] } {
   const events: Recorded[] = [];
   const ledger = {
      appendCommandStarted: async (_runId: string, params: object) => {
         events.push({ type: 'started', ...params });
      },
      appendCommandOutput: async (_runId: string, params: object) => {
         events.push({ type: 'output', ...params });
      },
      appendCommandCompleted: async (_runId: string, params: object) => {
         events.push({ type: 'completed', ...params });
      },
   } as unknown as RunLedger;
   return { ledger, events };
}

function fakeSession(events: ExecEvent[], onStream?: (command: string, options: unknown) => void) {
   return {
      id: 'run-1',
      exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      stream: (command: string, options?: unknown) => {
         onStream?.(command, options);
         return {
            async *[Symbol.asyncIterator]() {
               for (const event of events) yield event;
            },
         };
      },
      writeFile: async () => undefined,
      readFile: async () => '',
      stop: async () => undefined,
      destroy: async () => undefined,
   } satisfies ExecutionSession;
}

/** A clock that advances past the flush interval on every read. */
function tickingClock(): () => Date {
   let now = 0;
   return () => new Date((now += 1000));
}

function tool(session: ExecutionSession, ledger: RunLedger, clock = tickingClock()) {
   let counter = 0;
   return runCommandTool({
      ledger,
      runId: 'run-1',
      session: async () => session,
      newId: () => `cmd-${++counter}`,
      clock,
   });
}

/**
 * Invokes a tool the way the agent loop does.
 *
 * `invoke` rather than reaching for the callback: it is the entry point the
 * SDK actually uses, so a schema that stopped matching the arguments would
 * fail here too rather than only in production.
 */
async function call(
   t: ReturnType<typeof tool>,
   args: object,
   context?: Partial<Pick<ToolContext, 'cancelSignal'>> & { workdir?: string }
): Promise<Record<string, unknown>> {
   const invoke = (t as unknown as { invoke: (a: object, c?: unknown) => Promise<unknown> }).invoke;
   const toolContext = context
      ? {
           ...(context.cancelSignal ? { cancelSignal: context.cancelSignal } : {}),
           agent: { appState: new StateStore(context.workdir ? { [WORKDIR_KEY]: context.workdir } : {}) },
        }
      : undefined;
   return (await invoke.call(t, args, toolContext)) as Record<string, unknown>;
}

test('a failing command is a result the model can read, not an exception', async () => {
   // The whole reason the tool exists is to let an agent discover that the
   // tests failed. Throwing would hide it.
   const { ledger } = fakeLedger();
   const session = fakeSession([
      { type: 'start', seq: 0, command: 'pnpm test' },
      { type: 'stderr', seq: 1, data: 'error: type mismatch\n' },
      { type: 'exit', seq: 2, exitCode: 1 },
   ]);
   const result = await call(tool(session, ledger), { command: 'pnpm test' });
   assert.equal(result.exitCode, 1);
   assert.equal(result.stderr, 'error: type mismatch\n');
});

test('a clock that steps back under a command never yields a negative duration', async () => {
   // A container's wall clock is adjusted while it runs. A negative duration
   // is refused by the lifecycle schema, and that one frame failed a whole run.
   const { ledger, events } = fakeLedger();
   let now = 10_000;
   const backwards = () => new Date((now -= 250));
   await call(tool(fakeSession([{ type: 'exit', seq: 0, exitCode: 0 }]), ledger, backwards), { command: 'true' });
   const completed = events.find((event) => event.type === 'completed')!;
   assert.equal(completed.durationMs, 0);
});

test('the command is recorded verbatim, which the other tools never do', async () => {
   const { ledger, events } = fakeLedger();
   const session = fakeSession([{ type: 'exit', seq: 0, exitCode: 0 }]);
   await call(tool(session, ledger), { command: '  pnpm install --frozen-lockfile  ' });

   const started = events.find((event) => event.type === 'started');
   assert.equal(started?.command, 'pnpm install --frozen-lockfile');
   assert.equal(started?.commandId, 'cmd-1');
   const completed = events.find((event) => event.type === 'completed');
   assert.equal(completed?.command, 'pnpm install --frozen-lockfile');
});

test('the three events share a command id, so interleaved commands stay apart', async () => {
   const { ledger, events } = fakeLedger();
   const session = fakeSession([
      { type: 'stdout', seq: 0, data: 'x' },
      { type: 'exit', seq: 1, exitCode: 0 },
   ]);
   await call(tool(session, ledger), { command: 'echo x' });
   assert.deepEqual(
      events.map((event) => [event.type, event.commandId]),
      [
         ['started', 'cmd-1'],
         ['output', 'cmd-1'],
         ['completed', 'cmd-1'],
      ]
   );
});

test('output reaches the ledger on the stream it was written to', async () => {
   const { ledger, events } = fakeLedger();
   const session = fakeSession([
      { type: 'stdout', seq: 0, data: '84 passed\n' },
      { type: 'stderr', seq: 1, data: '1 flaky\n' },
      { type: 'exit', seq: 2, exitCode: 0 },
   ]);
   await call(tool(session, ledger), { command: 'pnpm test' });

   const output = events.filter((event) => event.type === 'output');
   assert.deepEqual(
      output.map((event) => [event.stream, event.text]),
      [
         ['stdout', '84 passed\n'],
         ['stderr', '1 flaky\n'],
      ]
   );
});

test('a noisy command does not become one ledger row per write', async () => {
   // A build emits thousands of small writes. One row each would make
   // run_events a character log.
   const { ledger, events } = fakeLedger();
   const chatty: ExecEvent[] = Array.from({ length: 200 }, (_unused, index) => ({
      type: 'stdout' as const,
      seq: index,
      data: 'x'.repeat(10),
   }));
   chatty.push({ type: 'exit', seq: 200, exitCode: 0 });

   // A clock that never advances, so only the size threshold can flush.
   const frozen = () => new Date(0);
   await call(tool(fakeSession(chatty), ledger, frozen), { command: 'pnpm build' });

   const rows = events.filter((event) => event.type === 'output').length;
   assert.ok(rows < 10, `expected coalescing, got ${rows} rows for 200 writes`);
   // Nothing was dropped on the way.
   const recorded = events
      .filter((event) => event.type === 'output')
      .map((event) => event.text as string)
      .join('');
   assert.equal(recorded.length, 2000);
});

test('a run away command is truncated in the ledger, and says so', async () => {
   const { ledger, events } = fakeLedger();
   const flood: ExecEvent[] = Array.from({ length: 40 }, (_unused, index) => ({
      type: 'stdout' as const,
      seq: index,
      data: 'y'.repeat(16 * 1024),
   }));
   flood.push({ type: 'exit', seq: 40, exitCode: 0 });

   const result = await call(tool(fakeSession(flood), ledger), { command: 'yes' });

   const recorded = events
      .filter((event) => event.type === 'output')
      .reduce((total, event) => total + (event.text as string).length, 0);
   assert.equal(recorded, 256 * 1024);
   assert.equal(events.find((event) => event.type === 'completed')?.truncated, true);
   assert.equal(result.note, 'output was truncated in the run log');
});

test('the model is handed both ends, because a failure explains itself at either one', async () => {
   const { ledger } = fakeLedger();
   const session = fakeSession([
      { type: 'stdout', seq: 0, data: 'Warning: the first error\n' },
      { type: 'stdout', seq: 1, data: 'a'.repeat(10_000) },
      { type: 'stdout', seq: 2, data: 'FAILED: the last line\n' },
      { type: 'exit', seq: 3, exitCode: 1 },
   ]);
   const result = await call(tool(session, ledger), { command: 'pnpm test' });

   const stdout = result.stdout as string;
   assert.ok(stdout.length < 7_000, 'the model was handed the whole log');
   assert.match(stdout, /^Warning: the first error/);
   assert.match(stdout, /FAILED: the last line\n$/);
   // Said plainly, so the model does not read a clipped log as the whole story.
   assert.match(stdout, /middle output omitted/);
});

test('a stream that never reports an exit is an error, not a success', async () => {
   const { ledger, events } = fakeLedger();
   const session = fakeSession([{ type: 'error', seq: 0, message: 'container evicted' }]);
   const result = await call(tool(session, ledger), { command: 'pnpm test' });

   assert.equal(result.exitCode, null);
   assert.equal(result.error, 'container evicted');
   // Still recorded: the run must show the command was attempted.
   assert.equal(events.find((event) => event.type === 'completed')?.exitCode, null);
});

test('a substrate that cannot give a workspace is reported, not thrown', async () => {
   // The agent should say so rather than retry a command that cannot run.
   const { ledger, events } = fakeLedger();
   const failing = runCommandTool({
      ledger,
      runId: 'run-1',
      session: async () => {
         throw new ExecutionUnavailable('no execution substrate is configured');
      },
      newId: () => 'cmd-1',
   });
   const result = await call(failing as ReturnType<typeof tool>, { command: 'pnpm test' });

   assert.equal(result.exitCode, null);
   assert.match(result.error as string, /no workspace is available/);
   // Nothing was recorded, because nothing ran.
   assert.deepEqual(events, []);
});

test('a search of the filesystem root is refused before it runs', async () => {
   const { ledger, events } = fakeLedger();
   let streamed = 0;
   const session = fakeSession([{ type: 'exit', seq: 0, exitCode: 0 }], () => {
      streamed += 1;
   });
   const installed = tool(session, ledger);
   const hunted = await call(installed, {
      command: "find / -maxdepth 8 -type d -name playwright-core -path '*node_modules*' 2>/dev/null | head",
   });
   assert.equal(hunted.exitCode, null);
   assert.match(hunted.error as string, /Do not search the filesystem/);
   const local = await call(installed, { command: 'find . -name package.json' });
   assert.equal(local.exitCode, 0);
   assert.equal(streamed, 1);
   assert.equal(events.some((event) => event.type === 'started' && event.command === 'find . -name package.json'), true);
});

test('a second install, a lockfile-only install, and deleting node_modules are refused before they run', async () => {
   const { ledger, events } = fakeLedger();
   let streamed = 0;
   const session = fakeSession([{ type: 'exit', seq: 0, exitCode: 0 }], () => {
      streamed += 1;
   });
   session.exec = async () => ({ stdout: 'yes', stderr: '', exitCode: 0 });
   const installed = tool(session, ledger);

   const again = await call(installed, { command: 'npm install next@14.2.32 --ignore-scripts && npm run build' });
   assert.equal(again.exitCode, null);
   assert.match(again.error as string, /already installed/);

   const lockfileOnly = await call(installed, {
      command: "cat > app/globals.css <<'EOF'\n:root { color: black; }\nEOF\nnpm install --package-lock-only",
   });
   assert.match(lockfileOnly.error as string, /package-lock-only/);

   const removed = await call(installed, { command: 'rm -rf node_modules .next && npm install' });
   assert.match(removed.error as string, /Do not delete node_modules/);

   // A file that only mentions the command is not an install.
   const documented = await call(installed, {
      command: "cat > README.md <<'EOF'\nRun npm install once.\nEOF",
   });
   assert.equal(documented.exitCode, 0);

   assert.equal(streamed, 1);
   assert.equal(events.filter((event) => event.type === 'started').length, 1);
});

test('the first install runs when the checkout has no node_modules', async () => {
   const { ledger } = fakeLedger();
   const session = fakeSession([{ type: 'exit', seq: 0, exitCode: 0 }]);
   const result = await call(tool(session, ledger), { command: 'npm ci' });
   assert.equal(result.exitCode, 0);
});

test('an empty command is refused before a workspace is opened', async () => {
   let opened = false;
   const { ledger } = fakeLedger();
   const refusing = runCommandTool({
      ledger,
      runId: 'run-1',
      session: async () => {
         opened = true;
         return fakeSession([]);
      },
      newId: () => 'cmd-1',
   });
   const result = await call(refusing as ReturnType<typeof tool>, { command: '   ' });
   assert.equal(result.exitCode, null);
   assert.equal(opened, false);
});

test('a working directory is passed through, and omitted when unset', async () => {
   const { ledger } = fakeLedger();
   const seen: unknown[] = [];
   const session = fakeSession([{ type: 'exit', seq: 0, exitCode: 0 }], (_command, options) =>
      seen.push(options)
   );

   await call(tool(session, ledger), { command: 'ls', cwd: '/workspace/repo' });
   await call(tool(session, ledger), { command: 'ls' });

   const cwds = seen.map((options) => (options as { cwd?: string }).cwd);
   assert.deepEqual(cwds, ['/workspace/repo', undefined]);
});

test('the run\'s cancellation reaches the command, not just the model call', async () => {
   // The gap this closes: the model loop only checks between events, and a
   // tool parked on `pnpm test` produces none for minutes. Without the signal
   // reaching the substrate the run reads as cancelled while the command runs
   // to completion in a container nobody will reap.
   const { ledger } = fakeLedger();
   const seen: unknown[] = [];
   const controller = new AbortController();
   const session = fakeSession([{ type: 'exit', seq: 0, exitCode: 0 }], (_command, options) =>
      seen.push(options)
   );

   await call(tool(session, ledger), { command: 'pnpm test' }, { cancelSignal: controller.signal });

   const passed = (seen[0] as { signal: AbortSignal }).signal;
   assert.equal(passed.aborted, false);
   controller.abort();
   assert.equal(passed.aborted, true, 'cancelling the run stops the command');
});

/** A command that runs until it is told to stop, then ends as a killed process does. */
function hangingSession(onStream?: (options: { signal: AbortSignal; timeoutMs?: number }) => void) {
   return {
      id: 'run-1',
      exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      stream: (_command: string, options?: unknown) => {
         const { signal } = options as { signal: AbortSignal };
         onStream?.(options as { signal: AbortSignal; timeoutMs?: number });
         return {
            async *[Symbol.asyncIterator]() {
               yield { type: 'stdout', seq: 0, data: 'Downloading Chromium 80%\n' } as ExecEvent;
               // A running child process keeps the event loop alive; the
               // interval stands in for it, so the limit's timer can fire.
               const alive = setInterval(() => undefined, 1_000);
               await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
               clearInterval(alive);
               yield { type: 'error', seq: 1, message: 'command ended by SIGKILL' } as ExecEvent;
               yield { type: 'exit', seq: 2, exitCode: 1 } as ExecEvent;
            },
         };
      },
      writeFile: async () => undefined,
      readFile: async () => '',
      stop: async () => undefined,
      destroy: async () => undefined,
   } satisfies ExecutionSession;
}

test('a command past its time limit is stopped, and the agent is told it ran out of time', async () => {
   const { ledger, events } = fakeLedger();
   let counter = 0;
   const limited = runCommandTool({
      ledger,
      runId: 'run-1',
      session: async () => hangingSession(),
      newId: () => `cmd-${++counter}`,
      clock: tickingClock(),
      timeoutMs: 20,
   });
   const result = await call(limited as ReturnType<typeof tool>, { command: 'npx playwright install chromium' });
   assert.equal(result.exitCode, null);
   assert.match(String(result.error), /was stopped/);
   assert.match(String(result.stdout), /Downloading Chromium/, 'what it printed is still handed back');
   assert.equal(events.find((event) => event.type === 'completed')?.exitCode, null);
});

test('the agent may give a long command more time, up to thirty minutes', async () => {
   const { ledger } = fakeLedger();
   const seen: Array<{ timeoutMs?: number }> = [];
   const session = fakeSession([{ type: 'exit', seq: 0, exitCode: 0 }], (_command, options) =>
      seen.push(options as { timeoutMs?: number })
   );
   await call(tool(session, ledger), { command: 'pnpm build' });
   await call(tool(session, ledger), { command: 'pnpm build', timeoutMinutes: 25 });
   // The workspace's own ceiling sits past the tool's, so the tool's is the one reported.
   assert.deepEqual(
      seen.map((options) => options.timeoutMs),
      [10 * 60_000 + 30_000, 25 * 60_000 + 30_000]
   );
   const refused = await call(tool(session, ledger), { command: 'pnpm build', timeoutMinutes: 45 }).catch(
      (error: unknown) => ({ error })
   );
   assert.ok('error' in refused || refused.status === 'error' || JSON.stringify(refused).includes('45'));
});

test('a cancelled command says so, rather than reporting a broken substrate', async () => {
   // The person asked for this. Reporting it as an infrastructure fault would
   // have the agent retry a command it was told to stop.
   const { ledger, events } = fakeLedger();
   const controller = new AbortController();
   const session = {
      id: 'run-1',
      exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      stream: () => ({
         async *[Symbol.asyncIterator]() {
            yield { type: 'stdout', seq: 0, data: 'building\n' } as ExecEvent;
            controller.abort();
            throw new Error('The operation was aborted');
         },
      }),
      writeFile: async () => undefined,
      readFile: async () => '',
      stop: async () => undefined,
      destroy: async () => undefined,
   } satisfies ExecutionSession;

   const result = await call(
      tool(session, ledger),
      { command: 'pnpm build' },
      { cancelSignal: controller.signal }
   );

   assert.equal(result.exitCode, null);
   assert.equal(result.error, 'the run was cancelled');
   // What it had produced is still part of the record.
   assert.equal(events.find((event) => event.type === 'output')?.text, 'building\n');
   assert.equal(events.find((event) => event.type === 'completed')?.exitCode, null);
});

test('a run that ends mid-command still gets a result, not an exception', async () => {
   // The ledger refuses an append to a terminal run, and a cancellation makes
   // the run terminal while the command is still draining. The tool owes the
   // model a result either way — throwing would surface the run's own ending
   // as a tool fault.
   const refusing = {
      appendCommandStarted: async () => undefined,
      appendCommandOutput: async () => {
         throw new Error('run is terminal');
      },
      appendCommandCompleted: async () => {
         throw new Error('run is terminal');
      },
   } as unknown as RunLedger;

   const session = fakeSession([
      { type: 'stdout', seq: 0, data: 'partial\n' },
      { type: 'exit', seq: 1, exitCode: 0 },
   ]);
   // A clock that never advances, so the only ledger write is the final flush
   // and the completion beside it — the two the tool makes after the command
   // is already over.
   const result = await call(tool(session, refusing, () => new Date(0)), {
      command: 'pnpm build',
   });
   assert.equal(result.exitCode, 0);
});

test('a command runs in the checkout when the run has one, unless told otherwise', async () => {
   // The tools are built before the repository is cloned, so the directory is
   // read from the agent's state at call time rather than fixed at
   // construction — which would always be the workspace root.
   const { ledger, events } = fakeLedger();
   const seen: unknown[] = [];
   const session = fakeSession([{ type: 'exit', seq: 0, exitCode: 0 }], (_command, options) =>
      seen.push(options)
   );

   await call(tool(session, ledger), { command: 'pnpm test' }, { workdir: 'circle' });
   await call(tool(session, ledger), { command: 'ls', cwd: 'elsewhere' }, { workdir: 'circle' });

   assert.deepEqual(
      seen.map((options) => (options as { cwd?: string }).cwd),
      ['circle', 'elsewhere']
   );
   assert.equal(events.find((event) => event.type === 'started')?.cwd, 'circle');
});

test('the byte caps are counted in UTF-8 bytes, and never split a character', async () => {
   // The caps are named in bytes but multibyte output is where code-unit
   // counting drifts: an emoji is one code point, two UTF-16 code units, and
   // four UTF-8 bytes. What must hold is that the ledger stays under its byte
   // budget, the model's tail stays under its own, and neither cut lands
   // mid-character and reaches a reader as a replacement char.
   const { ledger, events } = fakeLedger();
   // Each 🍓 is 4 UTF-8 bytes; enough of them to blow past both the 256 KiB
   // ledger cap and the 4 KiB model tail several times over.
   const flood: ExecEvent[] = Array.from({ length: 40 }, (_unused, index) => ({
      type: 'stdout' as const,
      seq: index,
      data: '🍓'.repeat(16 * 1024),
   }));
   flood.push({ type: 'exit', seq: 40, exitCode: 0 });

   const result = await call(tool(fakeSession(flood), ledger), { command: 'yes' });

   const recorded = events
      .filter((event) => event.type === 'output')
      .map((event) => event.text as string)
      .join('');
   // Under the byte budget, cut on a character boundary, so no U+FFFD.
   assert.ok(
      Buffer.byteLength(recorded, 'utf8') <= 256 * 1024,
      `ledger held ${Buffer.byteLength(recorded, 'utf8')} bytes, over the cap`
   );
   assert.ok(!recorded.includes('\uFFFD'), 'the ledger cut a multibyte character');
   assert.equal(events.find((event) => event.type === 'completed')?.truncated, true);
   assert.equal(result.note, 'output was truncated in the run log');

   // What the model gets is bounded in bytes too, and equally char-safe.
   const stdout = result.stdout as string;
   const body = stdout.replace('\n…middle output omitted…\n', '');
   assert.ok(
      Buffer.byteLength(body, 'utf8') <= 6 * 1024,
      `model output held ${Buffer.byteLength(body, 'utf8')} bytes, over the cap`
   );
   assert.ok(!stdout.includes('\uFFFD'), 'the model output cut a multibyte character');
   assert.match(stdout, /middle output omitted/);
});

test('accented multibyte output survives to the model tail intact', async () => {
   // A smaller case that fits under both caps: nothing is dropped, and the
   // accented text round-trips without a replacement char.
   const { ledger } = fakeLedger();
   const session = fakeSession([
      { type: 'stdout', seq: 0, data: 'café — naïve — résumé\n' },
      { type: 'exit', seq: 1, exitCode: 0 },
   ]);
   const result = await call(tool(session, ledger), { command: 'echo' });
   assert.equal(result.stdout, 'café — naïve — résumé\n');
   assert.ok(!(result.stdout as string).includes('\uFFFD'));
});

test('a quiet command beats progress while it runs, and stops when it ends', async () => {
   const { runInWorkspace } = await import('./command-tool.ts');
   let beats = 0;
   const ledger = {
      appendCommandStarted: async () => undefined,
      appendCommandOutput: async () => undefined,
      appendCommandCompleted: async () => undefined,
      appendProgress: async () => {
         beats += 1;
      },
   };
   const session = {
      ...fakeSession([]),
      stream: () => ({
         async *[Symbol.asyncIterator]() {
            await new Promise((resolve) => setTimeout(resolve, 80));
            yield { type: 'exit', exitCode: 0 } as ExecEvent;
         },
      }),
   } satisfies ExecutionSession;
   const result = await runInWorkspace(
      { ledger, runId: 'run-1', session: async () => session, newId: () => 'cmd-1', progressIntervalMs: 15 },
      { command: 'sleep 1', limitMs: 60_000 }
   );
   assert.equal('exitCode' in result && result.exitCode, 0);
   assert.ok(beats >= 2, `beat ${beats} times`);
   const after = beats;
   await new Promise((resolve) => setTimeout(resolve, 50));
   assert.equal(beats, after, 'no beat after the command ended');
});

/** A session whose command prints, then takes `ms` to exit. */
function slowSession(ms: number): ExecutionSession {
   return {
      ...fakeSession([]),
      stream: () => ({
         async *[Symbol.asyncIterator]() {
            yield { type: 'stdout', data: 'building…\n' } as ExecEvent;
            await new Promise((resolve) => setTimeout(resolve, ms));
            yield { type: 'stdout', data: 'tests pass\n' } as ExecEvent;
            yield { type: 'exit', exitCode: 0 } as ExecEvent;
         },
      }),
   };
}

test('on a runtime that caps each call, a long command answers with a job and runs on until wait_for_command collects it', async () => {
   const { ledger } = fakeLedger();
   const jobs = new CommandJobs(100);
   const runCommand = runCommandTool({ ledger, runId: 'run-1', session: async () => slowSession(400), newId: () => 'c1', clock: tickingClock(), jobs });
   const wait = waitForCommandTool(jobs);

   const first = await call(runCommand as ReturnType<typeof tool>, { command: 'bun run test' });
   assert.equal(first.status, 'running');
   assert.equal(first.jobId, 'cmd-1');
   assert.match(String(first.stdoutSoFar), /building/);

   let result = await call(wait as unknown as ReturnType<typeof tool>, { jobId: 'cmd-1' });
   for (let i = 0; i < 10 && result.status === 'running'; i += 1) {
      result = await call(wait as unknown as ReturnType<typeof tool>, { jobId: 'cmd-1' });
   }
   assert.equal(result.exitCode, 0);
   assert.match(String(result.stdout), /tests pass/);

   const gone = await call(wait as unknown as ReturnType<typeof tool>, { jobId: 'cmd-1' });
   assert.match(String(gone.error), /No running command/);
});

test('a command that ends inside the window answers at once, as without jobs', async () => {
   const { ledger } = fakeLedger();
   const jobs = new CommandJobs(1_000);
   const runCommand = runCommandTool({ ledger, runId: 'run-1', session: async () => slowSession(10), newId: () => 'c1', clock: tickingClock(), jobs });
   const result = await call(runCommand as ReturnType<typeof tool>, { command: 'echo hi' });
   assert.equal(result.exitCode, 0);
   assert.equal(result.status, undefined);
});

test('a command gets the run\'s base commit in its environment', async () => {
   const { ledger } = fakeLedger();
   let seen: unknown;
   const session = fakeSession([{ type: 'exit', seq: 0, exitCode: 0 }], (_command, options) => {
      seen = (options as { env?: unknown }).env;
   });
   let counter = 0;
   const base = 'b'.repeat(40);
   const withBase = runCommandTool({
      ledger,
      runId: 'run-1',
      session: async () => session,
      newId: () => `cmd-${++counter}`,
      clock: tickingClock(),
      env: { BERRY_BASE_COMMIT: base },
   });
   await call(withBase, { command: 'pnpm test' });
   assert.deepEqual(seen, { BERRY_BASE_COMMIT: base });
});

test('every run_command executes with pipefail, while the ledger keeps the command as written', async () => {
   const { ledger, events } = fakeLedger();
   let streamed: string | null = null;
   const session = fakeSession([{ type: 'exit', seq: 1, exitCode: 0 }], (command) => { streamed = command; });
   const result = await call(tool(session, ledger), { command: 'false | true' });
   const executed = streamed as string | null;
   assert.ok(executed, 'the session was streamed a command');
   assert.equal(executed.startsWith('set -o pipefail\n'), true, 'the executed command carries pipefail');
   assert.ok(executed.endsWith('false | true'));
   const started = events.find((event) => event.type === 'started');
   assert.equal(started?.command, 'false | true', 'the ledger records what the agent wrote');
   assert.equal(result.exitCode, 0, 'the fake session decides the exit code; the pipefail prefix is what the real shell runs');
});


test('a test command is refused while Berry runs the checks at the end of the turn', async () => {
   const { ledger, events } = fakeLedger();
   const session = fakeSession([{ type: 'exit', seq: 0, exitCode: 0 }]);
   const t = runCommandTool({
      ledger,
      runId: 'run-1',
      session: async () => session,
      newId: () => 'cmd-1',
      clock: tickingClock(),
      checks: () => ['bun run test:server'],
   });
   const result = await call(t, { command: 'bun test' });
   assert.equal(result.exitCode, null);
   assert.match(String(result.error), /Do not run tests/);
   assert.match(String(result.error), /bun run test:server/);
   assert.equal(events.length, 0);
});

test('without checks a test command still runs', async () => {
   const { ledger, events } = fakeLedger();
   const session = fakeSession([{ type: 'exit', seq: 0, exitCode: 0 }]);
   const result = await call(tool(session, ledger), { command: 'bun test' });
   assert.equal(result.exitCode, 0);
   assert.ok(events.some((event) => event.type === 'started'));
});

test('a build still runs while the checks are enforced', async () => {
   const { ledger, events } = fakeLedger();
   const session = fakeSession([{ type: 'exit', seq: 0, exitCode: 0 }]);
   const t = runCommandTool({
      ledger,
      runId: 'run-1',
      session: async () => session,
      newId: () => 'cmd-1',
      clock: tickingClock(),
      checks: () => ['bun run test:server'],
   });
   const result = await call(t, { command: 'npm run build' });
   assert.equal(result.exitCode, 0);
   assert.ok(events.some((event) => event.type === 'started'));
});
