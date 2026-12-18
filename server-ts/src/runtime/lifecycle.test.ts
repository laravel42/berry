import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
   LifecycleStreamError,
   encodeLifecycle,
   isTerminal,
   lifecycleEventSchema,
   parseLifecycleStream,
   type LifecycleEvent,
} from './lifecycle.ts';

async function collect(chunks: Array<Uint8Array | string>): Promise<LifecycleEvent[]> {
   async function* source() {
      for (const chunk of chunks) yield chunk;
   }
   const out: LifecycleEvent[] = [];
   for await (const event of parseLifecycleStream(source())) out.push(event);
   return out;
}

const events: LifecycleEvent[] = [
   { type: 'task.started' },
   { type: 'task.prompt', prompt: { role: 'system', text: 'You are the engineer.' } },
   { type: 'task.prompt', prompt: { role: 'user', text: 'Berry issue BER-1' } },
   { type: 'task.message', message: { kind: 'output', channel: 'progress', text: 'héllo ✓' } },
   { type: 'task.message', message: { kind: 'tool.started', toolCallId: 'c1', name: 'run_command' } },
   {
      type: 'task.usage',
      usage: { model: 'm', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
   },
   { type: 'task.completed', result: { text: 'done', truncated: false, delivery: null } },
];

test('every lifecycle event survives the SSE round trip', async () => {
   const wire = events.map(encodeLifecycle).join('');
   assert.deepEqual(await collect([wire]), events);
});

test('a frame split mid-character across chunks still decodes', async () => {
   const bytes = new TextEncoder().encode(events.map(encodeLifecycle).join(''));
   const chunks = [];
   for (let i = 0; i < bytes.length; i += 7) chunks.push(bytes.subarray(i, i + 7));
   assert.deepEqual(await collect(chunks), events);
});

test('keepalive comments and CRLF framing are tolerated', async () => {
   const wire = `: ping\r\n\r\ndata: ${JSON.stringify({ type: 'task.started' })}\r\n\r\n`;
   assert.deepEqual(await collect([wire]), [{ type: 'task.started' }]);
});

test('a malformed frame is an error, not a silent skip', async () => {
   await assert.rejects(collect(['data: {not json\n\n']), LifecycleStreamError);
   await assert.rejects(collect([`data: ${JSON.stringify({ type: 'task.exploded' })}\n\n`]), LifecycleStreamError);
});

test('only completed and failed are terminal', () => {
   assert.equal(isTerminal({ type: 'task.started' }), false);
   assert.equal(isTerminal({ type: 'task.failed', failure: { code: 'X', message: 'm', retryable: true } }), true);
   assert.equal(isTerminal(events.find((event) => event.type === 'task.completed')!), true);
});

test('a failure may carry a checkpoint of the work already done, and need not', () => {
   const failure = { code: 'RUN_LIMIT_REACHED', message: 'Stopped.', retryable: false };
   const delivery = {
      committed: false, commit: null, branch: 'b', filesChanged: 1, insertions: 1, deletions: 0,
      files: ['a.ts'], candidate: [{ path: 'a.ts', mode: '100644', content: 'eA==' }],
   };
   const withCheckpoint = lifecycleEventSchema.parse({ type: 'task.failed', failure, delivery });
   assert.ok(withCheckpoint.type === 'task.failed' && withCheckpoint.delivery?.files[0] === 'a.ts');
   const plain = lifecycleEventSchema.parse({ type: 'task.failed', failure });
   assert.ok(plain.type === 'task.failed' && plain.delivery === undefined);
   const handed = lifecycleEventSchema.parse({ type: 'task.failed', failure: { ...failure, summary: 'The shell is in.' } });
   assert.ok(handed.type === 'task.failed' && handed.failure.summary === 'The shell is in.');
});

test('a duration that is not a non-negative number reads as zero and never ends the run', () => {
   // A container's clock stepping back under a 40 ms command made one negative
   // duration, and refusing that frame failed a run whose work was fine.
   const completed = (durationMs: unknown) =>
      lifecycleEventSchema.safeParse({
         type: 'task.message',
         message: { kind: 'command.completed', commandId: 'c', exitCode: 0, durationMs, truncated: false },
      });
   for (const bad of [-12, null, 'soon', undefined]) {
      const parsed = completed(bad);
      assert.equal(parsed.success && parsed.data.type === 'task.message' && 'durationMs' in parsed.data.message && parsed.data.message.durationMs, 0);
   }
   const kept = completed(41);
   assert.equal(kept.success && kept.data.type === 'task.message' && 'durationMs' in kept.data.message && kept.data.message.durationMs, 41);
   // Only the duration is forgiven: the rest of the frame is still the contract.
   const wrong = lifecycleEventSchema.safeParse({
      type: 'task.message',
      message: { kind: 'command.completed', commandId: 'c', exitCode: 'zero', durationMs: 41, truncated: false },
   });
   assert.equal(wrong.success, false);
});

test('a progress beat travels as a data-less event frame, which an older reader ignores', async () => {
   const frame = encodeLifecycle({ type: 'task.progress' });
   assert.equal(frame.includes('data:'), false);
   const events = await collect([frame, encodeLifecycle({ type: 'task.started' }), ': keepalive\n\n']);
   assert.deepEqual(events, [{ type: 'task.progress' }, { type: 'task.started' }]);
   // What a reader that predates it does with the frame: an SSE frame with no
   // data dispatches nothing.
   const dataLines = frame.split('\n').filter((line) => line.startsWith('data:'));
   assert.equal(dataLines.length, 0);
});

test('an unknown data-less event frame is still ignored', async () => {
   assert.deepEqual(await collect(['event: something-else\n\n', encodeLifecycle({ type: 'task.started' })]), [{ type: 'task.started' }]);
});
