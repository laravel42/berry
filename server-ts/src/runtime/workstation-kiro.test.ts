import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import type { TaskEnvelope } from './envelope.ts';
import { workstationKiro } from './workstation-kiro.ts';

// Runs are detached and keep their files under the work root; not the real one.
const workRoot = mkdtempSync(join(tmpdir(), 'berry-ws-kiro-'));
process.env.BERRY_WORKSTATION_WORK_ROOT = workRoot;
after(() => rmSync(workRoot, { recursive: true, force: true }));

const SCRIPT = `
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
   const body = JSON.parse(raw);
   if (body.control) {
      process.stdout.write(JSON.stringify({
         ok: true,
         availability: {
            available: true,
            version: 'kiro-cli 3',
            reason: null,
            protocolVersion: 1,
            principalIsolation: 'workstation',
         },
      }) + '\\n');
      return;
   }
   if (String(JSON.stringify(body)).includes('ksk_')) process.stderr.write('saw a key');
   process.stdout.write(JSON.stringify({
      type: 'task.completed',
      result: { text: 'done', truncated: false, delivery: null },
   }) + '\\n');
});
`;

test('control and a task stay on the workstation process', async () => {
   const host = workstationKiro({ command: process.execPath, args: ['-e', SCRIPT] });
   const checked = await host.control({
      runtimeSessionId: 'berry-workstation-control-session-0001',
      operation: 'availability',
      runtimeId: 'kiro',
      credential: null,
   });
   assert.equal(checked.ok, true);
   if (!checked.ok) return;
   assert.equal(checked.availability?.principalIsolation, 'workstation');

   const events = [];
   for await (const event of host.invoke({ runId: 'run-1', kind: 'agent' } as TaskEnvelope, new AbortController().signal)) {
      events.push(event);
   }
   assert.deepEqual(events.map((event) => event.type), ['task.completed']);
});

test('a workstation task calls Berry on loopback, not the container callback', async () => {
   const seen: string[] = [];
   const script = `
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
   const body = JSON.parse(raw);
   process.stdout.write(JSON.stringify({
      type: 'task.completed',
      result: { text: body.berry.apiUrl, truncated: false, delivery: null },
   }) + '\\n');
});
`;
   const host = workstationKiro({
      command: process.execPath,
      args: ['-e', script],
      callbackUrl: 'http://127.0.0.1:4000',
   });
   for await (const event of host.invoke(
      { runId: 'run-1', kind: 'agent', berry: { apiUrl: 'http://host.docker.internal:4000', token: 't' } } as TaskEnvelope,
      new AbortController().signal
   )) {
      if (event.type === 'task.completed') seen.push(event.result.text);
   }
   assert.deepEqual(seen, ['http://127.0.0.1:4000']);
});
