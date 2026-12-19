import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tool, type ToolContext } from '@strands-agents/sdk';
import { z } from 'zod';
import { framingFor, type McpFraming } from './claude-mcp-bridge.ts';
import { BerryMcpHost, bridgeLaunch, startBerryTools } from './kiro-mcp.ts';
import { bridgeLogPath } from './mcp-bridge-socket.ts';
import { RuntimeAdapterError } from './types.ts';

const LINE_BRIDGE = fileURLToPath(new URL('./kiro-mcp-bridge.ts', import.meta.url));
const FRAMED_BRIDGE = fileURLToPath(new URL('./claude-mcp-bridge.ts', import.meta.url));

function socketPath(): string {
   return join('/tmp', `berry-bridge-test-${randomBytes(6).toString('hex')}.sock`);
}

/** Runs a bridge, writes one initialize request, and returns its first reply line (or exit). */
function ask(bridge: string, socket: string, attempts?: number): Promise<{ reply: string | null; code: number | null }> {
   return new Promise((resolve) => {
      const child = spawn(process.execPath, ['--experimental-strip-types', bridge, socket], {
         stdio: ['pipe', 'pipe', 'pipe'],
         // A test of a socket nobody serves gives up after a few tries, not twenty.
         env: attempts ? { ...process.env, BERRY_BRIDGE_CONNECT_ATTEMPTS: String(attempts) } : process.env,
      });
      let out = '';
      let settled = false;
      const finish = (value: { reply: string | null; code: number | null }) => {
         if (settled) return;
         settled = true;
         child.kill();
         resolve(value);
      };
      child.stdout.on('data', (chunk: Buffer) => {
         out += chunk.toString('utf8');
         const newline = out.indexOf('\n');
         if (newline !== -1) finish({ reply: out.slice(0, newline), code: null });
      });
      child.on('exit', (code) => finish({ reply: null, code }));
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
   });
}

describe('MCP bridges', () => {
   for (const [label, bridge] of [
      ['line bridge', LINE_BRIDGE],
      ['framed bridge', FRAMED_BRIDGE],
   ] as const) {
      it(`${label}: holds requests until a late socket comes up`, async () => {
         const path = socketPath();
         const host = new BerryMcpHost(path, [], process.cwd(), new AbortController().signal);
         const asked = ask(bridge, path);
         await new Promise((resolve) => setTimeout(resolve, 400));
         await host.listen();
         try {
            const { reply } = await asked;
            assert.ok(reply, 'the bridge answered');
            assert.equal(JSON.parse(reply).result.serverInfo.name, 'berry');
         } finally {
            await host.close();
         }
      });

      it(`${label}: leaves the reason next to a socket it cannot reach`, async () => {
         const path = socketPath();
         try {
            const { code } = await ask(bridge, path, 2);
            assert.equal(code, 1);
            const log = await readFile(bridgeLogPath(path), 'utf8');
            assert.match(log, /could not reach Berry's tool host/);
            assert.match(log, /ENOENT/);
         } finally {
            await rm(bridgeLogPath(path), { force: true });
         }
      });
   }
});

describe('BerryMcpHost connection supervision', () => {
   it('stops the CLI with the bridge reason when the bridge could not connect', async () => {
      const path = socketPath();
      const host = new BerryMcpHost(path, [], process.cwd(), new AbortController().signal);
      await host.listen();
      let stopped = false;
      host.superviseConnection('Test CLI', () => {
         stopped = true;
      });
      try {
         // What a bridge writes when it gives up.
         await import('./mcp-bridge-socket.ts').then((bridge) => bridge.reportBridgeFailure(path, 'connect EACCES test'));
         await new Promise((resolve) => setTimeout(resolve, 800));
         assert.equal(stopped, true);
         assert.throws(
            () => host.throwIfToolsUnreachable(),
            (error: unknown) =>
               error instanceof RuntimeAdapterError &&
               error.code === 'RUNTIME_ERROR' &&
               error.retryable &&
               /Test CLI could not load Berry's tools: .*connect EACCES test/.test(error.message)
         );
      } finally {
         await host.close();
      }
   });

   it('stops the CLI when it never lists the tools in time', async () => {
      const path = socketPath();
      const host = new BerryMcpHost(path, [], process.cwd(), new AbortController().signal);
      await host.listen();
      let stopped = false;
      host.superviseConnection('Test CLI', () => {
         stopped = true;
      }, 100);
      try {
         await new Promise((resolve) => setTimeout(resolve, 400));
         assert.equal(stopped, true);
         assert.throws(() => host.throwIfToolsUnreachable(), /Test CLI did not load Berry's tools within/);
      } finally {
         await host.close();
      }
   });

   it('stands down once the CLI lists the tools', async () => {
      const path = socketPath();
      const host = new BerryMcpHost(path, [], process.cwd(), new AbortController().signal);
      await host.listen();
      let stopped = false;
      host.superviseConnection('Test CLI', () => {
         stopped = true;
      }, 300);
      try {
         const listed = await new Promise<string>((resolve) => {
            const child = spawn(process.execPath, ['--experimental-strip-types', LINE_BRIDGE, path], { stdio: ['pipe', 'pipe', 'ignore'] });
            child.stdout.on('data', (chunk: Buffer) => {
               child.kill();
               resolve(chunk.toString('utf8'));
            });
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
         });
         assert.match(listed, /"tools"/);
         await new Promise((resolve) => setTimeout(resolve, 500));
         assert.equal(host.toolsListed, true);
         assert.equal(stopped, false);
         host.throwIfToolsUnreachable();
      } finally {
         await host.close();
      }
   });
});

describe('BerryMcpHost.verifyBridge', () => {
   for (const kind of ['line', 'framed'] as const) {
      it(`accepts the ${kind} bridge as every adapter launches it`, async () => {
         const path = socketPath();
         const host = new BerryMcpHost(path, [], process.cwd(), new AbortController().signal);
         await host.listen();
         try {
            const launch = bridgeLaunch(kind, path);
            assert.equal(launch.command, process.execPath);
            assert.ok(!launch.args.includes(process.execPath), 'args never repeat the interpreter');
            await host.verifyBridge(launch, 'Test CLI');
            assert.equal(host.toolsListed, false, 'the check is not the CLI listing tools');
         } finally {
            await host.close();
         }
      });
   }

   it('refuses a command line that repeats the interpreter, before the CLI runs', async () => {
      const path = socketPath();
      const host = new BerryMcpHost(path, [], process.cwd(), new AbortController().signal);
      await host.listen();
      try {
         const good = bridgeLaunch('line', path);
         await assert.rejects(
            host.verifyBridge({ command: good.command, args: [good.command, ...good.args] }, 'Test CLI'),
            (error: unknown) =>
               error instanceof RuntimeAdapterError &&
               error.code === 'RUNTIME_PROTOCOL' &&
               /Berry could not start its tools for Test CLI/.test(error.message)
         );
      } finally {
         await host.close();
      }
   });
});

describe('startBerryTools', () => {
   it('sweeps tool sockets nothing serves, and leaves live ones', async () => {
      const stale = socketPath();
      await writeFile(stale, '');
      await writeFile(bridgeLogPath(stale), 'old failure\n');
      const livePath = socketPath();
      const live = new BerryMcpHost(livePath, [], process.cwd(), new AbortController().signal);
      await live.listen();
      const host = await startBerryTools({
         runtimeName: 'Test CLI',
         bridge: 'line',
         socketPath: socketPath(),
         tools: [],
         workingDirectory: process.cwd(),
         signal: new AbortController().signal,
         heartbeat: () => undefined,
      });
      try {
         for (let i = 0; i < 50; i += 1) {
            if (await access(stale).then(() => false, () => true)) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
         }
         await assert.rejects(access(stale), 'the dead socket is gone');
         await assert.rejects(access(bridgeLogPath(stale)), 'with its bridge log');
         await access(livePath);
         await live.close();
      } finally {
         await host.close();
         await rm(stale, { force: true });
      }
   });
});

describe('BerryMcpHost answers calls concurrently', () => {
   const slowAndFast = (seen: { aborted: boolean }) => [
      tool({
         name: 'slow',
         description: 'slow',
         inputSchema: z.object({}),
         callback: (_input: unknown, context?: ToolContext) =>
            new Promise<string>((resolve) => {
               const timer = setTimeout(() => resolve('slow done'), 2_000);
               context?.cancelSignal?.addEventListener('abort', () => {
                  clearTimeout(timer);
                  seen.aborted = true;
                  resolve('slow stopped');
               });
            }),
      }),
      tool({ name: 'fast', description: 'fast', inputSchema: z.object({}), callback: async () => 'fast done' }),
   ];

   /** Spawns a bridge and collects the ids of the answers, in the order they arrive. */
   function bridgeSession(bridge: string, path: string) {
      const child = spawn(process.execPath, ['--experimental-strip-types', bridge, path], { stdio: ['pipe', 'pipe', 'ignore'] });
      const answers: unknown[] = [];
      let buffer = '';
      child.stdout.on('data', (chunk: Buffer) => {
         buffer += chunk.toString('utf8');
         let newline = buffer.indexOf('\n');
         while (newline !== -1) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (line.startsWith('{')) answers.push((JSON.parse(line) as { id: unknown }).id);
            newline = buffer.indexOf('\n');
         }
      });
      const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
      const until = async (count: number) => {
         for (let i = 0; i < 150 && answers.length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      };
      return { child, answers, send, until };
   }

   for (const [label, bridge] of [
      ['line bridge', LINE_BRIDGE],
      ['framed bridge', FRAMED_BRIDGE],
   ] as const) {
      it(`${label}: a slow call does not hold up a fast one`, async () => {
         const path = socketPath();
         const seen = { aborted: false };
         const host = new BerryMcpHost(path, slowAndFast(seen), process.cwd(), new AbortController().signal);
         await host.listen();
         const session = bridgeSession(bridge, path);
         try {
            session.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow', arguments: {} } });
            session.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fast', arguments: {} } });
            await session.until(1);
            assert.deepEqual(session.answers, [2], 'the fast call answered while the slow one still ran');
         } finally {
            session.child.kill();
            await host.close();
         }
      });
   }

   it('a call the CLI cancels is stopped', async () => {
      const path = socketPath();
      const seen = { aborted: false };
      const host = new BerryMcpHost(path, slowAndFast(seen), process.cwd(), new AbortController().signal);
      await host.listen();
      const session = bridgeSession(LINE_BRIDGE, path);
      try {
         session.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'slow', arguments: {} } });
         await new Promise((resolve) => setTimeout(resolve, 300));
         session.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7, reason: 'timeout' } });
         await session.until(1);
         assert.equal(seen.aborted, true, 'the tool saw its call cancelled');
         assert.deepEqual(session.answers, [7]);
      } finally {
         session.child.kill();
         await host.close();
      }
   });
});

describe('framingFor', () => {
   it('answers in the framing of the request with the same id, once', () => {
      const framings = new Map<string, McpFraming>([['3', 'content-length']]);
      assert.equal(framingFor('{"jsonrpc":"2.0","id":3,"result":{}}', framings), 'content-length');
      assert.equal(framings.size, 0);
      assert.equal(framingFor('{"jsonrpc":"2.0","id":4,"result":{}}', framings), 'line');
      assert.equal(framingFor('not json', framings), 'line');
   });
});
