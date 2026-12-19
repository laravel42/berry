import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkCommands, packageChecks, plannedChecks, readPackageChecks, runChecks, workspacePatterns } from './package-checks.ts';

const manifest = (scripts: Record<string, string>) => JSON.stringify({ name: 'app', scripts });

test('a package with a type check and tests is checked with both, through its lockfile’s manager', () => {
   const found = packageChecks(manifest({ dev: 'next dev', typecheck: 'tsc --noEmit', test: 'vitest run' }), ['pnpm-lock.yaml']);
   assert.deepEqual(found, {
      manager: 'pnpm',
      checks: [
         { name: 'typecheck', body: 'tsc --noEmit' },
         { name: 'test', body: 'vitest run' },
      ],
   });
   assert.deepEqual(checkCommands(found!, manifest({ typecheck: 'tsc --noEmit', test: 'vitest run' })), ['pnpm run typecheck', 'pnpm run test']);
});

test('npm init’s placeholder test and a package with no checks are not a suite', () => {
   assert.equal(packageChecks(manifest({ test: 'echo "Error: no test specified" && exit 1' }), []), null);
   assert.equal(packageChecks(manifest({ dev: 'vite' }), []), null);
   assert.equal(packageChecks('not json', []), null);
   assert.equal(packageChecks(manifest({ check: 'svelte-check' }), [])?.manager, 'npm');
});

test('a script the run changed or removed is checked as the default branch wrote it', () => {
   const found = packageChecks(manifest({ test: 'vitest run' }), ['yarn.lock'])!;
   assert.deepEqual(checkCommands(found, manifest({ test: 'true' })), [`PATH="$PWD/node_modules/.bin:$PATH" sh -c 'vitest run'`]);
   assert.deepEqual(checkCommands(found, null), [`PATH="$PWD/node_modules/.bin:$PATH" sh -c 'vitest run'`]);
});

test('a lint script is a check, between the type check and the tests', () => {
   const found = packageChecks(manifest({ test: 'vitest run', lint: 'eslint .', typecheck: 'tsc --noEmit' }), [])!;
   assert.deepEqual(found.checks.map((check) => check.name), ['typecheck', 'lint', 'test']);
});

test('a monorepo whose root has no checks runs its workspace packages’ checks across them', () => {
   const root = JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'], scripts: { dev: 'turbo dev' } });
   const members = [manifest({ test: 'vitest run' }), manifest({ typecheck: 'tsc --noEmit', test: 'node --test' })];
   const npm = packageChecks(root, ['package-lock.json'], members)!;
   assert.deepEqual(checkCommands(npm, root), ['npm run typecheck --workspaces --if-present', 'npm run test --workspaces --if-present']);
   assert.deepEqual(plannedChecks([], npm), checkCommands(npm, root));
   const pnpm = packageChecks(root, ['pnpm-lock.yaml'], members)!;
   assert.deepEqual(checkCommands(pnpm, root), ['pnpm -r --if-present run typecheck', 'pnpm -r --if-present run test']);
   // A root check wins over the members' kind of it; yarn has no plain way across, so only the root counts.
   const own = packageChecks(JSON.stringify({ scripts: { test: 'jest' } }), [], members)!;
   assert.deepEqual(own.checks.map((check) => [check.name, check.workspaces ?? false]), [['typecheck', true], ['test', false]]);
   assert.equal(packageChecks(root, ['yarn.lock'], members), null);
});

test('workspace patterns come from package.json or pnpm-workspace.yaml, in their plain shapes', () => {
   assert.deepEqual(workspacePatterns(JSON.stringify({ workspaces: ['apps/*', 'packages/ui'] }), null), ['apps/*', 'packages/ui']);
   assert.deepEqual(workspacePatterns(JSON.stringify({ workspaces: { packages: ['libs/*'] } }), null), ['libs/*']);
   assert.deepEqual(workspacePatterns('{}', "packages:\n  - 'apps/*'\n  - \"tools/cli\"\n  - packages/* # all\ncatalog:\n  - nope\n"), ['apps/*', 'tools/cli', 'packages/*']);
});

test('a checkout’s checks are read from its files, its workspaces included, and run only once dependencies are installed', async () => {
   const root = await mkdtemp(join(tmpdir(), 'berry-checks-'));
   try {
      await writeFile(join(root, 'package.json'), JSON.stringify({ workspaces: ['packages/*'], scripts: { lint: 'eslint .' } }));
      await writeFile(join(root, 'package-lock.json'), '{}');
      await mkdir(join(root, 'packages', 'api'), { recursive: true });
      await writeFile(join(root, 'packages', 'api', 'package.json'), manifest({ test: 'node --test' }));
      const found = await readPackageChecks(root);
      assert.deepEqual(plannedChecks([], found), ['npm run lint', 'npm run test --workspaces --if-present']);
      assert.deepEqual(await runChecks(root, [], found), [], 'nothing installed, nothing to run');
      await mkdir(join(root, 'node_modules'));
      assert.deepEqual(await runChecks(root, [], found), ['npm run lint', 'npm run test --workspaces --if-present']);
      // A project's own commands win, installed or not.
      assert.deepEqual(await runChecks(root, ['make check'], found), ['make check']);
      assert.equal(await readPackageChecks(join(root, 'missing')), null);
   } finally {
      await rm(root, { recursive: true, force: true });
   }
});
