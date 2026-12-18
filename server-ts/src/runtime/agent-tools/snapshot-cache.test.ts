import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { snapshotCache } from './snapshot-cache.ts';

const COMMIT = 'a'.repeat(40);

async function text(stream: ReadableStream<Uint8Array> | null): Promise<string> {
   assert.ok(stream);
   return await new Response(stream).text();
}

test('an archive at a commit is fetched once, then served from disk', async () => {
   const directory = mkdtempSync(join(tmpdir(), 'snapshot-cache-'));
   const cache = snapshotCache({ directory, maxBytes: 1024 * 1024 });
   let fetched = 0;
   const fetch = async () => {
      fetched += 1;
      return new Response('archive bytes');
   };
   const key = { workspaceId: 'ws-1', provider: 'github', repository: 'acme/app', commit: COMMIT };
   assert.equal(await text(await cache.open(key, fetch)), 'archive bytes');
   assert.equal(await text(await cache.open(key, fetch)), 'archive bytes');
   assert.equal(fetched, 1);
   // Another repository or commit is its own entry.
   await text(await cache.open({ ...key, repository: 'acme/other' }, fetch));
   assert.equal(fetched, 2);
   // A copy is never served to another workspace.
   await text(await cache.open({ ...key, workspaceId: 'ws-2' }, fetch));
   assert.equal(fetched, 3);
});

test('a name that is not a full commit id is never cached', async () => {
   const directory = mkdtempSync(join(tmpdir(), 'snapshot-cache-'));
   const cache = snapshotCache({ directory, maxBytes: 1024 * 1024 });
   let fetched = 0;
   const fetch = async () => {
      fetched += 1;
      return new Response('main');
   };
   const key = { workspaceId: 'ws-1', provider: 'github', repository: 'acme/app', commit: 'main' };
   await text(await cache.open(key, fetch));
   await text(await cache.open(key, fetch));
   assert.equal(fetched, 2);
   assert.deepEqual(readdirSync(directory), []);
});

test('the directory is kept under its cap, least recently used out first', async () => {
   const directory = mkdtempSync(join(tmpdir(), 'snapshot-cache-'));
   const cache = snapshotCache({ directory, maxBytes: 25 });
   const body = (fill: string) => async () => new Response(fill.repeat(10));
   const key = (n: number) => ({ workspaceId: 'ws-1', provider: 'github', repository: 'acme/app', commit: String(n).repeat(40) });
   await text(await cache.open(key(1), body('a')));
   await new Promise((resolve) => setTimeout(resolve, 20));
   await text(await cache.open(key(2), body('b')));
   await new Promise((resolve) => setTimeout(resolve, 20));
   await text(await cache.open(key(3), body('c')));
   await new Promise((resolve) => setTimeout(resolve, 50));
   const files = readdirSync(directory).filter((name) => !name.endsWith('.partial'));
   assert.equal(files.length, 2);
   let refetched = false;
   await text(await cache.open(key(1), async () => {
      refetched = true;
      return new Response('a'.repeat(10));
   }));
   assert.equal(refetched, true, 'the oldest entry was evicted');
});

test('an archive past the cap is served but not kept', async () => {
   const directory = mkdtempSync(join(tmpdir(), 'snapshot-cache-'));
   const cache = snapshotCache({ directory, maxBytes: 4 });
   const key = { workspaceId: 'ws-1', provider: 'github', repository: 'acme/app', commit: COMMIT };
   assert.equal(await text(await cache.open(key, async () => new Response('too large'))), 'too large');
   assert.deepEqual(readdirSync(directory).filter((name) => !name.endsWith('.partial')), []);
});
