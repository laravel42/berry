import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withoutNul } from './without-nul.ts';

test('NUL is removed from strings and keys at any depth; clean values are kept as they are', () => {
   const event = { type: 'task.message', message: { kind: 'command.output', text: 'a\u0000b', list: ['x\u0000'], 'k\u0000': 1 } };
   assert.deepEqual(withoutNul(event), { type: 'task.message', message: { kind: 'command.output', text: 'ab', list: ['x'], k: 1 } });
   const clean = { a: 'fine', b: [1, 'two'] };
   assert.equal(withoutNul(clean), clean);
});
