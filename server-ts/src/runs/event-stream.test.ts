import assert from 'node:assert/strict';
import { test } from 'node:test';
import { followRunEvents, RunEventWakeups } from './event-stream.ts';

test('the first read of a run stream says when the backlog is in hand', async () => {
   const chunks: string[] = [];
   const encoder = new TextDecoder();
   let stopped = false;
   const controller = {
      enqueue(bytes: Uint8Array) {
         const text = encoder.decode(bytes);
         chunks.push(text);
         // The client leaving once it has the marker, so the pump does not sit
         // on its poll.
         if (text.includes(': ready')) throw new Error('hung up');
      },
      close() {
         stopped = true;
      },
   };
   await followRunEvents({
      controller: controller as never,
      runs: { events: async () => [] },
      runId: 'run-1',
      after: null,
      signal: new AbortController().signal,
   });
   assert.match(chunks.join(''), /retry: 3000/);
   assert.match(chunks.join(''), /: ready/);
   assert.equal(stopped, false);
});

test('a listening stream reads at once when its run is woken, not at the fallback poll', async () => {
   const wakeups = new RunEventWakeups();
   wakeups.setListening(true);
   const decoder = new TextDecoder();
   const abort = new AbortController();
   let reads = 0;
   const event = {
      id: 'e1', type: 'run.completed', occurredAt: '2026-01-01T00:00:00Z', boardId: null, issueId: null,
      runId: 'run-1', sequence: 1, payload: {},
   };
   let committed = false;
   const chunks: string[] = [];
   const started = Date.now();
   const pumping = followRunEvents({
      controller: { enqueue: (bytes: Uint8Array) => chunks.push(decoder.decode(bytes)), close() {} } as never,
      runs: {
         events: async () => {
            reads += 1;
            return committed ? [event] : [];
         },
      } as never,
      runId: 'run-1',
      after: null,
      signal: abort.signal,
      wakeups,
   });
   await new Promise((resolve) => setTimeout(resolve, 50));
   committed = true;
   // Another run's commit wakes nobody here.
   wakeups.wake('run-2');
   wakeups.wake('run-1');
   await pumping;
   assert.ok(Date.now() - started < 900, 'woken before the one-second fallback poll');
   assert.equal(reads, 2);
   assert.match(chunks.join(''), /event: run\.completed/);
});
