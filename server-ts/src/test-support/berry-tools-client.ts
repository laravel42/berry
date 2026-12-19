/**
 * What a real agent CLI does with Berry's MCP server when it starts: connect
 * and list the tools. A test fake that stands in for a CLI calls this, or
 * the adapter refuses the run as one that never reached Berry's tools.
 */
import { connect } from 'node:net';
import { liveToolSockets } from '../agents/runtime/adapters/kiro-mcp.ts';

export async function listBerryToolsLikeACli(): Promise<void> {
   const sockets = liveToolSockets();
   if (sockets.length === 0) throw new Error('no Berry tool host is open: the adapter did not start Berry tools');
   await Promise.all(sockets.map(listOn));
}

function listOn(socketPath: string): Promise<void> {
   return new Promise((resolve, reject) => {
      const socket = connect(socketPath);
      let buffer = '';
      socket.on('error', reject);
      socket.on('data', (chunk: Buffer) => {
         buffer += chunk.toString('utf8');
         if (!buffer.includes('\n')) return;
         socket.end();
         resolve();
      });
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
   });
}

/**
 * The same, from a fake child that also stands in for probes (auth status,
 * model lists) that start no tool host: lists the tools only when one is open.
 */
export async function listBerryToolsIfOpen(): Promise<void> {
   if (liveToolSockets().length > 0) await listBerryToolsLikeACli();
}
