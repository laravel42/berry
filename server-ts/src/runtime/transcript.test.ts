import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fitTranscript, TRANSCRIPT_CHARS } from './transcript.ts';

test('an older run speaks by its summary, the newest by everything it said', () => {
   const messages = fitTranscript([
      { asked: 'first ask', output: 'long narration of the first run', summary: 'first report' },
      { asked: 'second ask', output: 'second output', summary: 'second report' },
   ]);
   assert.deepEqual(
      messages.map((message) => message.text),
      ['first ask', 'first report', 'second ask', 'second output']
   );
   // An older run with no summary still says what it said.
   assert.equal(fitTranscript([{ asked: 'a', output: 'out', summary: null }, { asked: 'b', output: null, summary: 'rep' }])[1]!.text, 'out');
});

test('the transcript stays within its budget, keeping the newest and cutting what was asked to its opening', () => {
   const runs = Array.from({ length: 8 }, (_, n) => ({
      asked: `ASK_${n} ${'q'.repeat(30_000)}`,
      output: `${'o'.repeat(20_000)} END_${n}`,
      summary: null,
   }));
   const messages = fitTranscript(runs);
   const total = messages.reduce((sum, message) => sum + message.text.length, 0);
   assert.ok(total <= TRANSCRIPT_CHARS, `${total}`);
   // The newest answer ends on its conclusion; its question opens on the question.
   assert.match(messages.at(-1)!.text, /END_7$/);
   assert.match(messages.at(-2)!.text, /^ASK_7 /);
   assert.ok(messages.at(-2)!.text.length <= 4_000);
   assert.equal(messages[0]!.role, 'user');
});

test('a newest answer larger than the whole budget is cut to its end rather than dropping everything', () => {
   const messages = fitTranscript([
      { asked: 'old', output: 'old answer', summary: null },
      { asked: `ASK ${'q'.repeat(9_000)}`, output: `${'x'.repeat(100_000)} THE END`, summary: null },
   ]);
   assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant']);
   assert.match(messages[0]!.text, /^ASK q/);
   assert.match(messages[1]!.text, /THE END$/);
   assert.ok(messages[0]!.text.length + messages[1]!.text.length <= TRANSCRIPT_CHARS);
});
