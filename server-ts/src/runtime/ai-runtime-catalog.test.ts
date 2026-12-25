import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
   AI_RUNTIME_CATALOG,
   AI_RUNTIME_IDS,
   awsRegion,
   isApiTokenRuntime,
   takesBaseUrl,
   takesRegion,
   withWorkstationCliPresence,
} from './ai-runtime-catalog.ts';

describe('AI runtime catalog', () => {
   test('lists only connectable runtimes, each exactly once', () => {
      assert.equal(AI_RUNTIME_CATALOG.length, 15);
      assert.deepEqual(
         [...AI_RUNTIME_CATALOG.map((runtime) => runtime.id)].sort(),
         [...AI_RUNTIME_IDS].sort()
      );
      assert.equal(new Set(AI_RUNTIME_CATALOG.map((runtime) => runtime.id)).size, 15);
   });

   test('advertises only a fully implemented integration', () => {
      assert.deepEqual(
         AI_RUNTIME_CATALOG.map((runtime) => runtime.id),
         ['claude', 'codex', 'cursor', 'grok', 'kiro', 'qoder', 'gemini-cli', 'mistral', 'kimi', 'openai', 'xai', 'anthropic', 'gemini', 'bedrock', 'lmstudio']
      );
      for (const runtime of AI_RUNTIME_CATALOG) {
         assert.equal(runtime.availability, 'available', runtime.id);
         assert.equal(runtime.unavailableReason, null, runtime.id);
      }
      for (const id of ['claude', 'codex', 'cursor', 'grok', 'kiro', 'mistral', 'qoder', 'kimi', 'gemini-cli']) {
         const runtime = AI_RUNTIME_CATALOG.find((entry) => entry.id === id);
         assert.equal(runtime?.executionMode, 'agent_process', id);
         assert.equal(runtime?.billing, 'subscription', id);
      }
      for (const id of ['openai', 'xai', 'anthropic', 'gemini', 'bedrock']) {
         const runtime = AI_RUNTIME_CATALOG.find((entry) => entry.id === id);
         assert.equal(runtime?.executionMode, 'direct_inference', id);
         assert.equal(runtime?.billing, 'api_billing', id);
         assert.equal(runtime?.localProcess, false, id);
         assert.equal(isApiTokenRuntime(id), true, id);
         assert.equal(takesBaseUrl(id), false, id);
      }
   });

   test('LM Studio is called directly at its own address and is not API billing', () => {
      const lmstudio = AI_RUNTIME_CATALOG.find((entry) => entry.id === 'lmstudio');
      assert.equal(lmstudio?.executionMode, 'direct_inference');
      assert.equal(lmstudio?.billing, 'provider_dependent');
      assert.equal(lmstudio?.localProcess, false);
      assert.equal(lmstudio?.capabilities.tools, 'supported');
      assert.equal(isApiTokenRuntime('lmstudio'), true);
      assert.equal(takesBaseUrl('lmstudio'), true);
      for (const id of ['claude', 'codex', 'cursor', 'grok', 'kiro', 'mistral', 'qoder', 'kimi', 'gemini-cli']) {
         assert.equal(isApiTokenRuntime(id), false, id);
      }
   });

   test('Amazon Bedrock is an API-key provider called in a named AWS Region', () => {
      const bedrock = AI_RUNTIME_CATALOG.find((entry) => entry.id === 'bedrock');
      assert.equal(bedrock?.executionMode, 'direct_inference');
      assert.equal(bedrock?.billing, 'api_billing');
      assert.equal(isApiTokenRuntime('bedrock'), true);
      assert.equal(takesRegion('bedrock'), true);
      assert.equal(takesBaseUrl('bedrock'), false);
      assert.equal(takesRegion('anthropic'), false);
      assert.equal(awsRegion(' US-East-1 '), 'us-east-1');
      assert.equal(awsRegion('ap-southeast-2'), 'ap-southeast-2');
      assert.equal(awsRegion('us-gov-west-1'), 'us-gov-west-1');
      for (const bad of ['', 'us-east', 'evil.example.com', 'us-east-1.evil.com', 'us-east-1/x', 'a-b-1']) {
         assert.equal(awsRegion(bad), null, bad);
      }
   });

   test('keeps identity, billing, and official evidence explicit', () => {
      for (const runtime of AI_RUNTIME_CATALOG) {
         assert.ok(runtime.provider.length > 0, runtime.id);
         assert.ok(runtime.billingDetail.length > 0, runtime.id);
         assert.ok(runtime.connectionMethods.length > 0, runtime.id);
         assert.ok(runtime.officialSources.length > 0, runtime.id);
         assert.ok(
            runtime.officialSources.every((source) => source.startsWith('https://')),
            runtime.id
         );
      }
   });

   test('omits products that are not yet connectable', () => {
      for (const id of ['opencode', 'openclaw', 'hermes', 'pi', 'antigravity', 'trae-cli', 'qwen']) {
         assert.equal(AI_RUNTIME_CATALOG.find((runtime) => runtime.id === id), undefined, id);
      }
   });

   test('installed is the CLI on PATH, not product connectability', () => {
      const grok = AI_RUNTIME_CATALOG.find((runtime) => runtime.id === 'grok');
      assert.ok(grok);
      const present = withWorkstationCliPresence(grok, { available: true, reason: null });
      assert.equal(present.installed, true);
      assert.equal(present.availability, 'available');
      const missing = withWorkstationCliPresence(grok, {
         available: false,
         reason: 'grok is not installed on this workstation.',
      });
      assert.equal(missing.installed, false);
      assert.equal(missing.availability, 'available');
      assert.equal(withWorkstationCliPresence(grok, undefined).installed, false);
      const blocked = { ...grok, availability: 'blocked' as const, unavailableReason: 'not shipped' };
      assert.equal(withWorkstationCliPresence(blocked, { available: true, reason: null }).installed, false);
   });
});
