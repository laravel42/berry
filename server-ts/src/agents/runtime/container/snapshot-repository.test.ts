import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalSession } from './local-session.ts';
import { candidateOverLimit, candidateTooLarge, isCoreDump, isInstalledPath, isLeftoverFile, snapshotRepository, toolchainPins, writeLimited } from './snapshot-repository.ts';
import { CANDIDATE_MAX_BYTES, CANDIDATE_MAX_DELETED, CANDIDATE_MAX_WRITTEN, taskDeliverySchema } from '../../../runtime/lifecycle.ts';
import type { Emit } from './emitter.ts';
import { withHandoffFile } from '../../../runs/handoff.ts';
import { sampleEnvelope } from '../../../runtime/envelope.test.ts';
import { shellQuote } from '../../checkout.ts';

test('snapshot work returns complete candidate bytes, including commits, without a Git credential or push', async (t) => {
   const root = await mkdtemp(join(tmpdir(), 'berry-snapshot-test-'));
   t.after(() => rm(root, { recursive: true, force: true }));
   await mkdir(join(root, 'source'));
   await writeFile(join(root, 'source', 'keep.txt'), 'before');
   await writeFile(join(root, 'source', 'remove.txt'), 'gone');
   const session = new LocalSession({ id: 'test', root });
   const archivePath = join(root, 'archive.tar.gz');
   assert.equal((await session.exec(`tar -czf ${shellQuote(archivePath)} source`)).exitCode, 0);
   const archive = await readFile(archivePath);
   const repository = snapshotRepository({ fetch: (async (_url, init) => {
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer scoped-task-token');
      return new Response(archive);
   }) as typeof fetch });
   const envelope = sampleEnvelope({ berry: { apiUrl: 'https://berry.test', token: 'scoped-task-token' }, repo: {
      fullName: 'berry/app', branch: 'agent/task', baseBranch: 'main', snapshotCommit: 'a'.repeat(40),
      credential: { username: '', password: '' }, verifyCommands: [], issueReference: 'B-1', issueTitle: 'Test',
   } });
   const events: Array<{ type: string; message?: { kind?: string } }> = [];
   const emit = (event: { type: string; message?: { kind?: string } }) => {
      events.push(event);
   };
   const directory = await repository.prepare({ envelope, session, warm: false, emit });
   assert.ok(directory);
   await writeFile(join(directory, 'keep.txt'), 'after');
   await rm(join(directory, 'remove.txt'));
   assert.equal((await session.exec('git add -A && git -c user.name=Agent -c user.email=agent@test.invalid commit -qm work', { cwd: directory })).exitCode, 0);
   await writeFile(join(directory, 'binary.dat'), Buffer.from([0, 255, 1]));
   const delivery = await repository.deliver({ envelope, session, directory, summary: 'done', emit });
   assert.equal(
      events.some((event) => event.message?.kind === 'verified'),
      false,
      'a project with no checks must not record a failed verification'
   );
   assert.ok(delivery?.candidate);
   assert.deepEqual(delivery.candidate.map((file) => file.path).sort(), ['binary.dat', 'keep.txt', 'remove.txt']);
   assert.equal(delivery.candidate.find((file) => file.path === 'remove.txt')?.content, null);
   assert.equal(delivery.candidate.find((file) => file.path === 'keep.txt')?.content, Buffer.from('after').toString('base64'));
   assert.equal(delivery.committed, false);
   assert.equal((await session.exec('git remote', { cwd: directory })).stdout, '');
   assert.equal((await session.exec('printf "%s" "${BERRY_GIT_TOKEN:-absent}"', { cwd: directory })).stdout, 'absent');
});

test('installed dependencies are left out of the candidate unless the repository already tracked them', async (t) => {
   const root = await mkdtemp(join(tmpdir(), 'berry-snapshot-test-'));
   t.after(() => rm(root, { recursive: true, force: true }));
   await mkdir(join(root, 'source', 'vendor', 'node_modules', 'pinned'), { recursive: true });
   await writeFile(join(root, 'source', 'index.html'), 'before');
   await writeFile(join(root, 'source', 'vendor', 'node_modules', 'pinned', 'index.js'), 'v1');
   const session = new LocalSession({ id: 'test', root });
   const archivePath = join(root, 'archive.tar.gz');
   assert.equal((await session.exec(`tar -czf ${shellQuote(archivePath)} source`)).exitCode, 0);
   const archive = await readFile(archivePath);
   const repository = snapshotRepository({ fetch: (async () => new Response(archive)) as typeof fetch, installDependencies: false });
   const envelope = sampleEnvelope({ berry: { apiUrl: 'https://berry.test', token: 'scoped-task-token' }, repo: {
      fullName: 'berry/app', branch: 'agent/task', baseBranch: 'main', snapshotCommit: 'a'.repeat(40),
      credential: { username: '', password: '' }, verifyCommands: [], issueReference: 'B-1', issueTitle: 'Test',
   } });
   const directory = await repository.prepare({ envelope, session, warm: false, emit: () => {} });
   assert.ok(directory);
   await writeFile(join(directory, 'index.html'), 'after');
   await writeFile(join(directory, 'package.json'), '{}');
   await writeFile(join(directory, 'vendor', 'node_modules', 'pinned', 'index.js'), 'v2');
   // Committed by the agent, which an exclude does not undo.
   await mkdir(join(directory, 'node_modules', 'serve'), { recursive: true });
   await writeFile(join(directory, 'node_modules', 'serve', 'index.js'), 'serve');
   assert.equal((await session.exec('git add -A && git -c user.name=Agent -c user.email=agent@test.invalid commit -qm work', { cwd: directory })).exitCode, 0);
   // Left untracked, as an install leaves it.
   await mkdir(join(directory, 'tools', 'node_modules', 'ajv'), { recursive: true });
   await writeFile(join(directory, 'tools', 'node_modules', 'ajv', 'index.js'), 'ajv');
   await mkdir(join(directory, 'src', '__pycache__'), { recursive: true });
   await writeFile(join(directory, 'src', '__pycache__', 'app.pyc'), 'pyc');
   const delivery = await repository.deliver({ envelope, session, directory, summary: 'done', emit: () => {} });
   assert.ok(delivery?.candidate);
   assert.deepEqual(delivery.candidate.map((file) => file.path).sort(), ['index.html', 'package.json', 'vendor/node_modules/pinned/index.js']);
});

test('a path is installed output only when a folder above it is one', () => {
   assert.equal(isInstalledPath('node_modules/ajv/index.js'), true);
   assert.equal(isInstalledPath('packages/web/.next/server/page.js'), true);
   assert.equal(isInstalledPath('src/__pycache__/app.pyc'), true);
   assert.equal(isInstalledPath('node_modules'), false, 'a file named like the folder');
   assert.equal(isInstalledPath('docs/node_modules.md'), false);
   assert.equal(isInstalledPath('src/venv/config.py'), false, 'only the dotted .venv is an environment');
});

test('the next run on a session takes over its installed dependencies and the old checkout is removed', async (t) => {
   const root = await mkdtemp(join(tmpdir(), 'berry-snapshot-test-'));
   t.after(() => rm(root, { recursive: true, force: true }));
   const workspace = join(root, 'workspace');
   const session = new LocalSession({ id: 'test', root: workspace });
   const archiveOf = async (lock: string) => {
      await rm(join(root, 'source'), { recursive: true, force: true });
      await mkdir(join(root, 'source'), { recursive: true });
      await writeFile(join(root, 'source', 'package.json'), '{"scripts":{"test":"node --test"}}');
      await writeFile(join(root, 'source', 'package-lock.json'), lock);
      await writeFile(join(root, 'source', '.nvmrc'), '20\n');
      const path = join(root, 'archive.tar.gz');
      assert.equal((await session.exec(`tar -czf ${shellQuote(path)} -C ${shellQuote(root)} source`)).exitCode, 0);
      return readFile(path);
   };
   let archive = await archiveOf('{"lockfileVersion":3}');
   const repository = snapshotRepository({ fetch: (async () => new Response(archive)) as typeof fetch, installDependencies: false });
   const envelope = sampleEnvelope({ berry: { apiUrl: 'https://berry.test', token: 'scoped-task-token' }, repo: {
      fullName: 'berry/app', branch: 'agent/task', baseBranch: 'main', snapshotCommit: 'a'.repeat(40),
      credential: { username: '', password: '' }, verifyCommands: [], issueReference: 'B-1', issueTitle: 'Test',
   } });

   const first = await repository.prepare({ envelope, session, warm: false, emit: () => {} });
   assert.ok(first);
   assert.match(await repository.describe!({ session, directory: first }), /Dependencies: not installed\. Run npm ci/);
   assert.match(await repository.describe!({ session, directory: first }), /only install/);
   assert.match(await repository.describe!({ session, directory: first }), /--package-lock-only/);
   assert.match(await repository.describe!({ session, directory: first }), /\.nvmrc asks for 20\. Run nvm install once/);
   await mkdir(join(first, 'node_modules', 'left-pad'), { recursive: true });
   await writeFile(join(first, 'node_modules', 'left-pad', 'index.js'), 'pad');

   const second = await repository.prepare({ envelope, session, warm: false, emit: () => {} });
   assert.ok(second);
   assert.equal(await readFile(join(second, 'node_modules', 'left-pad', 'index.js'), 'utf8'), 'pad');
   assert.deepEqual((await readdir(workspace)).filter((name) => name.startsWith('repo-')), [basename(second)]);
   assert.match(await repository.describe!({ session, directory: second }), /in place from this task's previous run/);
   const delivery = await repository.deliver({ envelope, session, directory: second, summary: 'done', emit: () => {} });
   assert.deepEqual(delivery?.candidate, [], 'carried dependencies are not the work');

   archive = await archiveOf('{"lockfileVersion":3,"packages":{}}');
   const third = await repository.prepare({ envelope, session, warm: false, emit: () => {} });
   assert.ok(third);
   await assert.rejects(readdir(join(third, 'node_modules')), 'a changed lockfile installs afresh');
   assert.deepEqual((await readdir(workspace)).filter((name) => name.startsWith('repo-')), [basename(third)]);
   assert.match(await repository.describe!({ session, directory: third }), /Dependencies: not installed/);
});

test('a backup or patch leftover is known by its suffix', () => {
   assert.equal(isLeftoverFile('src/app/(app)/(workspace)/channel/[id].tsx.bak'), true);
   assert.equal(isLeftoverFile('src/index.ts.orig'), true);
   assert.equal(isLeftoverFile('README.md~'), true);
   assert.equal(isLeftoverFile('.App.tsx.swp'), true);
   assert.equal(isLeftoverFile('src/backup.ts'), false);
   assert.equal(isLeftoverFile('docs/origin.md'), false);
});

test('an agent\'s scratch script at the top of the checkout is a leftover; a real file named scratch is not', () => {
   for (const path of ['scratch-patch1.py', 'scratch-fix5.py', 'scratch_fix.sh', 'scratch.py', 'scratch2.js', 'Scratch-edit.mjs', 'scratch.diff', 'scratch-notes.txt']) {
      assert.equal(isLeftoverFile(path), true, path);
   }
   for (const path of ['src/scratch-buffer.ts', 'tools/scratch.py', 'scratchpad.py', 'scratch-pad.tsx', 'scratch.md', 'patch1.py']) {
      assert.equal(isLeftoverFile(path), false, path);
   }
});

test('a crash dump is known by its ELF header, not by being named core', () => {
   const header = (type: number, bigEndian = false) => {
      const bytes = new Uint8Array(18);
      bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, bigEndian ? 2 : 1], 0);
      if (bigEndian) bytes.set([0, type], 16);
      else bytes.set([type, 0], 16);
      return bytes;
   };
   assert.equal(isCoreDump(header(4)), true, 'ET_CORE');
   assert.equal(isCoreDump(header(4, true)), true, 'ET_CORE, big-endian');
   assert.equal(isCoreDump(header(2)), false, 'an executable');
   assert.equal(isCoreDump(new TextEncoder().encode('export const core = 1;\n')), false, 'source');
});

test('a Node pin is found in any file that can hold one, before the repository is called unpinned', () => {
   assert.deepEqual(toolchainPins({ packageJson: '{}', nvmrc: 'v20.11.1\n' }).node, { source: '.nvmrc', version: 'v20.11.1', exact: true });
   assert.deepEqual(toolchainPins({ packageJson: '{}', nodeVersion: '22\n' }).node, { source: '.node-version', version: '22', exact: true });
   assert.deepEqual(toolchainPins({ packageJson: '{}', toolVersions: 'python 3.12.1\nnodejs 20.10.0\n' }).node, { source: '.tool-versions', version: '20.10.0', exact: true });
   assert.deepEqual(toolchainPins({ packageJson: '{"volta":{"node":"18.19.0"}}' }).node, { source: "package.json's volta.node", version: '18.19.0', exact: true });
   assert.deepEqual(toolchainPins({ packageJson: '{"engines":{"node":">=20"}}' }).node, { source: "package.json's engines.node", version: '>=20', exact: false });
   // The most specific pin wins over a range.
   assert.equal(toolchainPins({ packageJson: '{"engines":{"node":">=18"}}', nvmrc: '20' }).node?.source, '.nvmrc');
   assert.equal(toolchainPins({ packageJson: '{}', nvmrc: '\n' }).node, undefined);
   assert.equal(toolchainPins({ packageJson: 'not json' }).node, undefined);
});

test("package.json's packageManager names the manager and its version", () => {
   assert.deepEqual(toolchainPins({ packageJson: '{"packageManager":"pnpm@9.1.0+sha512.abc"}' }).manager, { name: 'pnpm', version: '9.1.0' });
   assert.deepEqual(toolchainPins({ packageJson: '{"packageManager":"yarn"}' }).manager, { name: 'yarn', version: null });
   assert.equal(toolchainPins({ packageJson: '{"packageManager":"deno@2"}' }).manager, undefined);
   assert.equal(toolchainPins({ packageJson: '{}' }).manager, undefined);
});

test('a checkout with no lockfile follows packageManager, and an engines range is reported, not called unpinned', async (t) => {
   const root = await mkdtemp(join(tmpdir(), 'berry-snapshot-test-'));
   t.after(() => rm(root, { recursive: true, force: true }));
   const session = new LocalSession({ id: 'test', root: join(root, 'workspace') });
   await mkdir(join(root, 'source'), { recursive: true });
   await writeFile(join(root, 'source', 'package.json'), '{"packageManager":"pnpm@9.1.0","engines":{"node":">=20"}}');
   const path = join(root, 'archive.tar.gz');
   assert.equal((await session.exec(`tar -czf ${shellQuote(path)} -C ${shellQuote(root)} source`)).exitCode, 0);
   const archive = await readFile(path);
   const repository = snapshotRepository({ fetch: (async () => new Response(archive)) as typeof fetch, installDependencies: false });
   const envelope = sampleEnvelope({ repo: {
      fullName: 'berry/app', branch: 'agent/task', baseBranch: 'main', snapshotCommit: 'a'.repeat(40),
      credential: { username: '', password: '' }, verifyCommands: [], issueReference: 'B-1', issueTitle: 'Test',
   } });
   const directory = await repository.prepare({ envelope, session, warm: false, emit: () => {} });
   assert.ok(directory);
   const note = await repository.describe!({ session, directory });
   assert.match(note, /Packages: pnpm 9\.1\.0, from package\.json's packageManager/);
   assert.match(note, /engines\.node asks for >=20/);
   assert.doesNotMatch(note, /pins no version/);
   assert.match(note, /Run pnpm install when the task needs/);
});

test('deleting a vendored folder of thousands of files is delivered: deletions have their own limit', async (t) => {
   const root = await mkdtemp(join(tmpdir(), 'berry-snapshot-test-'));
   t.after(() => rm(root, { recursive: true, force: true }));
   // A committed core, like October's modules/, well past the 2,000 written-file limit.
   await mkdir(join(root, 'source', 'modules', 'backend'), { recursive: true });
   for (let i = 0; i < 2500; i += 1) await writeFile(join(root, 'source', 'modules', 'backend', `f${i}.php`), `<?php // ${i}\n`);
   await writeFile(join(root, 'source', 'composer.json'), '{"require":{}}\n');
   const session = new LocalSession({ id: 'test', root });
   const archivePath = join(root, 'archive.tar.gz');
   assert.equal((await session.exec(`tar -czf ${shellQuote(archivePath)} source`)).exitCode, 0);
   const archive = await readFile(archivePath);
   const repository = snapshotRepository({ fetch: (async () => new Response(archive)) as typeof fetch, installDependencies: false });
   const envelope = sampleEnvelope({ repo: {
      fullName: 'berry/app', branch: 'agent/task', baseBranch: 'main', snapshotCommit: 'a'.repeat(40),
      credential: { username: '', password: '' }, verifyCommands: [], issueReference: 'B-1', issueTitle: 'Test',
   } });
   const directory = await repository.prepare({ envelope, session, warm: false, emit: () => {} });
   assert.ok(directory);
   await rm(join(directory, 'modules'), { recursive: true });
   await writeFile(join(directory, 'composer.json'), '{"require":{"october/all":"^4.4"}}\n');
   const delivery = await repository.deliver({ envelope, session, directory, summary: 'done', emit: () => {} });
   assert.ok(delivery?.candidate);
   assert.equal(delivery.candidate.filter((file) => file.content === null).length, 2500);
   assert.deepEqual(delivery.candidate.filter((file) => file.content !== null).map((file) => file.path), ['composer.json']);
   // And the control plane accepts what the runtime handed back.
   assert.equal(taskDeliverySchema.safeParse(delivery).success, true);
});

test('a change past a limit is refused with the limit and the folders that hold it', () => {
   assert.equal(candidateOverLimit({ written: CANDIDATE_MAX_WRITTEN, deleted: CANDIDATE_MAX_DELETED, bytes: CANDIDATE_MAX_BYTES }), null);
   assert.equal(candidateOverLimit({ written: CANDIDATE_MAX_WRITTEN + 1, deleted: 0, bytes: 10 }), 'written');
   assert.equal(candidateOverLimit({ written: 0, deleted: CANDIDATE_MAX_DELETED + 1, bytes: 10 }), 'deleted');
   assert.equal(candidateOverLimit({ written: 1, deleted: 0, bytes: CANDIDATE_MAX_BYTES + 1 }), 'bytes');

   const changed = [
      ...Array.from({ length: 30 }, (_, i) => `modules/backend/f${i}.php`),
      ...Array.from({ length: 10 }, (_, i) => `plugins/rainlab/p${i}.php`),
      'composer.json',
   ];
   const message = candidateTooLarge('written', changed);
   assert.match(message, /it writes more than 2000 files/);
   assert.match(message, /41 files changed, most under modules\/backend\/ \(30\), plugins\/rainlab\/ \(10\), \(root\) \(1\)/);
   assert.match(candidateTooLarge('bytes', ['a.bin']), /more than 5 MiB/);
});

test('the event schema takes thousands of deletions and still bounds written files', () => {
   const base = { committed: false, commit: null, branch: 'b', filesChanged: 0, insertions: 0, deletions: 0, files: [] };
   const deletions = Array.from({ length: 3000 }, (_, i) => ({ path: `vendor/f${i}`, mode: '100644' as const, content: null }));
   assert.equal(taskDeliverySchema.safeParse({ ...base, candidate: deletions }).success, true);
   const writes = Array.from({ length: CANDIDATE_MAX_WRITTEN + 1 }, (_, i) => ({ path: `src/f${i}`, mode: '100644' as const, content: '' }));
   assert.equal(taskDeliverySchema.safeParse({ ...base, candidate: writes }).success, false);
});

test('the handoff note is still added to a candidate that deletes thousands of files', () => {
   const deletions = Array.from({ length: 2500 }, (_, i) => ({ path: `modules/f${i}`, mode: '100644' as const, content: null as string | null }));
   const files = withHandoffFile(deletions, '.handoffs/B-1 - task\n\nDone.\n');
   assert.equal(files.length, 2501);
   assert.ok(files.some((file) => file.path.startsWith('.handoffs/')));
});

test('an archive is written to disk as it arrives, and one past the limit is refused and removed', async (t) => {
   const root = await mkdtemp(join(tmpdir(), 'berry-snapshot-test-'));
   t.after(() => rm(root, { recursive: true, force: true }));
   const path = join(root, 'archive.tar.gz');
   assert.equal(await writeLimited(new Response('abcdef').body!, path, 10), 6);
   assert.equal(await readFile(path, 'utf8'), 'abcdef');
   await assert.rejects(writeLimited(new Response('x'.repeat(11)).body!, join(root, 'big.tar.gz'), 10), /snapshot limit/);
   await assert.rejects(readFile(join(root, 'big.tar.gz')));
});

test('with a dependency cache, another session of the same repository and lockfile starts with its dependencies', async (t) => {
   const root = await mkdtemp(join(tmpdir(), 'berry-snapshot-test-'));
   t.after(() => rm(root, { recursive: true, force: true }));
   const cacheDir = join(root, 'cache');
   const first = new LocalSession({ id: 'one', root: join(root, 'one') });
   const second = new LocalSession({ id: 'two', root: join(root, 'two') });
   await mkdir(join(root, 'source'), { recursive: true });
   await writeFile(join(root, 'source', 'package.json'), '{}');
   await writeFile(join(root, 'source', 'package-lock.json'), '{"lockfileVersion":3}');
   const path = join(root, 'archive.tar.gz');
   assert.equal((await first.exec(`tar -czf ${shellQuote(path)} -C ${shellQuote(root)} source`)).exitCode, 0);
   const archive = await readFile(path);
   const repository = snapshotRepository({ fetch: (async () => new Response(archive)) as typeof fetch, dependencyCacheDir: cacheDir, installDependencies: false });
   const envelope = sampleEnvelope({ berry: { apiUrl: 'https://berry.test', token: 'scoped-task-token' }, repo: {
      fullName: 'berry/app', branch: 'agent/task', baseBranch: 'main', snapshotCommit: 'a'.repeat(40),
      credential: { username: '', password: '' }, verifyCommands: [], issueReference: 'B-1', issueTitle: 'Test',
   } });

   const checkout = await repository.prepare({ envelope, session: first, warm: false, emit: () => {} });
   assert.ok(checkout);
   await mkdir(join(checkout, 'node_modules', 'left-pad'), { recursive: true });
   await writeFile(join(checkout, 'node_modules', 'left-pad', 'index.js'), 'pad');
   await repository.deliver({ envelope, session: first, directory: checkout, summary: 'done', emit: () => {} });
   // Stored in the background, after the delivery.
   for (let attempt = 0; attempt < 50 && (await readdir(cacheDir).catch(() => [] as string[])).filter((name) => !name.startsWith('.')).length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
   }

   const other = await repository.prepare({ envelope, session: second, warm: false, emit: () => {} });
   assert.ok(other);
   assert.equal(await readFile(join(other, 'node_modules', 'left-pad', 'index.js'), 'utf8'), 'pad');
   const delivery = await repository.deliver({ envelope, session: second, directory: other, summary: 'done', emit: () => {} });
   assert.deepEqual(delivery?.candidate, [], 'restored dependencies are not the work');
});

test('a workspace carries every package’s node_modules, and links into the old checkout are pointed at the new one', async (t) => {
   // 2026-12-19: only the root's node_modules moved, and links an agent had
   // made absolute pointed into the deleted checkout; every run spent its
   // first minute repairing them.
   const root = await mkdtemp(join(tmpdir(), 'berry-snapshot-test-'));
   t.after(() => rm(root, { recursive: true, force: true }));
   const workspace = join(root, 'workspace');
   const session = new LocalSession({ id: 'test', root: workspace });
   await mkdir(join(root, 'source', 'server-ts'), { recursive: true });
   await writeFile(join(root, 'source', 'package.json'), '{"workspaces":["server-ts"]}');
   await writeFile(join(root, 'source', 'package-lock.json'), '{"lockfileVersion":3}');
   await writeFile(join(root, 'source', 'server-ts', 'package.json'), '{"name":"server"}');
   const archive = join(root, 'archive.tar.gz');
   assert.equal((await session.exec(`tar -czf ${shellQuote(archive)} -C ${shellQuote(root)} source`)).exitCode, 0);
   const bytes = await readFile(archive);
   const repository = snapshotRepository({ fetch: (async () => new Response(bytes)) as typeof fetch, installDependencies: false });
   const envelope = sampleEnvelope({ berry: { apiUrl: 'https://berry.test', token: 'scoped-task-token' }, repo: {
      fullName: 'berry/app', branch: 'agent/task', baseBranch: 'main', snapshotCommit: 'a'.repeat(40),
      credential: { username: '', password: '' }, verifyCommands: [], issueReference: 'B-1', issueTitle: 'Test',
   } });

   const first = await repository.prepare({ envelope, session, warm: false, emit: () => {} });
   assert.ok(first);
   await mkdir(join(first, 'node_modules', '.store', 'zod'), { recursive: true });
   await writeFile(join(first, 'node_modules', '.store', 'zod', 'index.js'), 'zod');
   // One link relative, as a package manager makes it; one absolute into this checkout.
   assert.equal((await session.exec(`ln -s .store/zod ${shellQuote(join(first, 'node_modules', 'zod'))}`)).exitCode, 0);
   await mkdir(join(first, 'server-ts', 'node_modules'), { recursive: true });
   assert.equal((await session.exec(`ln -s ${shellQuote(join(first, 'node_modules', '.store', 'zod'))} ${shellQuote(join(first, 'server-ts', 'node_modules', 'zod'))}`)).exitCode, 0);

   const second = await repository.prepare({ envelope, session, warm: false, emit: () => {} });
   assert.ok(second);
   assert.equal(await readFile(join(second, 'node_modules', 'zod', 'index.js'), 'utf8'), 'zod', 'the relative link still resolves');
   assert.equal(await readFile(join(second, 'server-ts', 'node_modules', 'zod', 'index.js'), 'utf8'), 'zod', 'the package’s node_modules came too, its link pointed here');
   assert.match(await repository.describe!({ session, directory: second }), /in place from this task's previous run/);

   // A link that points nowhere drops the carried dependencies: a clean install beats a broken one.
   assert.equal((await session.exec(`ln -s /nonexistent/berry-test ${shellQuote(join(second, 'server-ts', 'node_modules', 'gone'))}`)).exitCode, 0);
   const third = await repository.prepare({ envelope, session, warm: false, emit: () => {} });
   assert.ok(third);
   await assert.rejects(readdir(join(third, 'node_modules')), 'broken dependencies are not carried');
   await assert.rejects(readdir(join(third, 'server-ts', 'node_modules')));
   assert.match(await repository.describe!({ session, directory: third }), /Dependencies: not installed/);
});

/** An archive of `files` and the envelope that fetches it, for install tests. */
async function installFixture(t: TestContext, files: Record<string, string>) {
   const root = await mkdtemp(join(tmpdir(), 'berry-install-test-'));
   t.after(() => rm(root, { recursive: true, force: true }));
   await mkdir(join(root, 'source'), { recursive: true });
   for (const [name, content] of Object.entries(files)) {
      await mkdir(join(root, 'source', name, '..'), { recursive: true });
      await writeFile(join(root, 'source', name), content);
   }
   const session = new LocalSession({ id: 'test', root: join(root, 'workspace') });
   const archivePath = join(root, 'archive.tar.gz');
   assert.equal((await session.exec(`tar -czf ${shellQuote(archivePath)} -C ${shellQuote(root)} source`)).exitCode, 0);
   const archive = await readFile(archivePath);
   const repository = snapshotRepository({ fetch: (async () => new Response(archive)) as typeof fetch });
   const envelope = (installCommand: string | null) => sampleEnvelope({ berry: { apiUrl: 'https://berry.test', token: 'scoped-task-token' }, repo: {
      fullName: 'berry/app', branch: 'agent/task', baseBranch: 'main', snapshotCommit: 'a'.repeat(40),
      credential: { username: '', password: '' }, verifyCommands: [], installCommand, issueReference: 'B-1', issueTitle: 'Test',
   } });
   const events: Array<Parameters<Emit>[0]> = [];
   const emit: Emit = (event) => { events.push(event); };
   return { root, session, repository, envelope, events, emit };
}

test('the project install command runs in prepare, before the agent starts, and the agent is told', async (t) => {
   const { session, repository, envelope, events, emit } = await installFixture(t, { 'uv.lock': '# lock', 'pyproject.toml': '[project]\nname="x"' });
   const directory = await repository.prepare({ envelope: envelope('mkdir -p .deps && echo ok > .deps/installed'), session, warm: false, emit });
   assert.ok(directory);
   assert.equal(await readFile(join(directory, '.deps', 'installed'), 'utf8'), 'ok\n');
   const note = await repository.describe!({ session, directory });
   assert.match(note, /installed for you before you started: mkdir -p \.deps/);
   assert.match(note, /only install/);
   assert.ok(events.some((event) => event.type === 'task.message' && event.message.kind === 'output' && event.message.channel === 'setup' && /Dependencies installed/.test(event.message.text)));
});

test('a lockfile-detected frozen install runs without any project override', async (t) => {
   const { session, repository, envelope, emit } = await installFixture(t, { 'Cargo.lock': '# lock' });
   // Point the detected command at something harmless via PATH: cargo is not
   // guaranteed in the test environment, so override the detector's command
   // through the project setting is covered above; here we only assert that a
   // lockfile alone makes prepare run *some* command (a failing cargo fetch
   // is reported, not thrown).
   const directory = await repository.prepare({ envelope: envelope(null), session, warm: false, emit });
   assert.ok(directory);
   const note = await repository.describe!({ session, directory });
   assert.match(note, /cargo fetch/);
});

test('a failed install is reported to the run log and the agent, and does not fail the run', async (t) => {
   const { session, repository, envelope, events, emit } = await installFixture(t, { 'requirements.txt': 'pytest\n' });
   const directory = await repository.prepare({ envelope: envelope('echo boom-output >&2; exit 3'), session, warm: false, emit });
   assert.ok(directory, 'prepare resolves despite the failed install');
   const note = await repository.describe!({ session, directory });
   assert.match(note, /failed with exit code 3/);
   assert.match(note, /boom-output/);
   assert.ok(events.some((event) => event.type === 'task.message' && event.message.kind === 'output' && /Dependency install failed \(exit 3\)/.test(event.message.text)));
});

test('an empty install command installs nothing', async (t) => {
   const { session, repository, envelope, emit } = await installFixture(t, { 'uv.lock': '# lock' });
   const directory = await repository.prepare({ envelope: envelope(''), session, warm: false, emit });
   assert.ok(directory);
   assert.equal(await readFile(join(directory, 'uv.lock'), 'utf8'), '# lock');
   const note = await repository.describe!({ session, directory });
   assert.match(note, /nothing was installed/);
});

test('carried dependencies skip the install on the next run of the same session', async (t) => {
   const { session, repository, envelope, emit } = await installFixture(t, { 'package.json': '{"scripts":{"test":"node --test"}}', 'package-lock.json': '{"lockfileVersion":3}' });
   const env = envelope('mkdir -p node_modules && echo pad > node_modules/pad.js && echo ran > .install-ran');
   const first = await repository.prepare({ envelope: env, session, warm: false, emit });
   assert.ok(first);
   assert.equal(await readFile(join(first, '.install-ran'), 'utf8'), 'ran\n');
   const second = await repository.prepare({ envelope: env, session, warm: false, emit });
   assert.ok(second);
   assert.equal(await readFile(join(second, 'node_modules', 'pad.js'), 'utf8'), 'pad\n');
   assert.equal((await readdir(second)).includes('.install-ran'), false, 'the install did not run again');
   assert.match(await repository.describe!({ session, directory: second }), /in place from this task's previous run/);
});
