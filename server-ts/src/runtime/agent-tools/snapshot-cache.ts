import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/**
 * Repository archives kept on disk, by repository and commit.
 *
 * Every run on a task asked GitHub for the same tarball again: a retry, a
 * continuation, a review's rerun, all at one commit. A commit's archive never
 * changes, so the bytes are kept under a name made from the provider,
 * repository and full commit id, and the least recently used are dropped once
 * the directory passes its size cap. Only a full commit id is cached; a branch
 * name or a short id is passed through. Access is decided before this is
 * reached: the route has already authorized the task for that snapshot.
 */
export interface SnapshotCache {
   /** The archive, from disk or from `fetch` (kept on the way through). */
   open(key: SnapshotKey, fetch: () => Promise<Response>): Promise<ReadableStream<Uint8Array> | null>;
}

export interface SnapshotKey {
   /** Part of the key so a copy is only served to the workspace that fetched it. */
   workspaceId: string;
   provider: string;
   repository: string;
   commit: string;
}

/** An archive larger than this is served but never kept. */
const MAX_ENTRY_BYTES = 200 * 1024 * 1024;

export function snapshotCache(options: { directory: string; maxBytes: number }): SnapshotCache {
   const { directory, maxBytes } = options;
   const entryBytes = Math.min(MAX_ENTRY_BYTES, maxBytes);
   let evicting: Promise<void> | null = null;

   const evict = async () => {
      const names = await readdir(directory).catch(() => [] as string[]);
      const files: Array<{ path: string; size: number; at: number; partial: boolean }> = [];
      for (const name of names) {
         const info = await stat(join(directory, name)).catch(() => null);
         if (!info?.isFile()) continue;
         files.push({ path: join(directory, name), size: info.size, at: info.mtimeMs, partial: name.endsWith('.partial') });
      }
      const hour = Date.now() - 60 * 60_000;
      let total = 0;
      for (const file of files) {
         if (file.partial && file.at < hour) await rm(file.path, { force: true });
         else total += file.size;
      }
      for (const file of files.filter((item) => !item.partial).sort((a, b) => a.at - b.at)) {
         if (total <= maxBytes) break;
         await rm(file.path, { force: true });
         total -= file.size;
      }
   };

   return {
      async open(key, fetch) {
         if (!/^[0-9a-f]{40,64}$/i.test(key.commit)) return bodyOf(await fetch());
         const path = join(directory, `${createHash('sha256').update(`${key.workspaceId}\0${key.provider}\0${key.repository}\0${key.commit.toLowerCase()}`).digest('hex')}.tar.gz`);
         const cached = await openFile(path);
         if (cached) return cached;
         const body = bodyOf(await fetch());
         if (!body) return null;
         // Kept first, then served from disk: the runtime unpacks nothing until
         // it has the whole archive anyway, and a copy split between a slow
         // reader and the disk would hold the difference in memory.
         const kept = await keep(body, path, entryBytes);
         if (!kept) {
            // Too large to keep, or the disk refused it: served as it was.
            return bodyOf(await fetch());
         }
         evicting ??= evict()
            .catch(() => undefined)
            .finally(() => {
               evicting = null;
            });
         return (await openFile(path)) ?? bodyOf(await fetch());
      },
   };

   async function keep(body: ReadableStream<Uint8Array>, path: string, limit: number): Promise<boolean> {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const partial = `${path}.${randomUUID()}.partial`;
      let size = 0;
      const limiter = new Transform({
         transform(chunk: Buffer, _encoding, done) {
            size += chunk.byteLength;
            if (size > limit) return done(new Error('too large to keep'));
            done(null, chunk);
         },
      });
      try {
         await pipeline(Readable.fromWeb(body as never), limiter, createWriteStream(partial, { mode: 0o600 }));
         await rename(partial, path);
         return true;
      } catch {
         await body.cancel().catch(() => undefined);
         await rm(partial, { force: true });
         return false;
      }
   }
}

/**
 * The file as a stream, opened now: an eviction that unlinks it afterwards
 * leaves this reader its bytes. Marked as just used, for the eviction order.
 */
async function openFile(path: string): Promise<ReadableStream<Uint8Array> | null> {
   const handle = await open(path, 'r').catch(() => null);
   if (!handle) return null;
   const info = await handle.stat().catch(() => null);
   if (!info?.isFile()) {
      await handle.close();
      return null;
   }
   const now = new Date();
   await utimes(path, now, now).catch(() => undefined);
   return Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array>;
}

function bodyOf(response: Response): ReadableStream<Uint8Array> | null {
   return response.ok && response.body ? response.body : null;
}
