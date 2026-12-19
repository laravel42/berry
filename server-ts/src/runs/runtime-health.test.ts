import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { FIRST_COOLDOWN_SECONDS, MAX_COOLDOWN_SECONDS, cooldownAfter, isRuntimeFault } from './runtime-health.ts';

describe('runtime health rules', () => {
   test('faults of the runtime count; the task’s own stops and Berry’s restarts do not', () => {
      for (const code of ['RUNTIME_ERROR', 'RUNTIME_PROTOCOL', 'AUTH_EXPIRED', 'RUN_NO_PROGRESS', 'RUN_NO_TOOL_USE']) {
         assert.equal(isRuntimeFault(code), true, code);
      }
      for (const code of ['DISPATCH_ABANDONED', 'RUN_CANCELLED', 'RUNTIME_CANCELLED', 'RUNTIME_LIMIT_REACHED', 'TASK_PREPARATION_FAILED']) {
         assert.equal(isRuntimeFault(code), false, code);
      }
   });

   test('each pause in a row is twice as long, up to the cap', () => {
      assert.equal(cooldownAfter(0), FIRST_COOLDOWN_SECONDS);
      assert.equal(cooldownAfter(FIRST_COOLDOWN_SECONDS), FIRST_COOLDOWN_SECONDS * 2);
      assert.equal(cooldownAfter(MAX_COOLDOWN_SECONDS), MAX_COOLDOWN_SECONDS);
   });
});
