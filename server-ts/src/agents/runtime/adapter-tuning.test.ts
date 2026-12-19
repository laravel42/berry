import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
   COMPACT_THRESHOLD_TOKENS,
   COMPACTION_CAPABLE,
   REASONING_CAPABLE,
   lowestOfLevels,
   reasoningForTier,
} from './adapter-tuning.ts';
import { lowestReasoningForCatalog } from './adapters/codex.ts';

test('the compaction threshold is 60k tokens, and Vibe is listed as capable', () => {
   assert.equal(COMPACT_THRESHOLD_TOKENS, 60_000);
   assert.equal(COMPACTION_CAPABLE.has('mistral'), true);
   assert.equal(COMPACTION_CAPABLE.has('codex'), false);
});

test('lowestOfLevels picks the lowest by the usual ordering', () => {
   assert.equal(lowestOfLevels(['high', 'low', 'medium']), 'low');
   assert.equal(lowestOfLevels(['max', 'high']), 'high');
   assert.equal(lowestOfLevels(['none', 'low']), 'none');
   assert.equal(lowestOfLevels([]), null);
});

test('reasoningForTier prefers the tier override, else the lowest offered', () => {
   assert.equal(reasoningForTier({ berry_high: 'high' }, 'berry_high', ['low', 'medium']), 'high');
   assert.equal(reasoningForTier({}, 'berry_mid', ['low', 'high']), 'low');
   assert.equal(reasoningForTier({}, null, []), null);
   assert.equal(REASONING_CAPABLE.has('codex'), true);
});

test('codex reads the lowest reasoning level from its own catalog', () => {
   const catalog = JSON.stringify({
      models: [
         { slug: 'gpt-5', display_name: 'GPT-5', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'low' }, { effort: 'high' }] },
         { slug: 'gpt-5-codex', display_name: 'Codex', supported_reasoning_levels: null },
         { slug: 'gpt-5-strings', display_name: 'Legacy', supported_reasoning_levels: ['medium', 'low'] },
      ],
   });
   assert.equal(lowestReasoningForCatalog(catalog, 'gpt-5'), 'low');
   assert.equal(lowestReasoningForCatalog(catalog, 'gpt-5-strings'), 'low', 'plain string levels still read');
   assert.equal(lowestReasoningForCatalog(catalog, 'gpt-5-codex'), null);
   assert.equal(lowestReasoningForCatalog(catalog, 'missing'), null);
   assert.equal(lowestReasoningForCatalog('not json', 'gpt-5'), null);
});
