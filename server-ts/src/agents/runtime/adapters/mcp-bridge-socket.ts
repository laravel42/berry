/**
 * The connection every stdio MCP bridge makes to Berry's tool host.
 *
 * A CLI starts the bridge, and the bridge is the only process that sees
 * whether Berry's socket can be reached. The CLIs do not log what their MCP
 * servers write on stderr (Vibe reports only `mcp_transport_failed`), so a
 * bridge that cannot connect also writes why into `<socket>.log`, where
 * `BerryMcpHost` reads it and stops the run with that reason instead of
 * leaving the agent without its tools.
 */
import { appendFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';

/** Where a bridge leaves the reason it could not serve Berry's tools. */
export function bridgeLogPath(socketPath: string): string {
   return `${socketPath}.log`;
}

const RETRYABLE = new Set(['ENOENT', 'ECONNREFUSED', 'EAGAIN', 'ECONNRESET']);

/** 20 by default (3 s); BERRY_BRIDGE_CONNECT_ATTEMPTS shortens it where a test expects the host to be absent. */
function connectAttempts(): number {
   const value = Number(process.env.BERRY_BRIDGE_CONNECT_ATTEMPTS);
   return Number.isSafeInteger(value) && value > 0 ? value : 20;
}

/**
 * Connects to the tool host, retrying for a few seconds while the socket is
 * not there yet or refuses: a CLI may start its MCP servers before or while
 * Berry's host comes up, and a transient refusal must not cost the run.
 */
export async function connectToHost(socketPath: string, attempts = connectAttempts(), delayMs = 150): Promise<Socket> {
   let last: unknown = null;
   for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
         return await once(socketPath);
      } catch (cause) {
         last = cause;
         const code = (cause as NodeJS.ErrnoException).code ?? '';
         if (!RETRYABLE.has(code)) break;
         await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
   }
   throw last instanceof Error ? last : new Error(String(last));
}

function once(socketPath: string): Promise<Socket> {
   return new Promise((resolve, reject) => {
      const socket = connect(socketPath);
      const fail = (error: Error) => {
         socket.destroy();
         reject(error);
      };
      socket.once('error', fail);
      socket.once('connect', () => {
         socket.removeListener('error', fail);
         resolve(socket);
      });
   });
}

/**
 * Records why the bridge stopped, for the host to report, and on stderr for
 * a CLI that does show it. Never throws: the bridge is exiting either way.
 */
export function reportBridgeFailure(socketPath: string, reason: string): void {
   const line = `${new Date().toISOString()} pid=${process.pid} node=${process.version} ${reason}\n`;
   try {
      process.stderr.write(`berry mcp bridge: ${line}`);
   } catch {
      // stderr closed by the CLI
   }
   try {
      appendFileSync(bridgeLogPath(socketPath), line, { mode: 0o600 });
   } catch {
      // nowhere left to say it
   }
}

/** `connect ENOENT /tmp/x.sock` from any error a socket raises. */
export function describe(cause: unknown): string {
   if (cause instanceof Error) {
      const code = (cause as NodeJS.ErrnoException).code;
      return code && !cause.message.includes(code) ? `${code}: ${cause.message}` : cause.message;
   }
   return String(cause);
}
