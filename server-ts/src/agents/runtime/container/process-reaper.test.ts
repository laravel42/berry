import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { killProcessesIn, killTrackedGroups, trackGroup } from './process-reaper.ts';

const alive = (pid: number) => {
   try {
      process.kill(pid, 0);
      return true;
   } catch {
      return false;
   }
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

test('what runs inside a folder is stopped, and nothing outside it', { skip: process.platform !== 'linux' }, async () => {
   const root = await mkdtemp(join(tmpdir(), 'berry-reaper-'));
   try {
      await mkdir(join(root, 'checkout', 'server-ts'), { recursive: true });
      await mkdir(join(root, 'other'), { recursive: true });
      // Its own group, as a command is: the checkout's process escapes a group kill.
      const inside = spawn('sleep', ['30'], { cwd: join(root, 'checkout', 'server-ts'), detached: true, stdio: 'ignore' });
      const outside = spawn('sleep', ['30'], { cwd: join(root, 'other'), detached: true, stdio: 'ignore' });
      await settle();
      assert.equal(await killProcessesIn(join(root, 'checkout')), 1);
      await settle();
      assert.equal(alive(inside.pid!), false);
      assert.equal(alive(outside.pid!), true);
      outside.kill('SIGKILL');
   } finally {
      await rm(root, { recursive: true, force: true });
   }
});

test('tracked command groups are stopped together', async () => {
   const command = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
   trackGroup(command.pid!);
   await settle();
   killTrackedGroups();
   await settle();
   assert.equal(alive(command.pid!), false);
});
