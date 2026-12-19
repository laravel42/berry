import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectInstallCommand, detectInstallCommands, installTail, INSTALL_LOCKFILES, INSTALL_LOCKFILE_NAMES } from './dependency-install.ts';

test('every ecosystem lockfile maps to its frozen install', () => {
   const expected: Record<string, string> = {
      'uv.lock': 'uv sync --frozen',
      'poetry.lock': 'poetry install --no-root',
      'requirements.txt': 'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt',
      'Gemfile.lock': 'bundle config set --local path vendor/bundle && bundle install --frozen',
      'composer.lock': 'composer install --no-interaction --no-progress',
      'Cargo.lock': 'cargo fetch',
      'go.mod': 'go mod download',
      'pnpm-lock.yaml': 'pnpm install --frozen-lockfile',
      'yarn.lock': 'yarn install --frozen-lockfile',
      'bun.lock': 'bun install --frozen-lockfile',
      'bun.lockb': 'bun install --frozen-lockfile',
      'package-lock.json': 'npm ci',
   };
   assert.deepEqual(Object.fromEntries(INSTALL_LOCKFILES.map(([file, command]) => [file, command])), expected);
   for (const [file, command] of Object.entries(expected)) {
      assert.deepEqual(detectInstallCommand([file]), { command, lockfile: file, ecosystem: detectInstallCommand([file])!.ecosystem });
   }
});

test('a checkout with no recognized lockfile has no install', () => {
   assert.equal(detectInstallCommand([]), null);
   assert.equal(detectInstallCommand(['README.md', 'pyproject.toml', 'package.json']), null);
});

test('every recognized lockfile installs, not only the first', () => {
   const all = detectInstallCommands(['requirements.txt', 'package-lock.json', 'go.mod']);
   assert.deepEqual(all.map((c) => c.lockfile), ['requirements.txt', 'go.mod', 'package-lock.json']);
   assert.equal(detectInstallCommand(['requirements.txt', 'package-lock.json'])?.lockfile, 'requirements.txt');
});

test('the first recognized lockfile in trust order wins', () => {
   assert.equal(detectInstallCommand(['package-lock.json', 'pnpm-lock.yaml'])?.lockfile, 'pnpm-lock.yaml');
   assert.equal(detectInstallCommand(['requirements.txt', 'uv.lock'])?.lockfile, 'uv.lock');
   assert.equal(detectInstallCommand(['go.mod', 'package-lock.json'])?.lockfile, 'go.mod');
   assert.equal(detectInstallCommand(INSTALL_LOCKFILE_NAMES)?.lockfile, 'uv.lock');
});

test('the install tail keeps the end of the output and marks the cut', () => {
   assert.equal(installTail('short', ''), 'short');
   assert.equal(installTail('', 'only stderr'), 'only stderr');
   const long = 'x'.repeat(5_000);
   const tail = installTail(long, 'boom', 1_500);
   assert.ok(tail.startsWith('…'));
   assert.ok(tail.endsWith('boom'));
   assert.ok(tail.length <= 1_501);
});
