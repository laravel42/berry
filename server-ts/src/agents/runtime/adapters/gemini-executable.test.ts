import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { findGeminiExecutables } from './gemini-executable.ts';

async function binary(dir: string, mode = 0o755): Promise<string> {
   await mkdir(dir, { recursive: true });
   const path = join(dir, 'gemini');
   await writeFile(path, '#!/bin/sh\nprintf "1.2.3\\n"\n');
   await chmod(path, mode);
   return path;
}

test('Gemini discovery prefers PATH, ignores relative entries and non-executables, and supports npm prefix', async () => {
   const home = await mkdtemp(join(tmpdir(), 'berry-gemini-discovery-'));
   try {
      const first = await binary(join(home, 'first'));
      const notExecutable = await binary(join(home, 'not-executable'), 0o644);
      const prefix = join(home, 'custom-npm');
      const fallback = await binary(join(prefix, 'bin'));
      await mkdir(join(home, 'directory', 'gemini'), { recursive: true });
      const result = await findGeminiExecutables({
         home,
         execPath: join(home, 'node', 'node'),
         env: { PATH: [dirname(first), '.', dirname(notExecutable), join(home, 'directory')].join(delimiter), NPM_CONFIG_PREFIX: prefix },
      });
      assert.equal(result[0]?.command, first);
      assert.ok(result.some((item) => item.command === fallback));
      assert.ok(!result.some((item) => item.command === notExecutable || item.command === join(home, 'directory', 'gemini')));
      assert.ok(!result[0]?.path.split(delimiter).includes('.'));
   } finally {
      await rm(home, { recursive: true, force: true });
   }
});

test('Gemini discovery finds a CLI installed in NVM without the login-shell PATH', async () => {
   const home = await mkdtemp(join(tmpdir(), 'berry-gemini-nvm-'));
   try {
      const older = await binary(join(home, '.nvm', 'versions', 'node', 'v9.9.9', 'bin'));
      const newer = await binary(join(home, '.nvm', 'versions', 'node', 'v22.10.0', 'bin'));
      const result = await findGeminiExecutables({ home, execPath: join(home, 'app', 'node'), env: { PATH: '' } });
      assert.equal(result[0]?.command, newer);
      assert.ok(result.some((item) => item.command === older));
      assert.equal(result[0]?.path.split(delimiter)[0], dirname(newer), 'Gemini uses its version-manager Node first');
   } finally {
      await rm(home, { recursive: true, force: true });
   }
});

test('Gemini discovery honors an absolute override and refuses a missing or relative override', async () => {
   const home = await mkdtemp(join(tmpdir(), 'berry-gemini-override-'));
   try {
      const normal = await binary(join(home, 'path'));
      const custom = await binary(join(home, 'custom'));
      const options = { home, execPath: join(home, 'app', 'node') };
      const result = await findGeminiExecutables({
         ...options,
         env: { PATH: dirname(normal), BERRY_GEMINI_CLI_PATH: custom },
      });
      assert.deepEqual(result.map((item) => item.command), [custom]);
      for (const override of ['./gemini', join(home, 'missing')]) {
         assert.deepEqual(await findGeminiExecutables({
            ...options, env: { PATH: dirname(normal), BERRY_GEMINI_CLI_PATH: override },
         }), []);
      }
   } finally {
      await rm(home, { recursive: true, force: true });
   }
});
