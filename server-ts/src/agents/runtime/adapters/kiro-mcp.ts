import { chmod, readFile, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import type { Tool, ToolContext } from '@strands-agents/sdk';
import { WORKDIR_KEY } from '../command-tool.ts';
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

   listen(): Promise<void> {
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
      await new Promise<void>((resolve) => this.#server.close(() => resolve()));
      await rm(this.#socketPath, { force: true });
      await rm(bridgeLogPath(this.#socketPath), { force: true });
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

   async #serve(socket: Socket): Promise<void> {
      const lines = createInterface({ input: socket });
      for await (const line of lines) {
         const trimmed = line.trim();
         if (trimmed === '') continue;
         let message: { id?: number; method?: string; params?: { name?: string; arguments?: unknown } };
         try {
            message = JSON.parse(trimmed) as typeof message;
         } catch {
            continue;
         }
         const response = await this.#respond(message);
         if (response) socket.write(`${JSON.stringify(response)}\n`);
      }
   }

   async #respond(message: {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: unknown; protocolVersion?: unknown };
   }): Promise<unknown | null> {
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
            const value = await invokeStrandsTool(tool, message.params?.arguments ?? {}, this.#workingDirectory, this.#signal);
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
