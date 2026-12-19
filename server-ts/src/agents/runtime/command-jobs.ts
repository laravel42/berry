import type { Executed, Unavailable } from './command-tool.ts';
import { HeadAndTail } from './command-tool.ts';

/**
 * Commands that outlive one tool call.
 *
 * Some CLIs cap each tool call: Vibe 3.2 runs every Berry call inside a
 * program it stops after 60 seconds, and that is not configurable. A build or
 * test suite cannot finish inside that, and on 2026-12-19 test runs were cut
 * off at exactly one minute. On such a runtime `run_command` answers before
 * the cap with the output so far and a job id, the command goes on, and
 * `wait_for_command` waits for it in further calls, each inside the cap.
 * Elsewhere `run_command` waits for the command as it always did.
 */

/** How much of a command's output a still-running answer shows. */
const HEAD_BYTES = 1024;
const TAIL_BYTES = 3 * 1024;

export interface CommandJob {
   readonly id: string;
   readonly command: string;
   readonly startedAt: number;
   readonly output: HeadAndTail;
   readonly done: Promise<Executed | Unavailable>;
}

export class CommandJobs {
   readonly replyWithinMs: number;
   readonly #jobs = new Map<string, CommandJob>();
   #next = 1;
   #enabled = true;

   /** False once the run turned out not to have wait_for_command (handler.ts). */
   get enabled(): boolean {
      return this.#enabled;
   }

   disable(): void {
      this.#enabled = false;
   }

   constructor(replyWithinMs: number) {
      this.replyWithinMs = replyWithinMs;
   }

   start(command: string, run: (observe: (stream: 'stdout' | 'stderr', text: string) => void) => Promise<Executed | Unavailable>): CommandJob {
      const output = new HeadAndTail(HEAD_BYTES, TAIL_BYTES);
      const id = `cmd-${this.#next++}`;
      const done = run((stream, text) => output.write(stream, text));
      // A job whose answer nobody collects must not reject unhandled.
      done.catch(() => undefined);
      const job: CommandJob = { id, command, startedAt: Date.now(), output, done };
      this.#jobs.set(id, job);
      return job;
   }

   get(id: string): CommandJob | undefined {
      return this.#jobs.get(id);
   }

   /** The job's end, if it comes within the reply window; null while it runs on. */
   async within(job: CommandJob, ms = this.replyWithinMs): Promise<Executed | Unavailable | null> {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<null>((resolve) => {
         timer = setTimeout(() => resolve(null), ms);
      });
      try {
         const settled = await Promise.race([job.done, late]);
         if (settled !== null) this.#jobs.delete(job.id);
         return settled;
      } finally {
         clearTimeout(timer);
      }
   }

   /** What the agent is told about a command that is still running. */
   running(job: CommandJob): Record<string, unknown> {
      return {
         status: 'running',
         jobId: job.id,
         runningSeconds: Math.round((Date.now() - job.startedAt) / 1000),
         stdoutSoFar: job.output.text('stdout'),
         stderrSoFar: job.output.text('stderr'),
         next:
            `The command is still running. Call wait_for_command with jobId "${job.id}" to wait for it ` +
            `(each call waits up to ${Math.round(this.replyWithinMs / 1000)} seconds). Do not start it again.`,
      };
   }
}
