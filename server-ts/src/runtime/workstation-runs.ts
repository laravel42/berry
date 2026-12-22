import { spawn } from 'node:child_process';
import { mkdirSync, openSync, closeSync } from 'node:fs';
import { open, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isTerminal, type LifecycleEvent } from './lifecycle.ts';
import { RunNotResumable, RuntimeUnavailable } from './transport.ts';
import { killProcessesIn } from '../agents/runtime/container/process-reaper.ts';

/**
 * Workstation runs that outlive the server process.
 *
 * A CLI run used to be a child of the server with its events on a pipe, so a
 * server restart killed it and the run began again from the start: on
 * 2026-12-19 one task was restarted four times in an evening of development
 * restarts. Now the workstation host runs detached, in its own process group,
 * and writes its events to a file. The server follows the file. When the
 * server lets go of a run (the dispatcher's `Detached`), it stops following
 * and the CLI goes on; the next server follows the same file from the run's
 * cursor (TaskExecutor.resume). A cancellation still stops the process group.
 *
 * Berry's tool API is down while the server restarts, so a Berry tool called
 * in those seconds fails and the agent tries again; the CLI and its commands
 * are untouched.
 */

/** Where each run's event file, stderr and process id are kept. */
export function workstationRunsDirectory(): string {
   const root = (process.env.BERRY_WORKSTATION_WORK_ROOT ?? '').trim() || join(homedir(), '.berry', 'workstation');
   return join(root, 'runs');
}

function filesFor(directory: string, runId: string) {
   const safe = runId.replace(/[^A-Za-z0-9_-]/g, '_');
   return {
      events: join(directory, `${safe}.events.jsonl`),
      stderr: join(directory, `${safe}.stderr`),
      pid: join(directory, `${safe}.pid`),
      /** The run's workspace folder: what is still running in it is stopped with the run. */
      workspace: join(directory, `${safe}.workspace`),
   };
}

/** How often a followed file is read again for new events. */
const FOLLOW_MS = 100;

/** Whether the process still exists (signal 0 checks without sending anything). */
function alive(pid: number): boolean {
   try {
      process.kill(pid, 0);
      return true;
   } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
   }
}

/** The process id recorded for a run, or null. */
async function pidOf(path: string): Promise<number | null> {
   const pid = Number((await readFile(path, 'utf8').catch(() => '')).trim());
   return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

export interface DetachedRunOptions {
   command: string;
   args: string[];
   env: NodeJS.ProcessEnv;
   /** What the host reads on stdin: the task envelope. */
   body: unknown;
   /** Reads one event line; throws LifecycleStreamError on a line Berry cannot read. */
   parse: (line: string) => LifecycleEvent;
   directory?: string;
   /** The run's workspace folder, recorded so a stop also ends commands still running in it. */
   workspace?: string;
}

/** Starts the host for a run, detached, and follows its events from the start. */
export async function* startDetached(runId: string, options: DetachedRunOptions, signal: AbortSignal): AsyncGenerator<LifecycleEvent> {
   const directory = options.directory ?? workstationRunsDirectory();
   mkdirSync(directory, { recursive: true, mode: 0o700 });
   const files = filesFor(directory, runId);
   // A run started again from scratch starts its file again too.
   await rm(files.events, { force: true });
   const out = openSync(files.events, 'a', 0o600);
   const err = openSync(files.stderr, 'w', 0o600);
   let pid: number | undefined;
   try {
      const child = spawn(options.command, options.args, {
         env: options.env,
         detached: true,
         stdio: ['pipe', out, err],
      });
      pid = await new Promise<number>((resolve, reject) => {
         child.once('spawn', () => resolve(child.pid!));
         child.once('error', (error) => reject(new RuntimeUnavailable(`could not start the workstation process: ${error.message}`)));
      });
      child.stdin!.on('error', () => undefined);
      child.stdin!.end(JSON.stringify(options.body));
      // The server's exit must not take the run with it.
      child.unref();
   } finally {
      closeSync(out);
      closeSync(err);
   }
   await writeFile(files.pid, String(pid), { mode: 0o600 });
   if (options.workspace) await writeFile(files.workspace, options.workspace, { mode: 0o600 });
   yield* follow(files, 0, options.parse, signal);
}

/**
 * Follows a run another server process started, after its first `after`
 * frames. Throws RunNotResumable when there is nothing to follow: no file, or
 * a process that is gone without having finished.
 */
export async function* resumeDetached(
   runId: string,
   after: number,
   parse: (line: string) => LifecycleEvent,
   signal: AbortSignal,
   directory = workstationRunsDirectory()
): AsyncGenerator<LifecycleEvent> {
   const files = filesFor(directory, runId);
   const text = await readFile(files.events, 'utf8').catch(() => null);
   if (text === null) throw new RunNotResumable(`no workstation process was recorded for run ${runId}`);
   const pid = await pidOf(files.pid);
   const finished = text.split('\n').some((line) => {
      try {
         return line.trim() !== '' && isTerminal(parse(line.trim()));
      } catch {
         return false;
      }
   });
   if (!finished && (pid === null || !alive(pid))) {
      throw new RunNotResumable(`the workstation process for run ${runId} is gone`);
   }
   yield* follow(files, after, parse, signal);
}

/** Stops a run's process group, wherever it was started from. */
export async function stopDetached(runId: string, directory = workstationRunsDirectory()): Promise<void> {
   await stopRun(filesFor(directory, runId));
}

/**
 * Ends a run's process group (the host and the CLI it started), then whatever
 * is still running in its workspace: the commands it started run in groups of
 * their own, and a test suite left running held the test database's locks for
 * every later run (2026-12-19).
 */
async function stopRun(files: ReturnType<typeof filesFor>): Promise<void> {
   const pid = await pidOf(files.pid);
   if (pid !== null) {
      try {
         process.kill(-pid, 'SIGTERM');
      } catch {
         // Already gone.
      }
   }
   const workspace = (await readFile(files.workspace, 'utf8').catch(() => '')).trim();
   if (workspace !== '') {
      // The host stops its own commands on SIGTERM; this catches what it could not.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await killProcessesIn(workspace);
   }
   await Promise.all([rm(files.events, { force: true }), rm(files.stderr, { force: true }), rm(files.pid, { force: true }), rm(files.workspace, { force: true })]);
}

async function* follow(
   files: ReturnType<typeof filesFor>,
   skipFrames: number,
   parse: (line: string) => LifecycleEvent,
   signal: AbortSignal
): AsyncGenerator<LifecycleEvent> {
   // No file handle is held between reads: this generator can be dropped
   // without being finished (a detach, a caller that stops reading), and a
   // handle left to garbage collection is a fatal error on Node 26, which took
   // the whole server down on 2026-12-19.
   const readAt = async (buffer: Buffer, position: number): Promise<number> => {
      const handle = await open(files.events, 'r');
      try {
         return (await handle.read(buffer, 0, buffer.length, position)).bytesRead;
      } finally {
         await handle.close().catch(() => undefined);
      }
   };
   let offset = 0;
   let buffer = '';
   let skipped = 0;
   let ended = false;
   try {
      for (;;) {
         if (signal.aborted) {
            // A detach leaves the process running for the next server; any
            // other stop (a cancellation, the idle timeout) ends it.
            if (!isDetachReason(signal.reason)) await stopRun(files);
            throw signal.reason instanceof Error ? signal.reason : new Error('stopped');
         }
         const chunk = Buffer.alloc(64 * 1024);
         const bytesRead = await readAt(chunk, offset);
         if (bytesRead > 0) {
            offset += bytesRead;
            buffer += chunk.subarray(0, bytesRead).toString('utf8');
            let newline = buffer.indexOf('\n');
            while (newline !== -1) {
               const line = buffer.slice(0, newline).trim();
               buffer = buffer.slice(newline + 1);
               newline = buffer.indexOf('\n');
               if (line === '') continue;
               const event = parse(line);
               // Progress beats are not frames: the cursor never counted them.
               if (event.type !== 'task.progress' && skipped < skipFrames) {
                  skipped += 1;
                  continue;
               }
               yield event;
               if (isTerminal(event)) {
                  ended = true;
                  return;
               }
            }
            continue;
         }
         const pid = await pidOf(files.pid);
         if (pid !== null && !alive(pid)) {
            // Read once more: the last lines may have landed after the read above.
            const late = await readAt(chunk, offset);
            if (late > 0) continue;
            const stderr = (await readFile(files.stderr, 'utf8').catch(() => ''))
               .replace(/ksk_[A-Za-z0-9_-]+/g, '[redacted]')
               .trim()
               .slice(-500);
            throw new RuntimeUnavailable(stderr || 'The workstation process exited before the run finished.');
         }
         await new Promise((resolve) => setTimeout(resolve, FOLLOW_MS));
      }
   } finally {
      if (ended) {
         // The run is recorded; its files are not needed again.
         await Promise.all([rm(files.events, { force: true }), rm(files.stderr, { force: true }), rm(files.pid, { force: true }), rm(files.workspace, { force: true })]);
      }
   }
}

/** The dispatcher's detach (runs/dispatcher.ts `Detached`), recognised by name to keep this module free of it. */
function isDetachReason(reason: unknown): boolean {
   return reason instanceof Error && reason.name === 'Detached';
}
