import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { StateStore, type ToolContext } from '@strands-agents/sdk';
import type { ExecutionSession } from '../../execution/driver.ts';
import { LocalSession } from './container/local-session.ts';
import { WORKDIR_KEY } from './command-tool.ts';
import { PAGE_BYTES, page, repositoryTools } from './repository-tools.ts';

/**
 * The read-only way into a checkout. The session is a fake that answers by
 * command, so what is pinned is the contract: paths stay inside the checkout,
 * a run without a checkout says so, and a listing is bounded.
 */

function fakeSession(answer: (command: string, cwd?: string) => { stdout: string; exitCode: number }) {
   const commands: Array<{ command: string; cwd?: string }> = [];
   const session = {
      id: 'run-1',
      exec: async (command: string, options?: { cwd?: string }) => {
         commands.push({ command, ...(options?.cwd ? { cwd: options.cwd } : {}) });
         const result = answer(command, options?.cwd);
         return { stdout: result.stdout, stderr: '', exitCode: result.exitCode };
      },
      stream: () => ({ async *[Symbol.asyncIterator]() {} }),
      writeFile: async () => undefined,
      readFile: async () => '',
      stop: async () => undefined,
      destroy: async () => undefined,
   } satisfies ExecutionSession;
   return { session, commands };
}

async function call(name: 'browse_repository' | 'read_repository_file', session: ExecutionSession, args: object, workdir?: string) {
   const tool = repositoryTools(async () => session).find((candidate) => candidate.name === name)!;
   const appState = new StateStore();
   if (workdir) appState.set(WORKDIR_KEY, workdir);
   const context = { agent: { appState } } as unknown as ToolContext;
   const invoke = (tool as unknown as { invoke: (a: object, c?: unknown) => Promise<unknown> }).invoke;
   return (await invoke.call(tool, args, context)) as Record<string, unknown>;
}

test('a run without a checkout is told so, not shown an empty directory', async () => {
   const { session, commands } = fakeSession(() => ({ stdout: '', exitCode: 0 }));
   const result = await call('browse_repository', session, {});
   assert.match(String(result.error), /no repository checkout/);
   assert.equal(commands.length, 0);
});

test('a listing runs inside the checkout and is typed and bounded', async () => {
   const { session, commands } = fakeSession(() => ({
      stdout: 'd src\nf src/app.ts\nf README.md\n',
      exitCode: 0,
   }));
   const result = await call('browse_repository', session, { path: '.', depth: 2 }, '/work/repo');
   assert.equal(commands[0]?.cwd, '/work/repo');
   assert.match(commands[0]?.command ?? '', /-maxdepth 2/);
   assert.match(commands[0]?.command ?? '', /node_modules/);
   assert.deepEqual(result.entries, [
      { path: 'src', type: 'directory' },
      { path: 'src/app.ts', type: 'file' },
      { path: 'README.md', type: 'file' },
   ]);
   assert.equal(result.truncated, false);
});

test("a listing works with this machine's own find, GNU or BSD", async () => {
   // A real shell, not a fake: `-printf` is GNU-only, and on macOS it listed
   // nothing at all while every fake-session test above still passed.
   const root = await mkdtemp(join(tmpdir(), 'berry-browse-'));
   try {
      for (const dir of ['src/deep/deeper', 'node_modules/left-pad', '.git']) await mkdir(join(root, dir), { recursive: true });
      for (const file of ['README.md', 'src/app.ts', 'src/with space.ts', 'src/deep/deeper/far.ts', 'node_modules/left-pad/index.js', '.git/HEAD']) {
         await writeFile(join(root, file), 'x');
      }
      const session = new LocalSession({ id: 'run-1', root });

      const listed = await call('browse_repository', session, {}, root);
      assert.deepEqual(listed.entries, [
         { path: './README.md', type: 'file' },
         { path: './src', type: 'directory' },
         { path: './src/app.ts', type: 'file' },
         { path: './src/deep', type: 'directory' },
         { path: './src/with space.ts', type: 'file' },
      ]);
      assert.equal(listed.truncated, false);

      const deeper = await call('browse_repository', session, { path: 'src', depth: 3 }, root);
      assert.deepEqual(deeper.entries, [
         { path: 'src/app.ts', type: 'file' },
         { path: 'src/deep', type: 'directory' },
         { path: 'src/deep/deeper', type: 'directory' },
         { path: 'src/deep/deeper/far.ts', type: 'file' },
         { path: 'src/with space.ts', type: 'file' },
      ]);

      const missing = await call('browse_repository', session, { path: 'nope' }, root);
      assert.match(String(missing.error), /nope is not a directory/);
   } finally {
      await rm(root, { recursive: true, force: true });
   }
});

test('a path that leaves the checkout is refused before any command runs', async () => {
   const { session, commands } = fakeSession(() => ({ stdout: '', exitCode: 0 }));
   for (const path of ['../secrets', '/etc/passwd', 'src/../../x']) {
      const listed = await call('browse_repository', session, { path }, '/work/repo');
      assert.match(String(listed.error), /outside the repository/, path);
      const read = await call('read_repository_file', session, { path }, '/work/repo');
      assert.equal(read.found, false, path);
   }
   assert.equal(commands.length, 0);
});

test('a file is read by its path from the root, with its size', async () => {
   const { session, commands } = fakeSession((command) => {
      if (command.startsWith('test -f')) return { stdout: '5\n', exitCode: 0 };
      if (command.includes('base64')) return { stdout: Buffer.from('hello').toString('base64'), exitCode: 0 };
      return { stdout: '', exitCode: 1 };
   });
   const result = await call('read_repository_file', session, { path: './README.md' }, '/work/repo');
   assert.equal(result.found, true);
   assert.equal(result.content, 'hello');
   assert.equal(result.sizeBytes, 5);
   assert.ok(commands.every((entry) => entry.cwd === '/work/repo'));
});

test('a missing file is found: false, and a huge one is named rather than dumped', async () => {
   const missing = fakeSession(() => ({ stdout: '', exitCode: 1 }));
   assert.equal((await call('read_repository_file', missing.session, { path: 'nope.ts' }, '/w')).found, false);
   const huge = fakeSession(() => ({ stdout: `${10 * 1024 * 1024}\n`, exitCode: 0 }));
   const result = await call('read_repository_file', huge.session, { path: 'big.bin' }, '/w');
   assert.match(String(result.error), /only files up to/);
});

test('a long file is read a page of whole lines at a time, with where to go on from', async () => {
   const text = Array.from({ length: 3000 }, (_, n) => `line ${n + 1} ${'x'.repeat(20)}`).join('\n') + '\n';
   const answer = (command: string) => {
      if (command.startsWith('test -f')) return { stdout: `${Buffer.byteLength(text)}\n`, exitCode: 0 };
      if (command.includes('base64')) return { stdout: Buffer.from(text).toString('base64'), exitCode: 0 };
      return { stdout: '', exitCode: 1 };
   };
   const first = await call('read_repository_file', fakeSession(answer).session, { path: 'big.ts' }, '/w');
   assert.equal(first.found, true);
   assert.ok(Buffer.byteLength(String(first.content)) <= PAGE_BYTES);
   assert.match(String(first.content), /^line 1 /);
   assert.equal(first.lines, 3000);
   const next = first.nextFromLine as number;
   assert.equal(next, (first.toLine as number) + 1);
   assert.match(String(first.note), new RegExp(`fromLine ${next}`));
   const second = await call('read_repository_file', fakeSession(answer).session, { path: 'big.ts', fromLine: next }, '/w');
   assert.match(String(second.content), new RegExp(`^line ${next} `));
   // A file that fits comes back whole, byte for byte, with no paging.
   assert.deepEqual(page('a\nb\n', 1), { content: 'a\nb\n', lines: 2, fromLine: 1, toLine: 2 });
   assert.equal(page('a\nb\n', 1).nextFromLine, undefined);
   // One enormous line is cut rather than returned whole.
   const minified = page('y'.repeat(100_000), 1);
   assert.ok(Buffer.byteLength(minified.content) <= PAGE_BYTES);
});

test('a line range returns just those lines, with no next part to offer', () => {
   const text = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
   const range = page(text, 10, 12);
   assert.equal(range.content, 'line 10\nline 11\nline 12');
   assert.deepEqual([range.fromLine, range.toLine, range.lines, range.nextFromLine], [10, 12, 50, undefined]);
   // An end past the file stops at the file's end; an end before the start reads the start line.
   assert.equal(page(text, 49, 999).toLine, 50);
   assert.equal(page(text, 20, 5).content, 'line 20');
});
