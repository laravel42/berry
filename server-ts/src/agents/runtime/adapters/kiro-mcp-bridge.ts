/**
 * Stdio MCP proxy for the CLIs that speak one JSON-RPC message per line
 * (Kiro, Kimi, Grok, Qoder, Mistral Vibe). The CLI spawns this file and
 * Berry's adapter owns the socket. The bridge sees tool names only. The API
 * key never crosses it.
 *
 * Lines the CLI writes before the socket is up are held, not dropped. When
 * the socket cannot be reached, or closes while the CLI still talks, the
 * reason goes into `<socket>.log` (see mcp-bridge-socket.ts) so Berry can
 * stop the run and say why.
 */
import type { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { connectToHost, describe, reportBridgeFailure } from './mcp-bridge-socket.ts';

const socketPath = process.argv[2];
if (!socketPath) process.exit(1);

const held: string[] = [];
let socket: Socket | null = null;
let stdinClosed = false;

const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
   if (socket) socket.write(`${line}\n`);
   else held.push(line);
});
// The CLI closed our stdin: it is done with Berry's tools.
input.on('close', () => {
   stdinClosed = true;
   if (socket) socket.end();
   else process.exit(0);
});

try {
   socket = await connectToHost(socketPath);
} catch (cause) {
   reportBridgeFailure(socketPath, `could not reach Berry's tool host at ${socketPath}: ${describe(cause)}`);
   process.exit(1);
}

socket.on('data', (chunk: Buffer) => {
   process.stdout.write(chunk);
});
socket.on('error', (cause) => {
   if (!stdinClosed) reportBridgeFailure(socketPath, `Berry's tool host connection failed: ${describe(cause)}`);
   process.exit(1);
});
socket.on('close', () => {
   if (!stdinClosed) reportBridgeFailure(socketPath, "Berry's tool host closed the connection while the CLI was still using it");
   process.exit(stdinClosed ? 0 : 1);
});
for (const line of held.splice(0)) socket.write(`${line}\n`);
if (stdinClosed) socket.end();
