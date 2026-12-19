import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { lifecycleEventSchema, type LifecycleEvent } from './lifecycle.ts';
import { RunNotResumable } from './transport.ts';
import { resumeDetached, startDetached, workstationRunsDirectory } from './workstation-runs.ts';

const parse = (line: string): LifecycleEvent => lifecycleEventSchema.parse(JSON.parse(line));

/** A stand-in for the workstation host: prints `count` messages `gapMs` apart, then completes. */
async function fakeHost(directory: string, count: number, gapMs: number): Promise<string> {
   const script = join(directory, 'host.mjs');
   await writeFile(
      script,
      `process.stdin.resume(); process.stdin.on('end', async () => {
         const say = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
         say({ type: 'task.started' });
         for (let i = 1; i <= ${count}; i++) {
            await new Promise((r) => setTimeout(r, ${gapMs}));
            say({ type: 'task.message', message: { kind: 'output', channel: 'assistant', text: 'step ' + i } });
         }
         say({ type: 'task.completed', result: { text: 'done', truncated: false, delivery: null } });
      });`
   );
   return script;
}

const texts = (events: LifecycleEvent[]) =>
   events.map((e) => (e.type === 'task.message' && e.message.kind === 'output' ? e.message.text : e.type));

class Detached extends Error {
   override readonly name = 'Detached';
}

describe('detached workstation runs', () => {
   test('a run is followed to its end, and its files are removed', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'berry-ws-runs-'));
      try {
         const host = await fakeHost(directory, 2, 20);
         const events: LifecycleEvent[] = [];
         for await (const event of startDetached('run-a', { command: process.execPath, args: [host], env: process.env, body: {}, parse, directory }, new AbortController().signal)) {
            events.push(event);
         }
         assert.deepEqual(texts(events), ['task.started', 'step 1', 'step 2', 'task.completed']);
         assert.deepEqual((await readdir(directory)).filter((name) => name.startsWith('run-a')), []);
      } finally {
         await rm(directory, { recursive: true, force: true });
      }
   });

   test('a server that lets go leaves the process running, and the next one goes on from the cursor', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'berry-ws-runs-'));
      try {
         const host = await fakeHost(directory, 3, 150);
         const first = new AbortController();
         const seen: LifecycleEvent[] = [];
         await assert.rejects(async () => {
            for await (const event of startDetached('run-b', { command: process.execPath, args: [host], env: process.env, body: {}, parse, directory }, first.signal)) {
               seen.push(event);
               // The old server stops after two frames: started, step 1.
               if (seen.length === 2) first.abort(new Detached('the process collecting this run is stopping'));
            }
         }, /stopping/);
         const rest: LifecycleEvent[] = [];
         for await (const event of resumeDetached('run-b', 2, parse, new AbortController().signal, directory)) rest.push(event);
         assert.deepEqual(texts(seen), ['task.started', 'step 1']);
         assert.deepEqual(texts(rest), ['step 2', 'step 3', 'task.completed'], 'nothing repeated, nothing lost');
      } finally {
         await rm(directory, { recursive: true, force: true });
      }
   });

   test('a cancellation stops the process, and nothing is left to resume', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'berry-ws-runs-'));
      try {
         const host = await fakeHost(directory, 50, 100);
         const cancel = new AbortController();
         await assert.rejects(async () => {
            for await (const event of startDetached('run-c', { command: process.execPath, args: [host], env: process.env, body: {}, parse, directory }, cancel.signal)) {
               if (event.type === 'task.started') cancel.abort(new Error('cancelled'));
            }
         }, /cancelled/);
         await new Promise((resolve) => setTimeout(resolve, 300));
         await assert.rejects(async () => {
            for await (const _ of resumeDetached('run-c', 1, parse, new AbortController().signal, directory)) void _;
         }, RunNotResumable);
      } finally {
         await rm(directory, { recursive: true, force: true });
      }
   });

   test('a run that was never started here cannot be resumed', async () => {
      await assert.rejects(async () => {
         for await (const _ of resumeDetached('no-such-run', 0, parse, new AbortController().signal, join(tmpdir(), 'berry-none'))) void _;
      }, RunNotResumable);
      assert.match(workstationRunsDirectory(), /runs$/);
   });
});

test('a cancel also stops a command that left the run\'s group, by its workspace', { skip: process.platform !== 'linux' }, async () => {
   // 2026-12-19: stopping a run ended the host and the CLI, but a test suite
   // the agent had started ran on, in a group of its own.
   const directory = await mkdtemp(join(tmpdir(), 'berry-ws-runs-'));
   const workspace = join(directory, 'workspace');
   await mkdir(workspace);
   try {
      const host = join(directory, 'host.mjs');
      await writeFile(
         host,
         `import { spawn } from 'node:child_process';
         process.stdin.resume(); process.stdin.on('end', () => {
            const suite = spawn('sleep', ['60'], { cwd: ${JSON.stringify(workspace)}, detached: true, stdio: 'ignore' });
            suite.unref();
            process.stdout.write(JSON.stringify({ type: 'task.message', message: { kind: 'output', channel: 'assistant', text: String(suite.pid) } }) + '\\n');
            setInterval(() => {}, 1000);
         });`
      );
      const cancel = new AbortController();
      let suitePid = 0;
      await assert.rejects(async () => {
         for await (const event of startDetached('run-d', { command: process.execPath, args: [host], env: process.env, body: {}, parse, directory, workspace }, cancel.signal)) {
            if (event.type === 'task.message' && event.message.kind === 'output') {
               suitePid = Number(event.message.text);
               cancel.abort(new Error('cancelled'));
            }
         }
      }, /cancelled/);
      assert.ok(suitePid > 0);
      await new Promise((resolve) => setTimeout(resolve, 300));
      let running = true;
      try {
         process.kill(suitePid, 0);
      } catch {
         running = false;
      }
      assert.equal(running, false, 'the suite in the workspace was stopped');
   } finally {
      await rm(directory, { recursive: true, force: true });
   }
});
