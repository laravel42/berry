import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { baseCommitEnv, isReadOnlyCheck, summarise, verify } from './verification.ts';
import { LocalSession } from './runtime/container/local-session.ts';
import type { ExecOptions, ExecResult, ExecutionSession } from '../execution/driver.ts';

/**
 * The evidence a pull request arrives with.
 *
 * What these pin is mostly about honesty: a check that could not run must not
 * read as one that passed, and a set cut short must not read as one that
 * finished.
 */

interface Call {
   command: string;
   cwd: string | undefined;
   timeoutMs: number | undefined;
}

function fakeSession(
   handler: (command: string) => Partial<ExecResult> | Error
): { session: ExecutionSession; calls: Call[] } {
   const calls: Call[] = [];
   const session: ExecutionSession = {
      id: 's',
      exec: async (command: string, options?: ExecOptions) => {
         calls.push({ command, cwd: options?.cwd, timeoutMs: options?.timeoutMs });
         const result = handler(command);
         if (result instanceof Error) throw result;
         return { stdout: '', stderr: '', exitCode: 0, ...result } as ExecResult;
      },
      stream: () => ({ async *[Symbol.asyncIterator]() {} }),
      writeFile: async () => undefined,
      readFile: async () => '',
      stop: async () => undefined,
      destroy: async () => undefined,
   };
   return { session, calls };
}

/** Advances a fixed amount on every read, so durations are deterministic. */
function tickingClock(stepMs: number): () => Date {
   let now = 0;
   return () => new Date((now += stepMs));
}

test('every command runs in the checkout, in the order given', async () => {
   const { session, calls } = fakeSession(() => ({ exitCode: 0 }));
   const report = await verify({
      session,
      directory: 'frontend',
      commands: ['pnpm lint', 'pnpm test'],
      reuse: false,
   });

   assert.equal(report.passed, true);
   assert.equal(report.complete, true);
   assert.deepEqual(
      calls.map((call) => [call.command, call.cwd]),
      [
         ['pnpm lint', 'frontend'],
         ['pnpm test', 'frontend'],
      ]
   );
});

test('a failing check is recorded and does not stop the ones after it', async () => {
   // The reviewer needs the whole picture, not the first thing that broke.
   const { session } = fakeSession((command) =>
      command.includes('lint') ? { exitCode: 1, stderr: '3 problems\n' } : { exitCode: 0 }
   );
   const report = await verify({
      session,
      directory: 'f',
      commands: ['pnpm lint', 'pnpm test'],
   });

   assert.equal(report.passed, false);
   assert.equal(report.results.length, 2);
   assert.equal(report.results[0]?.passed, false);
   assert.equal(report.results[0]?.exitCode, 1);
   assert.match(report.results[0]?.output ?? '', /3 problems/);
   assert.equal(report.results[1]?.passed, true);
});

test('a check that could not run is not a check that passed', async () => {
   // The substrate breaking is a different fact from the command failing, and
   // recording it as exit 0 would be evidence of something that never ran.
   const { session } = fakeSession(() => new Error('container evicted'));
   const report = await verify({ session, directory: 'f', commands: ['pnpm test'] });

   assert.equal(report.passed, false);
   assert.equal(report.results[0]?.exitCode, null);
   assert.equal(report.results[0]?.passed, false);
   assert.equal(report.results[0]?.error, 'container evicted');
});

test('a set cut short by the budget says so and does not report as passed', async () => {
   // Two commands that each consume the whole budget: the second never runs.
   const { session, calls } = fakeSession(() => ({ exitCode: 0 }));
   const report = await verify({
      session,
      directory: 'f',
      commands: ['first', 'second', 'third'],
      totalBudgetMs: 150,
      clock: tickingClock(100),
      reuse: false,
   });

   assert.equal(report.complete, false);
   assert.equal(report.passed, false, 'an incomplete set must not read as passing');
   assert.ok(calls.length < 3, `expected the set to stop early, ran ${calls.length}`);
});

test('no command may outlast what is left of the budget', async () => {
   const { session, calls } = fakeSession(() => ({ exitCode: 0 }));
   await verify({
      session,
      directory: 'f',
      commands: ['a', 'b'],
      commandTimeoutMs: 60_000,
      totalBudgetMs: 10_000,
      clock: tickingClock(1_000),
      reuse: false,
   });
   for (const call of calls) {
      assert.ok((call.timeoutMs ?? Infinity) <= 10_000, `unbounded: ${call.timeoutMs}`);
   }
});

test('no commands means no evidence, which is not a pass', async () => {
   // Every project starts here. A weaker pull request, not a broken one — but
   // "passed" would be a claim about checks that do not exist.
   const { session, calls } = fakeSession(() => ({ exitCode: 0 }));
   const report = await verify({ session, directory: 'f', commands: [] });
   assert.equal(report.results.length, 0);
   assert.equal(report.passed, false);
   assert.equal(calls.length, 0);
});

test('blank entries are skipped rather than run as empty commands', async () => {
   const { session, calls } = fakeSession(() => ({ exitCode: 0 }));
   const report = await verify({ session, directory: 'f', commands: ['  ', 'pnpm test', ''], reuse: false });
   assert.equal(calls.length, 1);
   assert.equal(report.results.length, 1);
});

test('output is the tail, bounded, and says when it was cut', async () => {
   const { session } = fakeSession(() => ({
      stdout: 'x'.repeat(20_000),
      stderr: 'FAILED: the last line\n',
      exitCode: 1,
   }));
   const report = await verify({ session, directory: 'f', commands: ['pnpm test'] });
   const output = report.results[0]!.output;

   assert.ok(output.length < 5_000, 'the whole log was kept');
   assert.match(output, /FAILED: the last line/);
   assert.match(output, /earlier output omitted/);
});

test('the summary reads as a reviewer would want it', () => {
   const summary = summarise({
      passed: false,
      complete: false,
      durationMs: 5_000,
      results: [
         { command: 'pnpm lint', exitCode: 0, passed: true, durationMs: 900, output: '', error: null },
         { command: 'pnpm test', exitCode: 1, passed: false, durationMs: 2_400, output: '', error: null },
         { command: 'e2e', exitCode: null, passed: false, durationMs: 0, output: '', error: 'evicted' },
      ],
   });

   assert.match(summary, /`pnpm lint` — passed in 900ms/);
   assert.match(summary, /`pnpm test` — failed \(exit 1\) in 2\.4s/);
   assert.match(summary, /`e2e` — could not run: evicted/);
   // An incomplete set says so, rather than letting a reader assume the rest
   // passed silently.
   assert.match(summary, /remaining checks did not run/);
});

test('an empty report has nothing to say', () => {
   assert.equal(summarise({ passed: false, complete: true, durationMs: 0, results: [] }), '');
});

test('read-only checks next to each other run side by side; a test suite runs alone, in order', async () => {
   const running = new Set<string>();
   const overlaps: string[] = [];
   const session = fakeSession(() => ({})).session;
   session.exec = async (command: string) => {
      for (const other of running) overlaps.push(`${other}|${command}`);
      running.add(command);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running.delete(command);
      return { stdout: '', stderr: '', exitCode: 0 };
   };
   const report = await verify({ session, directory: '/w', commands: ['npm run lint', 'npm run typecheck', 'npm test', 'npx tsc --noEmit'] });
   assert.deepEqual(report.results.map((result) => result.command), ['npm run lint', 'npm run typecheck', 'npm test', 'npx tsc --noEmit']);
   assert.deepEqual(overlaps, ['npm run lint|npm run typecheck']);
   assert.equal(report.passed, true);
});

test('only narrow, non-fixing checks count as read-only', () => {
   assert.equal(isReadOnlyCheck('pnpm run typecheck'), true);
   assert.equal(isReadOnlyCheck('npx tsc --noEmit -p .'), true);
   assert.equal(isReadOnlyCheck('eslint src'), true);
   assert.equal(isReadOnlyCheck('eslint --fix src'), false);
   assert.equal(isReadOnlyCheck('npm test'), false);
   assert.equal(isReadOnlyCheck('tsc -b'), false);
   assert.equal(isReadOnlyCheck('npm run lint && npm run build'), false);
   assert.equal(isReadOnlyCheck(`PATH="$PWD/node_modules/.bin:$PATH" sh -c 'tsc --noEmit'`), false);
});

test('a long verification beats progress until it ends', async () => {
   let beats = 0;
   const session = fakeSession(() => ({})).session;
   session.exec = async () => {
      await new Promise((resolve) => setTimeout(resolve, 70));
      return { stdout: '', stderr: '', exitCode: 0 };
   };
   await verify({ session, directory: '/w', commands: ['npm test'], onProgress: () => { beats += 1; }, progressIntervalMs: 15 });
   assert.ok(beats >= 2, `beat ${beats} times`);
   const after = beats;
   await new Promise((resolve) => setTimeout(resolve, 40));
   assert.equal(beats, after);
});

test('every check gets the base commit, so a test runner can run only what the change reaches', async () => {
   const seen: Array<Record<string, string> | undefined> = [];
   const session: ExecutionSession = {
      ...fakeSession(() => ({})).session,
      exec: async (_command: string, options?: ExecOptions) => {
         seen.push(options?.env);
         return { stdout: '', stderr: '', exitCode: 0 } as ExecResult;
      },
   };
   const base = 'a'.repeat(40);
   await verify({ session, directory: '/work', commands: ['pnpm test', 'pnpm lint'], env: baseCommitEnv(base), reuse: false });
   assert.deepEqual(seen, [{ BERRY_BASE_COMMIT: base }, { BERRY_BASE_COMMIT: base }]);
});

test('a missing or malformed base commit sets nothing', () => {
   assert.deepEqual(baseCommitEnv(undefined), {});
   assert.deepEqual(baseCommitEnv(null), {});
   assert.deepEqual(baseCommitEnv('main; rm -rf /'), {});
   assert.deepEqual(baseCommitEnv('4f2a9c1'), { BERRY_BASE_COMMIT: '4f2a9c1' });
});

/** A real temporary git repository, so the tree fingerprint is real. */
function gitWorkspace(git = true): { dir: string; session: LocalSession; cleanup: () => void } {
   const dir = mkdtempSync(join(tmpdir(), 'berry-verify-'));
   if (git) execFileSync('git', ['init', '-q'], { cwd: dir });
   writeFileSync(join(dir, 'file.txt'), 'one\n');
   const session = new LocalSession({ id: 'verify', root: dir });
   return { dir, session, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a pass on the same tree is not run again', async () => {
   const { session, cleanup } = gitWorkspace();
   try {
      await session.open();
      const first = await verify({ session, directory: '.', commands: ['true'] });
      assert.equal(first.passed, true);
      assert.equal(first.results[0]?.reused, undefined);
      const second = await verify({ session, directory: '.', commands: ['true'] });
      assert.equal(second.results[0]?.reused, true);
      assert.match(summarise(second), /not run again on the same tree/);
   } finally {
      cleanup();
   }
});

test('a change under an installed folder is still the same tree', async () => {
   const { dir, session, cleanup } = gitWorkspace();
   try {
      await session.open();
      await verify({ session, directory: '.', commands: ['true'] });
      mkdirSync(join(dir, 'node_modules', 'some-pkg'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', 'some-pkg', 'index.js'), 'x');
      const second = await verify({ session, directory: '.', commands: ['true'] });
      assert.equal(second.results[0]?.reused, true);
   } finally {
      cleanup();
   }
});

test('an edited file runs the check again', async () => {
   const { dir, session, cleanup } = gitWorkspace();
   try {
      await session.open();
      await verify({ session, directory: '.', commands: ['true'] });
      writeFileSync(join(dir, 'file.txt'), 'two\n');
      const second = await verify({ session, directory: '.', commands: ['true'] });
      assert.equal(second.results[0]?.reused, undefined);
      assert.equal(second.passed, true);
   } finally {
      cleanup();
   }
});

test('a failure is never reused', async () => {
   const { session, cleanup } = gitWorkspace();
   try {
      await session.open();
      const first = await verify({ session, directory: '.', commands: ['false'] });
      assert.equal(first.passed, false);
      const second = await verify({ session, directory: '.', commands: ['false'] });
      assert.equal(second.results[0]?.reused, undefined);
      assert.equal(second.passed, false);
   } finally {
      cleanup();
   }
});

test('reuse: false runs every command again', async () => {
   const { session, cleanup } = gitWorkspace();
   try {
      await session.open();
      await verify({ session, directory: '.', commands: ['true'] });
      const second = await verify({ session, directory: '.', commands: ['true'], reuse: false });
      assert.equal(second.results[0]?.reused, undefined);
   } finally {
      cleanup();
   }
});

test('the real index is untouched by the fingerprint', async () => {
   const { dir, session, cleanup } = gitWorkspace();
   try {
      await session.open();
      const before = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' });
      await verify({ session, directory: '.', commands: ['true'] });
      const after = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' });
      assert.equal(after, before);
      assert.match(after, /\?\? file\.txt/);
   } finally {
      cleanup();
   }
});

test('outside a repository nothing is reused', async () => {
   const { session, cleanup } = gitWorkspace(false);
   try {
      await session.open();
      await verify({ session, directory: '.', commands: ['true'] });
      const second = await verify({ session, directory: '.', commands: ['true'] });
      assert.equal(second.results[0]?.reused, undefined);
   } finally {
      cleanup();
   }
});

