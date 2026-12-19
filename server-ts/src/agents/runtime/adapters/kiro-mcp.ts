import { spawn } from 'node:child_process';
import { chmod, readdir, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { connect as netConnect, createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import type { Tool, ToolContext } from '@strands-agents/sdk';
import { MAX_COMMAND_TIMEOUT_MINUTES, WORKDIR_KEY } from '../command-tool.ts';
import { LIST_RUN_TOOLS, RunToolDeclaration } from '../run-tools.ts';
import { bridgeLogPath } from './mcp-bridge-socket.ts';
import { RuntimeAdapterError } from './types.ts';

/**
 * How long a CLI may run without listing Berry's tools. Every supported CLI
 * connects its MCP servers when it starts, in a second or two; this is far
 * past that, and far short of the half hour an agent without tools spends
 * failing call after call. `BERRY_MCP_CONNECT_TIMEOUT_MS` overrides it.
 */
const DEFAULT_CONNECT_TIMEOUT_MS = 90_000;
const BRIDGE_LOG_POLL_MS = 500;

/**
 * A bridge beside this module: the `.ts` source when Berry runs from its
 * sources, the `.mjs` esbuild wrote when this module is inside a bundle (the
 * VS Code companion's dist/, where only `<name>.mjs` exists).
 */
function bridgeFile(name: string): string {
   const source = fileURLToPath(new URL(`./${name}.ts`, import.meta.url));
   if (existsSync(source)) return source;
   const bundled = fileURLToPath(new URL(`./${name}.mjs`, import.meta.url));
   return existsSync(bundled) ? bundled : source;
}

const BRIDGES = {
   /** One JSON-RPC message per line: Kiro, Kimi, Grok, Qoder, Mistral Vibe. */
   line: bridgeFile('kiro-mcp-bridge'),
   /** Lines or Content-Length frames: Claude Code, Codex, Cursor. */
   framed: bridgeFile('claude-mcp-bridge'),
} as const;

export type BridgeKind = keyof typeof BRIDGES;

/** How a CLI starts Berry's MCP bridge: an interpreter and the arguments after it. */
export interface BridgeLaunch {
   command: string;
   args: string[];
}

/**
 * The one place a bridge command line is built. Every adapter writes this
 * into its CLI's MCP config, in whatever shape that CLI reads, and the host
 * checks it with `verifyBridge` before the CLI starts. `args` never repeat
 * `command`: a CLI runs `command args...`, and node handed its own binary as
 * the script never reaches the bridge.
 */
export function bridgeLaunch(kind: BridgeKind, socketPath: string): BridgeLaunch {
   return { command: process.execPath, args: ['--experimental-strip-types', BRIDGES[kind], socketPath] };
}

const VERIFY_TIMEOUT_MS = 10_000;

/**
 * How long a CLI must let one Berry tool call run. Berry's own limit is
 * run_command's longest (30 minutes); the CLI's must sit past it, or the CLI
 * cancels a legitimate build or test first. Vibe and Codex default to 60
 * seconds: on 2026-12-19 test runs were cut off at exactly one minute.
 */
export const BERRY_TOOL_TIMEOUT_SECONDS = (MAX_COMMAND_TIMEOUT_MINUTES + 1) * 60;

let sweptStaleSockets: Promise<void> | null = null;

/**
 * Removes tool sockets (and their bridge logs) that no process serves any
 * more: a run killed with its process never closed its host, and the files
 * piled up in /tmp. A socket is stale when connecting to it is refused; a
 * live one, from another run, is left alone. Once per process.
 */
async function sweepStaleSockets(directory: string): Promise<void> {
   const names = await readdir(directory).catch(() => [] as string[]);
   const sockets = names.filter((name) => /^berry-[\w-]+\.sock$/.test(name)).map((name) => join(directory, name));
   await Promise.all(
      sockets.map(async (path) => {
         if (LIVE_SOCKETS.has(path)) return;
         const refused = await new Promise<boolean>((resolve) => {
            const probe = netConnect(path);
            probe.once('connect', () => {
               probe.destroy();
               resolve(false);
            });
            probe.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'ECONNREFUSED' || error.code === 'ENOENT'));
         });
         if (!refused) return;
         await rm(path, { force: true });
         await rm(bridgeLogPath(path), { force: true });
      })
   );
}

/** Sockets of the hosts open in this process. Read by test fakes that stand in for a CLI. */
const LIVE_SOCKETS = new Set<string>();

/** The sockets of the tool hosts open now, for a test fake that acts as the CLI. */
export function liveToolSockets(): string[] {
   return [...LIVE_SOCKETS];
}

export interface BerryToolsOptions {
   /** The CLI's name in messages: "Mistral Vibe", "Claude Code". */
   runtimeName: string;
   /** Which bridge this CLI speaks to. */
   bridge: BridgeKind;
   socketPath: string;
   tools: Tool[];
   workingDirectory: string;
   signal: AbortSignal;
   /**
    * Called every 30 seconds while one of Berry's tools runs, so a long
    * build or test is not mistaken for a dead run (the server fails a run
    * whose stream is silent for five minutes). Adapters emit `task.progress`.
    */
   heartbeat: () => void;
}

/** How often a running tool call says the run is alive. */
const TOOL_HEARTBEAT_MS = 30_000;

/**
 * How every agent CLI adapter starts Berry's tools; a test refuses an
 * adapter that builds its own host or bridge command. The host is listening
 * and the bridge command line has answered once (`verifyBridge`) before it
 * returns, so a CLI is never started with a server it cannot run. Write
 * `host.launch` into the CLI's MCP config, then once the CLI is running
 * call `superviseConnection`, and when it ends `assertToolsReached`.
 */
export async function startBerryTools(options: BerryToolsOptions): Promise<BerryMcpHost> {
   sweptStaleSockets ??= sweepStaleSockets(dirname(options.socketPath)).catch(() => undefined);
   const host = new BerryMcpHost(options.socketPath, options.tools, options.workingDirectory, options.signal);
   await host.listen();
   try {
      await host.verifyBridge(host.launchFor(options.bridge), options.runtimeName);
   } catch (cause) {
      await host.close();
      throw cause;
   }
   host.runtimeName = options.runtimeName;
   host.launch = host.launchFor(options.bridge);
   host.heartbeat = options.heartbeat;
   return host;
}

function connectTimeout(): number {
   const configured = Number(process.env.BERRY_MCP_CONNECT_TIMEOUT_MS);
   return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_CONNECT_TIMEOUT_MS;
}

/**
 * The tools this Kiro session may call: Berry's tools, plus Kiro's built-in
 * names aliased onto them. A built-in is admitted only when its Berry tool
 * is already on the run.
 */
export class BerryMcpHost {
   readonly #server: Server;
   readonly #tools: Tool[];
   readonly #workingDirectory: string;
   readonly #signal: AbortSignal;
   readonly #socketPath: string;
   readonly #declaration: RunToolDeclaration;
   #listed = false;
   #unreachable: string | null = null;
   #watch: { timer: NodeJS.Timeout; poll: NodeJS.Timeout } | null = null;
   /** Set by `startBerryTools`: the CLI's name, for messages. */
   runtimeName = 'The CLI';
   /** Set by `startBerryTools`: called while a tool call runs. */
   heartbeat: () => void = () => undefined;
   /** Set by `startBerryTools`: the bridge command to write into the CLI's MCP config. */
   launch: BridgeLaunch = { command: process.execPath, args: [] };

   constructor(socketPath: string, tools: Tool[], workingDirectory: string, signal: AbortSignal) {
      this.#socketPath = socketPath;
      this.#tools = tools;
      this.#workingDirectory = workingDirectory;
      this.#signal = signal;
      this.#declaration = new RunToolDeclaration(tools.some((entry) => entry.name === LIST_RUN_TOOLS));
      this.#server = createServer((socket) => {
         void this.#serve(socket);
      });
   }

   /** The bridge command line for this host's socket. */
   launchFor(kind: BridgeKind): BridgeLaunch {
      return bridgeLaunch(kind, this.#socketPath);
   }

   listen(): Promise<void> {
      LIVE_SOCKETS.add(this.#socketPath);
      return new Promise((resolve, reject) => {
         let retried = false;
         const onError = (error: NodeJS.ErrnoException) => {
            this.#server.removeListener('error', onError);
            if (error.code === 'EADDRINUSE' && !retried) {
               retried = true;
               void rm(this.#socketPath, { force: true }).then(start, reject);
               return;
            }
            reject(error);
         };
         const start = () => {
            this.#server.once('error', onError);
            this.#server.listen(this.#socketPath, () => {
               this.#server.removeListener('error', onError);
               void chmod(this.#socketPath, 0o600).then(() => resolve(), reject);
            });
         };
         void rm(this.#socketPath, { force: true }).then(start, reject);
      });
   }

   async close(): Promise<void> {
      this.#stopWatching();
      LIVE_SOCKETS.delete(this.#socketPath);
      await new Promise<void>((resolve) => this.#server.close(() => resolve()));
      await rm(this.#socketPath, { force: true });
      await rm(bridgeLogPath(this.#socketPath), { force: true });
   }

   /**
    * Starts the bridge exactly as the CLI will and asks it one question. A
    * command line that cannot reach Berry's tools fails here, before the CLI
    * runs: every CLI otherwise starts without the server, works without
    * Berry's tools, and may even finish and report success.
    */
   async verifyBridge(launch: BridgeLaunch, runtimeName: string): Promise<void> {
      const problem = await new Promise<string | null>((resolve) => {
         let settled = false;
         let stderr = '';
         let stdout = '';
         const child = spawn(launch.command, launch.args, { stdio: ['pipe', 'pipe', 'pipe'] });
         const finish = (value: string | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            child.kill();
            resolve(value);
         };
         const timer = setTimeout(() => finish(`the bridge did not answer within ${VERIFY_TIMEOUT_MS / 1000}s`), VERIFY_TIMEOUT_MS);
         child.on('error', (cause) => finish(`the bridge could not start: ${cause.message}`));
         child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
         });
         child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
            const newline = stdout.indexOf('\n');
            if (newline === -1) return;
            try {
               const reply = JSON.parse(stdout.slice(0, newline)) as { id?: unknown; result?: unknown };
               finish(reply.id === 0 && reply.result ? null : 'the bridge sent an unexpected reply');
            } catch {
               finish('the bridge wrote something that is not JSON-RPC');
            }
         });
         child.on('exit', (code) => finish(`the bridge exited ${code ?? 'on a signal'}${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ''}`));
         child.stdin.on('error', () => undefined);
         child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' })}\n`);
      });
      await rm(bridgeLogPath(this.#socketPath), { force: true });
      if (problem) {
         throw new RuntimeAdapterError(
            'RUNTIME_PROTOCOL',
            `Berry could not start its tools for ${runtimeName} (${launch.command} ${launch.args.join(' ')}): ${problem}`,
            true
         );
      }
   }

   /** Whether the CLI has listed Berry's tools on this run. */
   get toolsListed(): boolean {
      return this.#listed;
   }

   /**
    * Watches that the CLI reaches Berry's tools. When its MCP bridge reports
    * that it could not connect, or the CLI has not listed the tools in time,
    * the reason is recorded and `stop` ends the CLI: an agent without Berry's
    * tools cannot do the task, and every CLI otherwise carries on without
    * them. Call `throwIfToolsUnreachable` once the CLI has stopped.
    */
   superviseConnection(runtimeName: string, stop: () => void, timeoutMs = connectTimeout()): void {
      this.#stopWatching();
      const give = (reason: string) => {
         if (this.#listed || this.#unreachable !== null) return;
         this.#unreachable = reason;
         this.#stopWatching();
         stop();
      };
      const timer = setTimeout(() => {
         void this.#bridgeReason().then((reason) =>
            give(
               reason ??
                  `${runtimeName} did not load Berry's tools within ${Math.round(timeoutMs / 1000)}s, so the agent could not work on the task. ` +
                     `Check that ${runtimeName} can start MCP servers on this workstation, then retry.`
            )
         );
      }, timeoutMs);
      const poll = setInterval(() => {
         void this.#bridgeReason().then((reason) => {
            if (reason) give(`${runtimeName} could not load Berry's tools: ${reason}`);
         });
      }, BRIDGE_LOG_POLL_MS);
      timer.unref();
      poll.unref();
      this.#watch = { timer, poll };
   }

   /** Throws the reason the CLI never reached Berry's tools, if it did not. */
   throwIfToolsUnreachable(): void {
      if (this.#unreachable !== null) throw new RuntimeAdapterError('RUNTIME_ERROR', this.#unreachable, true);
   }

   /**
    * Call when the CLI finished its work without an error of its own. A CLI
    * that never listed Berry's tools ran without them, whatever it says: it
    * did not read Berry's MCP config (a new config format, a flag it
    * dropped), or the server failed in a way it did not report. The work it
    * reports is not trusted, and the run fails instead of succeeding.
    */
   assertToolsReached(): void {
      this.throwIfToolsUnreachable();
      if (this.#listed) return;
      this.#stopWatching();
      throw new RuntimeAdapterError(
         'RUNTIME_ERROR',
         `${this.runtimeName} finished without loading Berry's tools, so its work cannot be trusted. ` +
            `It may not have read Berry's MCP config; update ${this.runtimeName} or report this to Berry, then retry.`,
         true
      );
   }

   #stopWatching(): void {
      if (!this.#watch) return;
      clearTimeout(this.#watch.timer);
      clearInterval(this.#watch.poll);
      this.#watch = null;
   }

   async #bridgeReason(): Promise<string | null> {
      const text = await readFile(bridgeLogPath(this.#socketPath), 'utf8').catch(() => '');
      const last = text.trim().split('\n').pop()?.trim() ?? '';
      return last === '' ? null : last.slice(0, 500);
   }

   /**
    * Answers each request when it is done, not in turn. Calls used to be
    * answered one at a time: while a long test run held the connection,
    * every other Berry tool the agent called waited behind it, and a CLI
    * with a time budget (Vibe gives a program 60 seconds) cancelled calls
    * that had not even started. JSON-RPC matches answers by id, so their
    * order does not matter.
    *
    * A call the CLI gives up on is stopped: MCP's `notifications/cancelled`
    * aborts it, and so does the CLI closing the connection. Before, the
    * abandoned command ran on to its own limit.
    */
   async #serve(socket: Socket): Promise<void> {
      // A CLI that goes away mid-call resets the socket; that is not Berry's error.
      socket.on('error', () => undefined);
      const lines = createInterface({ input: socket });
      const inflight = new Map<string, AbortController>();
      for await (const line of lines) {
         const trimmed = line.trim();
         if (trimmed === '') continue;
         let message: McpMessage;
         try {
            message = JSON.parse(trimmed) as McpMessage;
         } catch {
            continue;
         }
         if (message.method === 'notifications/cancelled') {
            const requestId = message.params?.requestId;
            if (requestId !== undefined) inflight.get(JSON.stringify(requestId))?.abort(new Error('The CLI cancelled this call.'));
            continue;
         }
         const key = JSON.stringify(message.id ?? null);
         const call = new AbortController();
         if (message.id !== undefined) inflight.set(key, call);
         void this.#respond(message, call.signal)
            .catch((cause: unknown) => ({
               jsonrpc: '2.0',
               id: message.id,
               error: { code: -32603, message: cause instanceof Error ? cause.message : 'Internal error' },
            }))
            .then((response) => {
               if (inflight.get(key) === call) inflight.delete(key);
               // A CLI that closed its side no longer reads; writing would
               // raise EPIPE out of this process.
               if (response && socket.writable) socket.write(`${JSON.stringify(response)}\n`);
            });
      }
      // The CLI went away: nothing will read what is still running.
      for (const call of inflight.values()) call.abort(new Error('The CLI closed its connection to Berry.'));
      inflight.clear();
   }

   async #respond(message: McpMessage, callSignal: AbortSignal): Promise<unknown | null> {
      if (message.id === undefined) return null;
      if (message.method === 'ping' || message.method === 'initialize') {
         return {
            jsonrpc: '2.0',
            id: message.id,
            result:
               message.method === 'ping'
                  ? {}
                  : {
                       protocolVersion: negotiatedProtocol(message.params?.protocolVersion),
                       capabilities: { tools: {} },
                       serverInfo: { name: 'berry', version: '1' },
                    },
         };
      }
      if (message.method === 'tools/list') {
         this.#listed = true;
         this.#stopWatching();
         return {
            jsonrpc: '2.0',
            id: message.id,
            result: {
               tools: this.#tools.map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  inputSchema: tool.toolSpec?.inputSchema ?? { type: 'object', properties: {} },
               })),
            },
         };
      }
      if (message.method === 'tools/call') {
         const name = message.params?.name ?? '';
         const refusal = this.#declaration.admit(name);
         if (refusal) {
            return {
               jsonrpc: '2.0',
               id: message.id,
               result: { content: [{ type: 'text', text: refusal }], isError: true },
            };
         }
         const tool = this.#tools.find((candidate) => candidate.name === name);
         if (!tool) {
            return {
               jsonrpc: '2.0',
               id: message.id,
               result: { content: [{ type: 'text', text: `Unknown tool ${name}` }], isError: true },
            };
         }
         try {
            const beat = setInterval(() => this.heartbeat(), TOOL_HEARTBEAT_MS);
            beat.unref();
            const value = await invokeStrandsTool(
               tool,
               message.params?.arguments ?? {},
               this.#workingDirectory,
               AbortSignal.any([this.#signal, callSignal])
            ).finally(() => clearInterval(beat));
            this.#declaration.note(name);
            return {
               jsonrpc: '2.0',
               id: message.id,
               result: { content: [{ type: 'text', text: stringifyToolResult(value) }], isError: false },
            };
         } catch (cause) {
            const text = cause instanceof Error ? cause.message : 'The tool failed.';
            return {
               jsonrpc: '2.0',
               id: message.id,
               result: { content: [{ type: 'text', text: text.slice(0, 2000) }], isError: true },
            };
         }
      }
      return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
   }
}

interface McpMessage {
   id?: number | string;
   method?: string;
   params?: { name?: string; arguments?: unknown; protocolVersion?: unknown; requestId?: number | string };
}

/** The client's requested revision, when it is a protocol date. */
function negotiatedProtocol(requested: unknown): string {
   return typeof requested === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : '2024-11-05';
}

export async function invokeStrandsTool(
   tool: Tool,
   input: unknown,
   workingDirectory: string,
   signal: AbortSignal
): Promise<unknown> {
   const context = {
      toolUse: { name: tool.name, toolUseId: `kiro-${tool.name}`, input },
      agent: { appState: new Map([[WORKDIR_KEY, workingDirectory]]) },
      invocationState: new Map<string, unknown>(),
      cancelSignal: signal,
   } as unknown as ToolContext;
   const candidate = tool as unknown as { invoke?: (value: unknown, toolContext: ToolContext) => Promise<unknown> };
   if (typeof candidate.invoke === 'function') return candidate.invoke(input, context);
   const stream = tool.stream(context);
   let next = await stream.next();
   while (!next.done) next = await stream.next();
   return next.value;
}

export function stringifyToolResult(value: unknown): string {
   if (typeof value === 'string') return value;
   try {
      return JSON.stringify(value) ?? '';
   } catch {
      return '';
   }
}
