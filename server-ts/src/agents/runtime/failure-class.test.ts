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

test('a locked system keyring is its own non-retryable failure, whatever the CLI calls it', () => {
   const vibe = classifyRuntimeFailure({
      code: 'RUNTIME_ERROR',
      message:
         "Reading API keys from the system keyring (set them as environment variables to skip this)\nError: Can't read your Mistral sign-in from the credential store (The OS keyring has not answered for OIDC credentials). Unlock the system keyring or approve its prompt.",
      retryable: true,
   });
   assert.equal(vibe.code, 'AI_RUNTIME_KEYRING_LOCKED');
   assert.equal(vibe.retryable, false);
   assert.equal(classifyRuntimeFailure({ code: 'RUNTIME_ERROR', message: 'The keyring is locked.', retryable: true }).code, 'AI_RUNTIME_KEYRING_LOCKED');
   // Unrelated failures are left alone.
   assert.equal(classifyRuntimeFailure({ code: 'RUNTIME_ERROR', message: 'socket hang up', retryable: true }).code, 'RUNTIME_ERROR');
});
