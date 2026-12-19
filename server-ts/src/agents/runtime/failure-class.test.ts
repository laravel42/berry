import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { classifyRuntimeFailure } from './failure-class.ts';

describe('classifyRuntimeFailure', () => {
   const retryable = (message: string) => classifyRuntimeFailure({ code: 'RUNTIME_ERROR', message, retryable: true });

   test('a config the CLI refuses is not retried (2026-12-18)', () => {
      for (const message of [
         "Error: Cannot load the Vibe config. outside_workdir: Input should be 'ask' or 'deny'",
         "Error: Cannot load the Vibe config. mcp_servers.0: Unable to extract tag using discriminator 'transport'",
         'Error: Invalid configuration: mcp_servers from user-toml must be a list, not a dictionary.',
         "error: unexpected argument '--tools' found",
      ]) {
         const failure = retryable(message);
         assert.equal(failure.code, 'RUNTIME_PROTOCOL', message);
         assert.equal(failure.retryable, false, message);
      }
   });

   test('an expired login is not retried', () => {
      const failure = retryable('Error: Your Mistral sign-in has expired. Run `vibe --setup` to sign in again, then retry');
      assert.deepEqual([failure.code, failure.retryable], ['AUTH_EXPIRED', false]);
   });

   test('a missing CLI is not retried', () => {
      assert.equal(retryable('spawn vibe ENOENT').code, 'RUNTIME_NOT_INSTALLED');
   });

   test('anything else keeps what the adapter said', () => {
      assert.deepEqual(retryable('socket hang up'), { code: 'RUNTIME_ERROR', message: 'socket hang up', retryable: true });
      const quota = classifyRuntimeFailure({ code: 'QUOTA_EXHAUSTED', message: 'please log in again later', retryable: true });
      assert.equal(quota.code, 'QUOTA_EXHAUSTED');
   });
});
