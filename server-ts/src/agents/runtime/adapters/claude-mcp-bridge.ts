/**
 * Stdio MCP proxy for the Claude Code CLI.
 *
 * Claude Code 2.1 writes one JSON object per line. Older clients write
 * `Content-Length` frames. The reply uses the same framing as the request:
 * a Content-Length header is not a JSON line, and Claude ignores it and
 * waits out its 30s connect timeout. Berry's tool host speaks one JSON
 * object per line on a Unix socket. This process is the only thing between
 * them. It sees tool names, not the CLI login.
 */
import type { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { connectToHost, describe, reportBridgeFailure } from './mcp-bridge-socket.ts';

const runningAsBridge = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
const socketPath = runningAsBridge ? process.argv[2] : undefined;
if (runningAsBridge && !socketPath) process.exit(1);

// Frames that arrive before the socket is up wait in `incoming`: pump() does
// not run until the connection resolves. A socket that cannot be reached, or
// closes while the CLI still talks, leaves its reason in `<socket>.log`.
let socket: Socket | null = null;
let stdinClosed = false;
const connected: Promise<Socket | null> = socketPath
   ? connectToHost(socketPath).then(
        (value) => {
           socket = value;
           value.on('error', (cause) => {
              if (!stdinClosed) reportBridgeFailure(socketPath, `Berry's tool host connection failed: ${describe(cause)}`);
              process.exit(1);
           });
           value.on('close', () => {
              if (!stdinClosed) reportBridgeFailure(socketPath, "Berry's tool host closed the connection while the CLI was still using it");
              process.exit(stdinClosed ? 0 : 1);
           });
           createInterface({ input: value }).on('line', (line) => {
              if (wait) {
                 const resolve = wait;
                 wait = null;
                 resolve(line);
                 return;
              }
              queued.push(line);
           });
           return value;
        },
        (cause: unknown) => {
           reportBridgeFailure(socketPath, `could not reach Berry's tool host at ${socketPath}: ${describe(cause)}`);
           process.exit(1);
        }
     )
   : Promise.resolve(null);

const queued: string[] = [];
let wait: ((line: string) => void) | null = null;

function nextLine(): Promise<string> {
   const line = queued.shift();
   if (line !== undefined) return Promise.resolve(line);
   return new Promise((resolve) => {
      wait = resolve;
   });
}

let incoming: Buffer = Buffer.alloc(0);
let reading = false;

if (runningAsBridge) {
   process.stdin.on('data', (chunk: Buffer | string) => {
      incoming = Buffer.concat([incoming, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      void pump();
   });
   // The CLI closed our stdin: it is done with Berry's tools.
   process.stdin.on('end', () => {
      stdinClosed = true;
      if (socket) socket.end();
      else process.exit(0);
   });
}

async function pump(): Promise<void> {
   if (reading) return;
   reading = true;
   await connected;
   try {
      for (;;) {
         const framed = takeFrame(incoming);
         if (framed === null) break;
         incoming = framed.rest;
         let message: { id?: unknown };
         try {
            message = JSON.parse(framed.body) as { id?: unknown };
         } catch {
            continue;
         }
         socket?.write(`${framed.body}\n`);
         if (message.id === undefined) continue;
         const response = await nextLine();
         process.stdout.write(encodeResponse(response, framed.framing));
      }
   } finally {
      reading = false;
   }
}

export type McpFraming = 'line' | 'content-length';

/** One JSON-RPC message, either Content-Length framed or a single JSON line. */
export function takeFrame(incoming: Buffer): { body: string; framing: McpFraming; rest: Buffer } | null {
   const source = incoming.toString('utf8');
   if (source.startsWith('{')) {
      const newline = source.indexOf('\n');
      if (newline === -1) return null;
      return {
         body: source.slice(0, newline).trim(),
         framing: 'line',
         rest: Buffer.from(source.slice(newline + 1), 'utf8'),
      };
   }
   const headerEnd = incoming.indexOf('\r\n\r\n');
   if (headerEnd === -1) return null;
   const header = incoming.subarray(0, headerEnd).toString('utf8');
   const match = /content-length:\s*(\d+)/i.exec(header);
   if (!match?.[1]) return null;
   const length = Number(match[1]);
   const start = headerEnd + 4;
   if (incoming.length < start + length) return null;
   return {
      body: incoming.subarray(start, start + length).toString('utf8'),
      framing: 'content-length',
      rest: incoming.subarray(start + length),
   };
}

/** Reply in the framing the request used, so a line client can read the result. */
export function encodeResponse(body: string, framing: McpFraming): Buffer {
   if (framing === 'line') return Buffer.from(`${body}\n`, 'utf8');
   const bytes = Buffer.from(body, 'utf8');
   return Buffer.concat([Buffer.from(`Content-Length: ${bytes.length}\r\n\r\n`, 'utf8'), bytes]);
}
