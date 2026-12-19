import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cacheShare } from './learning.ts';

test('a runtime that served little from its cache is flagged once there is enough input to tell', () => {
   assert.deepEqual(cacheShare(0, 0), { cachedShare: null, notCaching: false });
   // Too little input to judge yet.
   assert.deepEqual(cacheShare(20_000, 0), { cachedShare: 0, notCaching: false });
   assert.deepEqual(cacheShare(3_800_000, 0), { cachedShare: 0, notCaching: true });
   assert.deepEqual(cacheShare(200_000, 800_000), { cachedShare: 0.8, notCaching: false });
});
