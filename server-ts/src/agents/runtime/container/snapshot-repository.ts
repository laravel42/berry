import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, lstat, rename, rm, utimes } from 'node:fs/promises';
import { basename, dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { shellQuote } from '../../checkout.ts';
import { parseNumstat } from '../../delivery.ts';
import { baseCommitEnv, verify } from '../../verification.ts';
import { emitterSink } from './emitter.ts';
import type { RepositoryStep } from './handler.ts';
import type { LocalSession } from './local-session.ts';
import { applyMergeOverlay } from './merge-overlay.ts';
import { checkCommands, LOCKFILES, readPackageChecks, type PackageChecks, type PackageManager } from './package-checks.ts';
import { detectInstallCommands, INSTALL_LOCKFILE_NAMES, INSTALL_TIMEOUT_MS, installTail, type InstallOutcome } from '../dependency-install.ts';
import type { TaskEnvelope } from '../../../runtime/envelope.ts';
import { CANDIDATE_MAX_BYTES, CANDIDATE_MAX_DELETED, CANDIDATE_MAX_WRITTEN, type TaskDelivery } from '../../../runtime/lifecycle.ts';
import { killProcessesIn } from './process-reaper.ts';

/** The largest repository archive a snapshot accepts. */
export const MAX_SNAPSHOT_BYTES = 100 * 1024 * 1024;

/**
 * Writes a response body to `path`, refusing it once it passes `limit` bytes.
 * Streamed to disk rather than gathered in memory: an archive near the limit
 * held a hundred megabytes of buffers, then a hundred more to concatenate.
 */
export async function writeLimited(body: ReadableStream<Uint8Array>, path: string, limit: number): Promise<number> {
   let size = 0;
   const limiter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
         size += chunk.byteLength;
         if (size > limit) return done(new Error(`Repository archive exceeds the ${Math.round(limit / 1024 / 1024)} MiB snapshot limit`));
         done(null, chunk);
      },
   });
   try {
      await pipeline(Readable.fromWeb(body as never), limiter, createWriteStream(path, { mode: 0o600 }));
   } catch (error) {
      await rm(path, { force: true });
      throw error;
   }
   return size;
}

/** Fresh, credential-free snapshots. The control plane publishes the returned candidate. */
export function snapshotRepository(options: {
   fetch?: typeof fetch;
   /**
    * A directory that outlives sessions, where installed dependencies are kept
    * by repository and lockfile digest (`BERRY_DEPENDENCY_CACHE_DIR`). Null or
    * empty turns the cache off; dependencies then only move within a session.
    */
   dependencyCacheDir?: string | null;
   /**
    * Install the checkout's dependencies (the lockfile-detected frozen install,
    * or the project's `installCommand` override) before the agent starts.
    * True by default; a failure is reported to the run log and the agent,
    * never fails the run. Skipped when dependencies were carried over.
    */
   installDependencies?: boolean;
} = {}): RepositoryStep {
   const install = options.installDependencies ?? true;
   const cacheDir = (options.dependencyCacheDir === undefined ? process.env.BERRY_DEPENDENCY_CACHE_DIR ?? '' : options.dependencyCacheDir ?? '').trim();
   const cache = cacheDir === '' ? null : dependencyCache(cacheDir);
   /** The cache key a checkout started with: what it may be stored under at delivery. */
   const cacheKeys = new WeakMap<LocalSession, string>();
   const baselines = new WeakMap<LocalSession, string>();
   const merges = new WeakSet<LocalSession>();
   const packages = new WeakMap<LocalSession, PackageChecks>();
   const carried = new WeakSet<LocalSession>();
   /** What the pre-run dependency install did on this session, when it ran. */
   const installs = new WeakMap<LocalSession, InstallOutcome>();
   const git = 'git -c core.hooksPath=/dev/null -c core.fsmonitor=false';
   return {
      async prepare({ envelope, session, emit, signal }) {
         const repo = envelope.repo;
         if (!repo) return null;
         if (!repo.snapshotCommit) throw new Error('Repository snapshots require an updated Berry server');
         await session.open();
         // Made by the runtime, under a name nobody could have laid a link at,
         // then handed to the session's user so its commands can work in it.
         const directory = await mkdtemp(join(session.root, 'repo-'));
         await session.adopt(directory);
         const archive = `${directory}.tar.gz`;
         const response = await (options.fetch ?? fetch)(`${envelope.berry.apiUrl.replace(/\/+$/, '')}/api/v1/agent-tools/repository-snapshot`, {
            headers: { authorization: `Bearer ${envelope.berry.token}` }, redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
         });
         if (!response.ok || !response.body) throw new Error(`Repository snapshot unavailable (${response.status})`);
         await writeLimited(response.body, archive, MAX_SNAPSHOT_BYTES);
         await session.adopt(archive);
         try {
            const extract = await session.exec(`tar -xzf ${shellQuote(archive)} --strip-components=1 -C ${shellQuote(directory)}`, { cwd: directory });
            if (extract.exitCode !== 0) throw new Error('Could not unpack repository snapshot');
         } finally { await rm(archive, { force: true }); }
         const result = await session.exec(`${git} init -q && ${git} add -A && ${git} -c user.name=Berry -c user.email=agent@berry.invalid commit -q --allow-empty -m snapshot && ${git} rev-parse HEAD`, { cwd: directory });
         if (result.exitCode !== 0) throw new Error('Could not initialize repository snapshot');
         baselines.set(session, result.stdout.trim());
         if (repo.verifyCommands.length === 0) {
            const found = await readPackageChecks(directory);
            if (found) packages.set(session, found);
         }
         // After the baseline, so the branch's side of a conflict-resolution
         // run is part of the candidate: the baseline is the default branch.
         if (repo.merge && !repo.readOnly) {
            await applyMergeOverlay({ envelope, session, directory, fetch: options.fetch ?? fetch, signal });
            merges.add(session);
         }
         // After the baseline commit, so what is carried is never part of it.
         if (await carryDependencies(session, directory)) carried.add(session);
         else carried.delete(session);
         // Across sessions, only when the operator gave the runtime a lasting
         // directory: the same repository at the same lockfile installs the same tree.
         cacheKeys.delete(session);
         if (cache) {
            const digest = await lockDigest(directory);
            if (digest !== null) {
               const key = dependencyKey(repo.fullName, digest);
               cacheKeys.set(session, key);
               if (!carried.has(session) && (await cache.restore(session, key, directory))) carried.add(session);
            }
         }
         // Before the agent's first message: dependencies installed from the
         // committed lockfiles, so no run spends its first steps installing.
         // A failure is reported, not thrown: the agent can fix or run it itself.
         if (install && !carried.has(session)) {
            const outcome = await installDependencies({ envelope, session, directory, signal });
            if (outcome) {
               installs.set(session, outcome);
               const sink = emitterSink(emit);
               if (outcome.ok) await sink.appendOutput(envelope.runId, 'setup', `Dependencies installed before the run: ${outcome.command}`);
               else await sink.appendOutput(envelope.runId, 'setup', `Dependency install failed (exit ${outcome.exitCode}): ${outcome.command}\n${outcome.tail}`);
            }
         }
         await emitterSink(emit).appendRepositoryReady(envelope.runId, { repository: repo.fullName, branch: repo.branch, baseCommit: repo.snapshotCommit });
         return directory;
      },
      async deliver({ envelope, session, directory, emit, checkpoint }) {
         const repo = envelope.repo;
         if (!repo || repo.readOnly) return null;
         const baseline = baselines.get(session);
         if (!baseline || !/^[0-9a-f]{40,64}$/.test(baseline)) throw new Error('Repository baseline is missing');
         // Unfinished work is saved, not judged: its checks would fail for the
         // plain reason that it is not done.
         if (!checkpoint) {
            const report = await verify({
               session, directory, commands: await commandsFor(repo.verifyCommands, packages.get(session), directory),
               // The checkout's own baseline commit: the provider's is not in this repository.
               env: baseCommitEnv(baseline),
               // A quiet suite must not read as a dead stream.
               onProgress: () => emit({ type: 'task.progress' }),
            });
            // An empty list is not a failed suite. Recording it as `passed:
            // false` made every project with no checks look unverified.
            if (report.results.length > 0) {
               await emitterSink(emit).appendVerified(envelope.runId, {
                  passed: report.passed, complete: report.complete, durationMs: report.durationMs,
                  results: report.results.map((r) => ({ command: r.command, exitCode: r.exitCode, passed: r.passed, durationMs: r.durationMs, error: r.error })),
               });
            }
         }
         // A crash dump is never the work: a browser or tool that crashed in the
         // checkout left a 28 MB `core` there, and it failed the delivery on size.
         const untracked = await session.exec(`${git} ls-files --others --exclude-standard -z`, { cwd: directory });
         if (untracked.exitCode === 0) await removeCoreDumps(directory, untracked.stdout.split('\0').filter(Boolean));
         // Installed dependencies are never the work either. An agent ran
         // `npm install` in a repository with no .gitignore, and its 1,100 files
         // of node_modules, one GitHub write each, tripped the secondary rate
         // limit and failed the delivery. Only what the snapshot did not
         // already track is left out: a repository that vendors its
         // dependencies keeps delivering changes to them.
         await session.exec(`mkdir -p .git/info && printf '%s/\\n' ${INSTALLED_DIRECTORIES.map(shellQuote).join(' ')} >> .git/info/exclude`, { cwd: directory });
         const added = await session.exec(`${git} add -A && ${git} diff --cached --name-only --diff-filter=A -z ${shellQuote(baseline)}`, { cwd: directory });
         if (added.exitCode !== 0) throw new Error('Could not read the complete candidate');
         // Staged or committed by the agent itself, where the exclude does not
         // reach; and an editor's or a patch's leftovers this run added.
         const installed = added.stdout
            .split('\0')
            .filter((path) => path !== '' && (isInstalledPath(path) || isLeftoverFile(path)));
         for (let from = 0; from < installed.length; from += 200) {
            const paths = installed.slice(from, from + 200).map(shellQuote).join(' ');
            const unstaged = await session.exec(`${git} rm --cached -q -- ${paths}`, { cwd: directory });
            if (unstaged.exitCode !== 0) throw new Error('Could not leave installed dependencies out of the candidate');
         }
         const diff = await session.exec(`${git} diff --cached --numstat -z --no-renames ${shellQuote(baseline)}`, { cwd: directory });
         if (diff.exitCode !== 0) throw new Error('Could not read the complete candidate');
         const stat = parseNumstat(diff.stdout);
         const files: NonNullable<TaskDelivery['candidate']> = [];
         // Counted as the candidate grows, rather than serialising it again
         // for every file: a deleted vendor folder is tens of thousands.
         const size = { written: 0, deleted: 0, bytes: 2 };
         const add = (file: NonNullable<TaskDelivery['candidate']>[number]) => {
            files.push(file);
            if (file.content === null) size.deleted += 1;
            else size.written += 1;
            size.bytes += Buffer.byteLength(JSON.stringify(file)) + 1;
            const over = candidateOverLimit(size);
            if (over) throw new Error(candidateTooLarge(over, stat.files));
         };
         for (const path of stat.files) {
            const full = resolve(directory, path);
            const rel = relative(directory, full);
            if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error('Candidate path escapes the repository');
            try {
               const info = await lstat(full);
               if (!info.isFile() && !info.isSymbolicLink()) throw new Error('Unsupported candidate file');
               // `lstat` sees a link at the leaf, not one in the directories above
               // it. The runtime may be root here and the tree is the agent's, so a
               // file is only read where it really is inside the checkout.
               if (info.isFile()) {
                  const real = await realpath(full);
                  const home = await realpath(directory);
                  if (real !== home && !real.startsWith(home + sep)) throw new Error('Candidate path escapes the repository');
               }
               const bytes = info.isSymbolicLink() ? Buffer.from(await readlink(full)) : await readFile(full);
               add({ path, mode: info.isSymbolicLink() ? '120000' : (info.mode & 0o111) ? '100755' : '100644', content: bytes.toString('base64') });
            } catch (error) {
               if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
               add({ path, mode: '100644', content: null });
            }
         }
         baselines.delete(session);
         // Kept for the next session on this repository and lockfile, in the
         // background: the delivery does not wait on a copy of node_modules.
         const key = cacheKeys.get(session);
         cacheKeys.delete(session);
         if (cache && key && !checkpoint) {
            const digest = await lockDigest(directory);
            if (digest !== null && dependencyKey(repo.fullName, digest) === key) void cache.store(key, directory).catch(() => undefined);
         }
         // Said only when the overlay was really applied: the control plane
         // publishes a merge commit on nothing less.
         const merged = merges.delete(session);
         return { ...stat, committed: false, commit: null, branch: repo.branch, candidate: files, ...(merged ? { merged: true } : {}) };
      },
      async describe({ session, directory }) {
         return describeToolchain(session, directory, carried.has(session), installs.get(session) ?? null, install);
      },
   };
}

/** Which delivery limit a candidate of this size passes, or null when it is within them. */
export function candidateOverLimit(size: {
   written: number;
   deleted: number;
   bytes: number;
}): 'written' | 'deleted' | 'bytes' | null {
   if (size.written > CANDIDATE_MAX_WRITTEN) return 'written';
   if (size.deleted > CANDIDATE_MAX_DELETED) return 'deleted';
   if (size.bytes > CANDIDATE_MAX_BYTES) return 'bytes';
   return null;
}

/**
 * Why a change is too big to hand back, and where it is: the limit it
 * passed and the folders holding most of the changed files, so the person
 * reading it knows what to split off or leave to `composer`, `npm` and the like.
 */
export function candidateTooLarge(over: 'written' | 'deleted' | 'bytes', changed: string[]): string {
   const limit =
      over === 'written'
         ? `it writes more than ${CANDIDATE_MAX_WRITTEN} files`
         : over === 'deleted'
           ? `it deletes more than ${CANDIDATE_MAX_DELETED} files`
           : `its files come to more than ${Math.round((CANDIDATE_MAX_BYTES / 1024 / 1024) * 0.75)} MiB`;
   const folders = new Map<string, number>();
   for (const path of changed) {
      const parts = path.split('/');
      const folder = parts.length > 2 ? `${parts[0]}/${parts[1]}/` : parts.length === 2 ? `${parts[0]}/` : '(root)';
      folders.set(folder, (folders.get(folder) ?? 0) + 1);
   }
   const top = [...folders.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([folder, count]) => `${folder} (${count})`)
      .join(', ');
   return (
      `The change is too large to deliver in one run: ${limit}. ` +
      `${changed.length} files changed, most under ${top}. ` +
      'Split the change, and leave generated or vendored folders to the tool that installs them.'
   );
}

/** The cache entry for a repository at a lockfile digest. */
export function dependencyKey(repository: string, digest: string): string {
   return createHash('sha256').update(`${repository}\0${digest}`).digest('hex');
}

/** How many repository/lockfile entries the dependency cache keeps; the least recently used go first. */
const DEPENDENCY_CACHE_ENTRIES = 8;

/**
 * Installed dependencies kept across sessions, by repository and lockfile.
 *
 * Opt-in (`BERRY_DEPENDENCY_CACHE_DIR`), for a runtime with a volume that
 * outlives its sessions and agents that may share installs: what one run
 * installed is what the next run of that repository starts with. Only a
 * delivered run whose lockfiles are still the ones it started from is stored,
 * links are copied as links and never followed, and a restore runs as the
 * session's user, so it can only read what the cache lets everyone read.
 */
export function dependencyCache(root: string) {
   const entry = (key: string) => join(root, key);
   return {
      async restore(session: LocalSession, key: string, directory: string): Promise<boolean> {
         const source = join(entry(key), 'node_modules');
         const info = await lstat(source).catch(() => null);
         if (!info?.isDirectory()) return false;
         const target = join(directory, 'node_modules');
         if (await lstat(target).then(() => true, () => false)) return false;
         const copied = await session.exec(`cp -RP --preserve=mode,timestamps -- ${shellQuote(source)} ${shellQuote(target)}`, { cwd: directory });
         if (copied.exitCode !== 0) {
            await session.exec(`rm -rf -- ${shellQuote(target)}`, { cwd: directory });
            return false;
         }
         // Recently used: eviction goes by this.
         const now = new Date();
         await utimes(entry(key), now, now).catch(() => undefined);
         return true;
      },
      async store(key: string, directory: string): Promise<void> {
         const source = join(directory, 'node_modules');
         const info = await lstat(source).catch(() => null);
         if (!info?.isDirectory()) return;
         if (await lstat(entry(key)).then(() => true, () => false)) return;
         await mkdir(root, { recursive: true, mode: 0o755 });
         const staging = join(root, `.staging-${randomUUID()}`);
         try {
            await mkdir(staging, { mode: 0o755 });
            await cp(source, join(staging, 'node_modules'), { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
            await rename(staging, entry(key));
         } catch {
            await rm(staging, { recursive: true, force: true });
            return;
         }
         await this.evict();
      },
      /** Drops the least recently used entries past the bound, and staging left by a copy that died. */
      async evict(): Promise<void> {
         const names = await readdir(root).catch(() => [] as string[]);
         const entries: Array<{ path: string; at: number; staging: boolean }> = [];
         for (const name of names) {
            const info = await lstat(join(root, name)).catch(() => null);
            if (!info?.isDirectory()) continue;
            entries.push({ path: join(root, name), at: info.mtimeMs, staging: name.startsWith('.staging-') });
         }
         const hour = Date.now() - 60 * 60_000;
         for (const stale of entries.filter((item) => item.staging && item.at < hour)) await rm(stale.path, { recursive: true, force: true });
         const kept = entries.filter((item) => !item.staging).sort((a, b) => b.at - a.at);
         for (const old of kept.slice(DEPENDENCY_CACHE_ENTRIES)) await rm(old.path, { recursive: true, force: true });
      },
   };
}

/** Lockfiles are compared whole; an app's package-lock.json is past the 1 MiB other reads stop at. */
const MAX_LOCKFILE_BYTES = 32 * 1024 * 1024;

/** The checkout's lockfiles as one digest, or null when it commits none. Every ecosystem Berry installs from counts, not only the Node ones. */
async function lockDigest(directory: string): Promise<string | null> {
   const hash = createHash('sha256');
   let found = false;
   for (const file of INSTALL_LOCKFILE_NAMES) {
      try {
         const info = await lstat(join(directory, file));
         if (!info.isFile() || info.size > MAX_LOCKFILE_BYTES) continue;
         hash.update(`${file}\0`).update(await readFile(join(directory, file))).update('\0');
         found = true;
      } catch {
         // Not committed.
      }
   }
   return found ? hash.digest('hex') : null;
}

/**
 * Moves the last run's installed dependencies into the new checkout, then
 * removes the checkouts earlier runs on this session left behind.
 *
 * Every run unpacks a fresh checkout beside the old ones, and nothing removed
 * them: a session held four, each with a gigabyte of node_modules, until the
 * volume filled and agents spent their steps on `df` and reinstalling. The
 * install itself, a minute a run, was repeated by every continuation and
 * retry of the same task. Dependencies move only between checkouts of one
 * session, so nothing crosses from one session to another, and only when the
 * lockfiles are byte for byte the same. Entries are read without following a
 * link, and the moves run as the session's user.
 */
async function carryDependencies(session: LocalSession, directory: string): Promise<boolean> {
   const entries = await readdir(session.root, { withFileTypes: true }).catch(() => []);
   const earlier = entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('repo-') && join(session.root, entry.name) !== directory)
      .map((entry) => join(session.root, entry.name));
   if (earlier.length === 0) return false;
   let moved = false;
   const digest = await lockDigest(directory);
   const free = (await Promise.all(DEPENDENCY_MARKERS.map((marker) => lstat(join(directory, marker)).then(() => false, () => true)))).every(Boolean);
   if (digest !== null && free) {
      const candidates: Array<{ path: string; at: number }> = [];
      for (const checkout of earlier) {
         let at = 0;
         for (const marker of DEPENDENCY_MARKERS) {
            const info = await lstat(join(checkout, marker)).catch(() => null);
            if (info?.isDirectory()) at = Math.max(at, info.mtimeMs);
         }
         if (at > 0 && (await lockDigest(checkout)) === digest) {
            candidates.push({ path: checkout, at });
         }
      }
      const newest = candidates.sort((a, b) => b.at - a.at)[0];
      if (newest) moved = await moveDependencies(session, newest.path, directory);
   }
   // Nothing may go on running in a checkout that is about to be deleted: a
   // test suite left there held the test database for every later run.
   for (const checkout of earlier) await killProcessesIn(checkout);
   await session.exec(`rm -rf -- ${earlier.map(shellQuote).join(' ')}`, { cwd: session.root });
   return moved;
}

/**
 * Moves every node_modules of a checkout, the root's and each workspace
 * package's, into the same places in the new one, and keeps them only if
 * every link in them still resolves.
 *
 * Only the root's used to move. In a workspace (this repository's own:
 * server-ts, frontend, packages/*) the packages' node_modules stayed behind
 * and were deleted with the old checkout, and links an agent had made absolute
 * pointed into that deleted checkout. On 2026-12-19 a run spent its first
 * minute and a half on `find node_modules -type l`, `ls node_modules/@aws-sdk`
 * and a reinstall, every run, because each repair was carried into the next
 * checkout and broken again. Now links into the old checkout are pointed at
 * the new one; if any link still points nowhere, the dependencies are dropped
 * and the agent is told they are not installed, which costs one clean install
 * instead of a debugging session.
 */
async function moveDependencies(session: LocalSession, from: string, to: string): Promise<boolean> {
   const places = await dependencyFolders(from);
   const moved: string[] = [];
   for (const place of places) {
      const target = join(to, place);
      // A package that is gone from the new checkout keeps nothing.
      if (place !== 'node_modules' && !(await lstat(join(to, place, '..')).then((i) => i.isDirectory(), () => false))) continue;
      if (await lstat(target).then(() => true, () => false)) continue;
      const done = await session.exec(`mv -- ${shellQuote(join(from, place))} ${shellQuote(target)}`, { cwd: session.root });
      if (done.exitCode === 0) moved.push(target);
   }
   // The root's own install folder must be among them: package checks and the
   // agent's commands run from the root, not from a workspace package.
   if (!moved.some((target) => dirname(target) === to && (DEPENDENCY_MARKERS as readonly string[]).includes(basename(target)))) {
      if (moved.length > 0) await session.exec(`rm -rf -- ${moved.map(shellQuote).join(' ')}`, { cwd: to });
      return false;
   }
   const quoted = moved.map(shellQuote).join(' ');
   // Links an earlier run made absolute name the old checkout: point them here.
   const prefix = from.endsWith('/') ? from : `${from}/`;
   await session.exec(
      `find ${quoted} -type l -lname ${shellQuote(`${prefix}*`)} -print0 | ` +
         `while IFS= read -r -d '' link; do target=$(readlink -- "$link"); ln -sfn -- ${shellQuote(to)}"/\${target#${prefix}}" "$link"; done`,
      { cwd: to }
   );
   // `-xtype l`: a link whose target does not exist.
   const dangling = await session.exec(`find ${quoted} -xtype l -print -quit`, { cwd: to });
   if (dangling.exitCode !== 0 || dangling.stdout.trim() !== '') {
      await session.exec(`rm -rf -- ${quoted}`, { cwd: to });
      return false;
   }
   return true;
}

/** The folders an install fills, at any level the carry looks at. */
const DEPENDENCY_MARKERS = ['node_modules', '.venv', 'vendor'] as const;

/** Each installed-dependency folder of a checkout, relative to it: the root's, then packages' (two levels down at most). */
async function dependencyFolders(checkout: string): Promise<string[]> {
   const found: string[] = [];
   const has = async (dir: string, marker: string) => lstat(join(dir, marker)).then((i) => i.isDirectory(), () => false);
   for (const marker of DEPENDENCY_MARKERS) if (await has(checkout, marker)) found.push(marker);
   const walk = async (relative: string, depth: number): Promise<void> => {
      if (depth > 2) return;
      const entries = await readdir(join(checkout, relative), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
         if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === 'vendor' || entry.name.startsWith('.')) continue;
         const child = relative ? `${relative}/${entry.name}` : entry.name;
         for (const marker of DEPENDENCY_MARKERS) if (await has(join(checkout, child), marker)) found.push(`${child}/${marker}`);
         await walk(child, depth + 1);
      }
   };
   await walk('', 1);
   return found;
}

/** The command that installs from a committed lockfile without changing it. */
const INSTALL: Record<PackageManager, string> = {
   npm: 'npm ci',
   pnpm: 'pnpm install --frozen-lockfile',
   yarn: 'yarn install --frozen-lockfile',
   bun: 'bun install --frozen-lockfile',
};

/**
 * One install per checkout. A scaffold ran `--package-lock-only` (a full
 * resolve, no binaries), then a real install, then deleted node_modules and
 * installed a third time because npm had printed a deprecation.
 */
const INSTALL_ONCE =
   'That is the only install. Do not use --package-lock-only in its place: it leaves no binaries, so the next command installs again. ' +
   'Do not delete node_modules or install again because of an audit, funding or deprecation notice. That notice is not a missing dependency and not a reason to change a version.';

/**
 * What the agent would otherwise spend its first steps finding out: which
 * package manager, which Node, and whether dependencies are installed. Runs
 * opened with `cat .nvmrc`, `node --version`, `ls *lock*` and
 * `test -d node_modules`, one reply each, in a third of all runs.
 */
async function describeToolchain(
   session: LocalSession,
   directory: string,
   carried: boolean,
   outcome: InstallOutcome | null,
   installEnabled: boolean
): Promise<string> {
   const manifest = await readRegularFile(join(directory, 'package.json'));
   const lines: string[] = [];
   let lock: readonly [string, PackageManager] | undefined;
   let manager: PackageManager = 'npm';
   if (manifest !== null) {
      const lockfiles = (await Promise.all(LOCKFILES.map(async (entry) => (await lstat(join(directory, entry[0])).then((i) => i.isFile(), () => false)) ? entry : null)))
         .filter((entry) => entry !== null);
      lock = lockfiles[0];
      const pins = toolchainPins({
         packageJson: manifest,
         nvmrc: await readRegularFile(join(directory, '.nvmrc')),
         nodeVersion: await readRegularFile(join(directory, '.node-version')),
         toolVersions: await readRegularFile(join(directory, '.tool-versions')),
      });
      const declared = pins.manager;
      manager = lock?.[1] ?? declared?.name ?? 'npm';
      const named = declared ? `${declared.name}${declared.version ? ` ${declared.version}` : ''}` : '';
      lines.push(
         lock
            ? `- Packages: ${manager}, from the committed ${lock[0]}. Install, build and test with it.` +
                 (declared && declared.name === manager && declared.version ? ` package.json's packageManager pins ${named}.` : '') +
                 (declared && declared.name !== manager ? ` package.json's packageManager names ${named}, but the committed lockfile is ${manager}'s; follow the lockfile.` : '')
            : declared
              ? `- Packages: ${named}, from package.json's packageManager. No lockfile is committed.`
              : '- Packages: no lockfile is committed and package.json names no packageManager; npm is the default.'
      );
      const node = pins.node;
      if (!node) {
         lines.push(`- Node: ${process.versions.node}; the repository pins no version (no .nvmrc, .node-version, .tool-versions, volta or engines entry).`);
      } else if (!node.exact) {
         lines.push(`- Node: ${process.versions.node}. ${node.source} asks for ${node.version}; if that range excludes this version, run nvm install with one it allows before anything that needs it.`);
      } else {
         const wanted = node.version.replace(/^v/, '');
         const installed = await readdir(join(session.root, '.nvm', 'versions', 'node')).catch(() => [] as string[]);
         const has = /^\d+(\.\d+){0,2}$/.test(wanted) && installed.some((version) => version === `v${wanted}` || version.startsWith(`v${wanted}.`));
         const installNode = node.source === '.nvmrc' ? 'nvm install' : `nvm install ${wanted}`;
         lines.push(
            has
               ? `- Node: ${node.source} asks for ${node.version}. It is installed in this workspace, and every command already runs on it.`
               : `- Node: ${node.source} asks for ${node.version}. Run ${installNode} once before anything that needs it; every later command then runs on it.`
         );
      }
   }
   const present = await lstat(join(directory, 'node_modules')).then((info) => info.isDirectory(), () => false);
   if (carried) {
      lines.push('- Dependencies: installed dependencies are in place from this task\'s previous run, from the same lockfiles. Do not reinstall unless a command reports something missing. An audit or deprecation notice is not something missing.');
   } else if (outcome) {
      lines.push(
         outcome.ok
            ? `- Dependencies: installed for you before you started: ${outcome.command}${outcome.lockfile ? ` (from the committed ${outcome.lockfile})` : ''}. ${INSTALL_ONCE}`
            : `- Dependencies: Berry ran ${outcome.command} before you started and it failed with exit code ${outcome.exitCode}. Last output: ${outcome.tail || '(none)'}. Fix the cause or install by hand before anything that needs the dependencies; they are not in place.`
      );
   } else if (!installEnabled) {
      lines.push(
         present
            ? '- Dependencies: node_modules is committed in the repository.'
            : `- Dependencies: not installed. Run ${lock ? INSTALL[manager] : `${manager} install`} when the task needs to build, run or test, and not before. ${INSTALL_ONCE}`
      );
   } else {
      lines.push(
         present
            ? '- Dependencies: node_modules is committed in the repository.'
            : '- Dependencies: nothing was installed before you started (no lockfile Berry recognizes is committed, or the project installs nothing). Install what the task needs, and only that.'
      );
   }
   if (lines.length === 0) return '';
   return '\n\nYour toolchain, as Berry found it before you started\n' + lines.join('\n') + '\n';
}

/**
 * The frozen install for this checkout, run once before the agent starts.
 * The project's `installCommand` overrides detection; empty installs nothing.
 * Returns null when there is nothing to run, and never throws: a failed
 * install is reported to the run log and the agent's first message.
 */
async function installDependencies(options: {
   envelope: TaskEnvelope;
   session: LocalSession;
   directory: string;
   signal?: AbortSignal | undefined;
}): Promise<InstallOutcome | null> {
   const repo = options.envelope.repo;
   if (!repo) return null;
   const override = repo.installCommand;
   if (override === '') return null;
   const present = (await Promise.all(INSTALL_LOCKFILE_NAMES.map(async (file) => (await lstat(join(options.directory, file)).then((i) => i.isFile(), () => false)) ? file : null))).filter(
      (file): file is string => file !== null
   );
   // Every recognized lockfile installs, not only the first: a repository
   // with a Node lockfile and a stray requirements.txt gets both. The
   // project's override replaces them all.
   const detected = override ? [{ command: override, lockfile: null as string | null, ecosystem: 'custom' }] : detectInstallCommands(present);
   if (detected.length === 0) return null;
   const results = [];
   for (const step of detected) {
      if (options.signal?.aborted) break;
      // The run's own cancellation reaches the install: a cancelled run must
      // not sit in a twenty-minute install nobody will read.
      const result = await options.session.exec(step.command, { cwd: options.directory, timeoutMs: INSTALL_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) });
      results.push({ step, result });
   }
   const failed = results.find((entry) => entry.result.exitCode !== 0);
   const last = results[results.length - 1];
   if (!last) return null;
   return {
      command: results.map((entry) => entry.step.command).join(' && '),
      lockfile: results.map((entry) => entry.step.lockfile).filter((l): l is string => l !== null).join(', ') || null,
      ecosystem: failed ? failed.step.ecosystem : last.step.ecosystem,
      ok: !failed,
      exitCode: (failed ?? last).result.exitCode,
      tail: installTail((failed ?? last).result.stdout, (failed ?? last).result.stderr),
   };
}

export interface ToolchainPins {
   /** package.json's `packageManager`, when it names a manager Berry installs with. */
   manager?: { name: PackageManager; version: string | null };
   /** The first Node pin found. `exact` is false for an engines range. */
   node?: { source: string; version: string; exact: boolean };
}

/**
 * The versions a repository asks for, from every file that can ask.
 *
 * .nvmrc alone missed most pins: a repository on .node-version, asdf's
 * .tool-versions, Volta or `engines.node` was told it pinned nothing, and a
 * pnpm project with no lockfile yet was told npm was its manager.
 */
export function toolchainPins(files: {
   packageJson: string | null;
   nvmrc?: string | null;
   nodeVersion?: string | null;
   toolVersions?: string | null;
}): ToolchainPins {
   const pins: ToolchainPins = {};
   let manifest: Record<string, unknown> = {};
   try {
      const parsed: unknown = JSON.parse(files.packageJson ?? '{}');
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) manifest = parsed as Record<string, unknown>;
   } catch {
      // An unreadable package.json pins nothing; the install reports it.
   }
   const declared = typeof manifest.packageManager === 'string' ? /^(npm|pnpm|yarn|bun)(?:@([^+\s]+))?/.exec(manifest.packageManager.trim()) : null;
   if (declared) pins.manager = { name: declared[1] as PackageManager, version: declared[2] ?? null };

   const firstLine = (text: string | null | undefined) => text?.split('\n')[0]?.trim() ?? '';
   const toolVersion = (files.toolVersions ?? '')
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .find(([tool]) => tool === 'nodejs' || tool === 'node')?.[1];
   const volta = typeof manifest.volta === 'object' && manifest.volta !== null ? (manifest.volta as Record<string, unknown>).node : undefined;
   const engines = typeof manifest.engines === 'object' && manifest.engines !== null ? (manifest.engines as Record<string, unknown>).node : undefined;
   const candidates: Array<[string, unknown, boolean]> = [
      ['.nvmrc', firstLine(files.nvmrc), true],
      ['.node-version', firstLine(files.nodeVersion), true],
      ['.tool-versions', toolVersion, true],
      ["package.json's volta.node", volta, true],
      ["package.json's engines.node", engines, false],
   ];
   for (const [source, version, exact] of candidates) {
      if (typeof version === 'string' && version.trim() !== '') {
         pins.node = { source, version: version.trim(), exact };
         break;
      }
   }
   return pins;
}

/**
 * The project's commands, else the default branch's package checks. Those run
 * only where dependencies were installed: in a checkout without node_modules
 * every one fails on a missing binary, which says nothing about the work.
 */
async function commandsFor(configured: string[], found: PackageChecks | undefined, directory: string): Promise<string[]> {
   if (configured.length > 0 || !found) return configured;
   const installed = await lstat(join(directory, 'node_modules')).then((info) => info.isDirectory(), () => false);
   return installed ? checkCommands(found, await readRegularFile(join(directory, 'package.json'))) : [];
}

/** A file's text, only when it is a regular file: a link in the agent's tree is never followed. */
async function readRegularFile(path: string): Promise<string | null> {
   try {
      const info = await lstat(path);
      if (!info.isFile() || info.size > 1024 * 1024) return null;
      return await readFile(path, 'utf8');
   } catch {
      return null;
   }
}

/**
 * Folders a package manager, interpreter or build tool fills, at any depth.
 * None of them is ever source, whatever the repository's .gitignore says.
 */
export const INSTALLED_DIRECTORIES: readonly string[] = [
   // No 'vendor': Go repositories commit their vendored dependencies, and an
   // added file under vendor/ is work, not an install.
   'node_modules', 'bower_components', '.pnpm-store',
   '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.venv', '.tox',
   '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache',
];

/** Whether a repository path lies inside one of `INSTALLED_DIRECTORIES`. */
export function isInstalledPath(path: string): boolean {
   return path.split('/').slice(0, -1).some((segment) => INSTALLED_DIRECTORIES.includes(segment));
}

/**
 * Whether a new file is a copy kept beside the real one: `x.tsx.bak`,
 * `x.orig`, `x.rej`, `x~`, an editor's swap file. An agent saved
 * `channel/[id].tsx.bak` before editing the screen, and it shipped in the
 * pull request. Only files the run added are left out, so a repository that
 * tracks such a file still delivers changes to it.
 */
export function isLeftoverFile(path: string): boolean {
   return /(\.(bak|orig|rej|swp|swo)|~)$/.test(path);
}

/** Whether a file's first bytes are an ELF core dump: the magic, then e_type 4 (ET_CORE). */
export function isCoreDump(head: Uint8Array): boolean {
   if (head.length < 18) return false;
   if (head[0] !== 0x7f || head[1] !== 0x45 || head[2] !== 0x4c || head[3] !== 0x46) return false;
   // e_type sits at offset 16, in the file's own byte order (EI_DATA: 1 little, 2 big).
   const type = head[5] === 2 ? (head[16]! << 8) | head[17]! : head[16]! | (head[17]! << 8);
   return type === 4;
}

/**
 * Deletes the untracked files named like a core dump (`core`, `core.1234`)
 * that really are one. A `core/` folder or a source file called core is left
 * alone: only the name and the ELF header together say crash dump.
 */
async function removeCoreDumps(directory: string, paths: string[]): Promise<void> {
   for (const path of paths) {
      if (!/(^|\/)core(\.\d+)?$/.test(path)) continue;
      const full = resolve(directory, path);
      const rel = relative(directory, full);
      if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) continue;
      try {
         const info = await lstat(full);
         if (!info.isFile()) continue;
         const handle = await open(full, 'r');
         try {
            const head = new Uint8Array(18);
            await handle.read(head, 0, 18, 0);
            if (!isCoreDump(head)) continue;
         } finally {
            await handle.close();
         }
         await rm(full, { force: true });
      } catch {
         // Unreadable or gone: the size check below still guards the delivery.
      }
   }
}
