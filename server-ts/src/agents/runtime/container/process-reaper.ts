import { readdir, readlink } from 'node:fs/promises';

/**
 * Commands a run started, stopped whatever ends the run.
 *
 * Each command runs in a process group of its own (local-session.ts), so it
 * can be stopped whole, and so it is not in the workstation host's group:
 * stopping the run's group, or the host dying, left the command running. On
 * 2026-12-19 about forty test suites from runs long gone were still running,
 * in checkouts already deleted, holding the Postgres test database's locks so
 * that every later run's tests waited on them.
 */

/** Every command group started in this process. */
const GROUPS = new Set<number>();

export function trackGroup(pid: number): void {
   GROUPS.add(pid);
}

export function untrackGroup(pid: number): void {
   GROUPS.delete(pid);
}

/** Stops every command group this process started. Synchronous, so it can run on exit. */
export function killTrackedGroups(): void {
   for (const pid of GROUPS) {
      try {
         process.kill(-pid, 'SIGKILL');
      } catch {
         // Already exited.
      }
   }
   GROUPS.clear();
}

let installed = false;

/**
 * Stops the commands when this process ends: on exit, and on the signals the
 * server and Berry's run stop send. The signal handlers then end the process
 * as the signal would have, unless something else handles the signal too.
 */
export function stopCommandsOnExit(): void {
   if (installed) return;
   installed = true;
   process.on('exit', killTrackedGroups);
   for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
      process.on(signal, () => {
         killTrackedGroups();
         if (process.listenerCount(signal) <= 1) process.exit(128 + (signal === 'SIGINT' ? 2 : signal === 'SIGHUP' ? 1 : 15));
      });
   }
}

/**
 * Stops every process of this user whose working directory is inside
 * `directory`: what a run left running in its checkout, whichever process
 * started it. Linux only (`/proc`); elsewhere it does nothing. Returns how
 * many it stopped.
 */
export async function killProcessesIn(directory: string): Promise<number> {
   const prefix = directory.endsWith('/') ? directory : `${directory}/`;
   const entries = await readdir('/proc').catch(() => [] as string[]);
   let stopped = 0;
   for (const entry of entries) {
      const pid = Number(entry);
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue;
      // A deleted directory reads back with " (deleted)" appended.
      const cwd = (await readlink(`/proc/${pid}/cwd`).catch(() => '')).replace(/ \(deleted\)$/, '');
      if (cwd !== directory && !cwd.startsWith(prefix)) continue;
      try {
         process.kill(pid, 'SIGKILL');
         stopped += 1;
      } catch {
         // Gone, or not ours.
      }
   }
   return stopped;
}
