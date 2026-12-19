import type { TaskEnvelope } from '../../../runtime/envelope.ts';
import type { LifecycleEvent } from '../../../runtime/lifecycle.ts';

/**
 * Watches a run's tool calls on every runtime path (agent CLIs, API-key
 * providers, completions) and decides two things the runtimes cannot be
 * trusted to:
 *
 * - **No progress.** An agent whose tool calls keep failing is not working
 *   the task. On 2026-12-18 runs went on for half an hour through some 200
 *   refused calls. Past the limits below the guard stops the run and says
 *   which tools kept failing.
 * - **No evidence.** A task run that never completed a single tool call did
 *   not read the task or touch the repository, whatever its final text
 *   claims; that same night one such run was recorded as succeeded. Its
 *   success is turned into a failure.
 */

/** Outcomes looked at together, and how many of them failing means no progress. */
export const WINDOW = 30;
export const WINDOW_FAILURES = 26;
/** Failures in a row that stop a run however short the window. */
export const CONSECUTIVE_FAILURES = 40;

export type GuardVerdict = { code: 'RUN_NO_PROGRESS' | 'RUN_NO_TOOL_USE'; message: string; retryable: boolean };

export class RunGuard {
   readonly #controller = new AbortController();
   readonly #names = new Map<string, string>();
   readonly #window: { name: string; ok: boolean }[] = [];
   readonly #requiresEvidence: boolean;
   #consecutive = 0;
   #succeeded = 0;
   #verdict: GuardVerdict | null = null;

   constructor(envelope: TaskEnvelope) {
      // A task an agent works on must show work; a single completion or a
      // chat reply may answer without a tool.
      // A chat is keyed `(agent, chat)`; see runtime/session-id.ts.
      this.#requiresEvidence = envelope.kind === 'agent' && envelope.task.issue != null && !envelope.sessionKey.includes(':chat:');
   }

   /** Aborted when the guard stops the run. */
   get signal(): AbortSignal {
      return this.#controller.signal;
   }

   get verdict(): GuardVerdict | null {
      return this.#verdict;
   }

   /**
    * Sees one event on its way out. Returns the event to send instead: the
    * guard's failure in place of the end a stopped run reports for itself,
    * or of a success without evidence.
    */
   observe(event: LifecycleEvent): LifecycleEvent {
      if (event.type === 'task.message') {
         const message = event.message;
         if (message.kind === 'tool.started') this.#names.set(message.toolCallId, message.name);
         if (message.kind === 'tool.completed') this.#settle(message.toolCallId, message.succeeded);
         return event;
      }
      if (event.type === 'task.failed' && this.#verdict) {
         return { type: 'task.failed', failure: this.#verdict };
      }
      if (event.type === 'task.completed') {
         if (this.#verdict) return { type: 'task.failed', failure: this.#verdict };
         if (this.#requiresEvidence && this.#succeeded === 0) {
            this.#verdict = {
               code: 'RUN_NO_TOOL_USE',
               message:
                  'The agent finished without completing a single tool call, so it did not read the task or change anything, ' +
                  'whatever it reported. Its runtime most likely could not reach Berry’s tools; check the AI runtime, then run the task again.',
               retryable: true,
            };
            return { type: 'task.failed', failure: this.#verdict };
         }
      }
      return event;
   }

   #settle(toolCallId: string, ok: boolean): void {
      const name = this.#names.get(toolCallId) ?? 'unknown tool';
      if (ok) {
         this.#succeeded += 1;
         this.#consecutive = 0;
      } else {
         this.#consecutive += 1;
      }
      this.#window.push({ name, ok });
      if (this.#window.length > WINDOW) this.#window.shift();
      if (this.#verdict) return;
      const failed = this.#window.filter((entry) => !entry.ok);
      const windowFull = this.#window.length === WINDOW && failed.length >= WINDOW_FAILURES;
      if (!windowFull && this.#consecutive < CONSECUTIVE_FAILURES) return;
      this.#verdict = {
         code: 'RUN_NO_PROGRESS',
         message:
            `The agent was not making progress: ${failed.length} of its last ${this.#window.length} tool calls failed ` +
            `(${summarize(failed.map((entry) => entry.name))}). Berry stopped it rather than let it keep failing. ` +
            'Check that its AI runtime can use Berry’s tools, then run the task again.',
         retryable: false,
      };
      this.#controller.abort(new Error(this.#verdict.message));
   }
}

/** `bash ×12, read_file ×3`: the tools that failed most, most first. */
function summarize(names: string[]): string {
   const counts = new Map<string, number>();
   for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
   return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, count]) => `${name} ×${count}`)
      .join(', ');
}
