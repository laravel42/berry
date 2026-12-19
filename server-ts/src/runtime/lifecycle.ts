import { z } from 'zod';

/**
 * What a runtime says back about one task, as an SSE stream.
 *
 * Shipped in the runtime image beside the loop, so it imports nothing but zod:
 * the image carries `src/agents/runtime/**` and these two contract files, and a
 * wider import here would drag the server into the container.
 *
 * `task.message` carries exactly what the ledger records today — output text,
 * tool start/stop, command start/output/stop, repository readiness and the
 * verification report — so the server maps each kind onto one ledger method.
 */

/**
 * How long something took, as the runtime measured it.
 *
 * A fact for the reader and never a reason to end a run: a container's wall
 * clock steps back under a 40 ms command, the duration comes out negative, and
 * refusing that frame failed a run whose work was fine. A duration that is not
 * a non-negative number is read as zero.
 */
const durationMs = z.number().nonnegative().catch(0);

export const taskUsageSchema = z.object({
   eventId: z.string().min(1).max(200).optional(),
   model: z.string(),
   inputTokens: z.number().int().nonnegative(),
   outputTokens: z.number().int().nonnegative(),
   cacheReadTokens: z.number().int().nonnegative(),
   cacheWriteTokens: z.number().int().nonnegative(),
   /**
    * What the model gateway reported the usage cost, in USD micros (ADR-0017).
    * Present only when the runtime calls a gateway that reports cost, and then
    * the only cost recorded: null means it reported none, and the usage is
    * stored unpriced rather than priced by Berry. Absent means Berry prices it.
    */
   reportedCostMicros: z.number().int().nonnegative().nullable().optional(),
   /** These calls were served by the run's fallback model: the tier's choice had failed (ADR-0017). */
   fellBack: z.boolean().optional(),
});

/**
 * The public facts about a file tool call: which file, how big, how many. The
 * same standing as a command line, which the ledger records in full; a file's
 * contents and a tool's other arguments stay out.
 */
export const toolDetailSchema = z.object({
   path: z.string().max(1024).optional(),
   bytes: z.number().int().nonnegative().optional(),
   count: z.number().int().nonnegative().optional(),
   /** The exit code of a `run_command` call. The tool itself still succeeded. */
   exitCode: z.number().int().optional(),
});

export const taskMessageSchema = z.discriminatedUnion('kind', [
   z.object({ kind: z.literal('output'), channel: z.string(), text: z.string() }),
   z.object({ kind: z.literal('tool.started'), toolCallId: z.string(), name: z.string() }),
   /**
    * The model is reasoning before it answers: sent when it starts and then at
    * most every second while it goes on, with how much it has reasoned in this
    * run so far. `text` is accepted from a runtime that still sends the words
    * and is not stored. Never part of the transcript the model is given back.
    */
   z.object({ kind: z.literal('thinking'), chars: z.number().int().nonnegative(), text: z.string().optional() }),
   z.object({
      kind: z.literal('tool.completed'),
      toolCallId: z.string(),
      succeeded: z.boolean(),
      /** How long the tool took, measured in the runtime. */
      durationMs: durationMs.optional(),
      /** What a file tool touched; see `toolDetail`. Never the tool's content. */
      detail: toolDetailSchema.optional(),
      /**
       * Why a failed call failed, as the runtime said it ("denied by approval
       * policy", "Unknown tool x"), so the run log shows more than "failed".
       * The tool's own output is never sent here.
       */
      error: z.string().max(500).optional(),
   }),
   z.object({
      kind: z.literal('command.started'),
      commandId: z.string(),
      command: z.string(),
      cwd: z.string().nullable(),
   }),
   z.object({
      kind: z.literal('command.output'),
      commandId: z.string(),
      stream: z.enum(['stdout', 'stderr']),
      text: z.string(),
   }),
   z.object({
      kind: z.literal('command.completed'),
      commandId: z.string(),
      exitCode: z.number().int().nullable(),
      durationMs,
      truncated: z.boolean(),
      /** The command, so this event can be read without the matching start. */
      command: z.string().optional(),
   }),
   z.object({
      kind: z.literal('repository.ready'),
      repository: z.string(),
      branch: z.string(),
      baseCommit: z.string(),
   }),
   z.object({
      kind: z.literal('verified'),
      passed: z.boolean(),
      complete: z.boolean(),
      durationMs,
      results: z.array(
         z.object({
            command: z.string(),
            exitCode: z.number().int().nullable(),
            passed: z.boolean(),
            durationMs,
            error: z.string().nullable(),
         })
      ),
   }),
]);

/**
 * What one run may hand back. The whole candidate travels in a single
 * lifecycle event, so its encoded size is the real bound. Written files are
 * counted as well, since each becomes a blob or an action on the host. A
 * deletion carries no content and no blob, so it has its own, far higher
 * ceiling: removing a vendored folder is thousands of deletions and a few
 * hundred kilobytes.
 */
export const CANDIDATE_MAX_WRITTEN = 2000;
export const CANDIDATE_MAX_DELETED = 50_000;
export const CANDIDATE_MAX_BYTES = 7 * 1024 * 1024;

export const taskDeliverySchema = z.object({
   /** Untrusted candidate bytes; the control plane alone authorizes and publishes them. */
   candidate: z.array(z.object({
      path: z.string().min(1).max(4096).refine((path) => !path.startsWith('/') && !path.includes('\\') && !path.includes('\0') && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')),
      mode: z.enum(['100644', '100755', '120000']),
      content: z.string().max(8 * 1024 * 1024).nullable(),
   }))
      .max(CANDIDATE_MAX_WRITTEN + CANDIDATE_MAX_DELETED)
      .refine((files) => files.filter((file) => file.content !== null).length <= CANDIDATE_MAX_WRITTEN, {
         message: `A candidate writes at most ${CANDIDATE_MAX_WRITTEN} files`,
      })
      .refine((files) => files.filter((file) => file.content === null).length <= CANDIDATE_MAX_DELETED, {
         message: `A candidate deletes at most ${CANDIDATE_MAX_DELETED} files`,
      })
      .optional(),
   /**
    * True when the runtime laid the task branch over the default branch head
    * before the agent worked (a conflict-resolution run). The candidate is
    * then the whole difference from the default branch. A runtime image that
    * predates such runs never says so, and the control plane refuses to
    * publish its candidate as a merge: it would drop the branch's work.
    */
   merged: z.boolean().optional(),
   committed: z.boolean(),
   commit: z.string().nullable(),
   branch: z.string(),
   filesChanged: z.number().int().nonnegative(),
   insertions: z.number().int().nonnegative(),
   deletions: z.number().int().nonnegative(),
   files: z.array(z.string()),
});

export const taskResultSchema = z.object({
   text: z.string(),
   truncated: z.boolean(),
   /** The structured answer of a completion task, already validated by the model's schema. */
   structured: z.unknown().optional(),
   delivery: taskDeliverySchema.nullable(),
});

export const taskFailureSchema = z.object({
   code: z.string().min(1),
   message: z.string(),
   retryable: z.boolean(),
   /** The handover written by `summarize` when a run stopped near its step limit. */
   summary: z.string().optional(),
});

/**
 * What the model itself returned on a completion, before Berry reads it: every
 * message of this call in the provider's own block shape (`text`, `toolUse`
 * with its raw input, `reasoning`, ...) and why it stopped. A structured
 * answer arrives as a `toolUse`, so `task.completed.result.text` is empty and
 * only this shows what was actually said. Emitted for the prompt log; the
 * server keeps it and decides nothing from it.
 */
export const taskModelResponseSchema = z.object({
   stopReason: z.string(),
   messages: z.array(
      // Loose: the provider's per-message metadata (its token usage) rides along.
      z.looseObject({
         role: z.enum(['user', 'assistant']),
         content: z.array(z.record(z.string(), z.unknown())),
      })
   ),
   /** True when the messages were cut to stay inside one frame. */
   truncated: z.boolean(),
});

export const lifecycleEventSchema = z.discriminatedUnion('type', [
   z.object({ type: z.literal('task.started') }),
   /**
    * The runtime is still working on something that writes nothing for a
    * while: a quiet build, a test suite, the verification step. Sent about
    * every 30 seconds while one runs, so the run is not failed as idle. Not a
    * step of the run: never journaled, never counted in the stream cursor,
    * never recorded as an event. See `encodeLifecycle` for its wire form.
    */
   z.object({ type: z.literal('task.progress') }),
   /**
    * The text just handed to the model. A system prompt and a user turn are
    * separate events. The server log keeps them; the ledger does not.
    */
   z.object({
      type: z.literal('task.prompt'),
      prompt: z.object({ role: z.enum(['system', 'user']), text: z.string() }),
   }),
   z.object({ type: z.literal('task.model'), response: taskModelResponseSchema }),
   z.object({ type: z.literal('task.message'), message: taskMessageSchema }),
   z.object({ type: z.literal('task.usage'), usage: taskUsageSchema }),
   z.object({ type: z.literal('task.completed'), result: taskResultSchema }),
   z.object({
      type: z.literal('task.failed'),
      failure: taskFailureSchema,
      /**
       * Work a run stopped at a limit had already done, submitted as a
       * checkpoint: the control plane publishes it to the task's branch (no
       * pull request), and the next run on the task starts from there.
       */
      delivery: taskDeliverySchema.optional(),
   }),
]);

export type TaskUsage = z.infer<typeof taskUsageSchema>;
export type ToolDetail = z.infer<typeof toolDetailSchema>;
export type TaskMessage = z.infer<typeof taskMessageSchema>;
export type TaskDelivery = z.infer<typeof taskDeliverySchema>;
export type TaskResult = z.infer<typeof taskResultSchema>;
export type TaskFailure = z.infer<typeof taskFailureSchema>;
export type TaskModelResponse = z.infer<typeof taskModelResponseSchema>;
export type LifecycleEvent = z.infer<typeof lifecycleEventSchema>;

export class LifecycleStreamError extends Error {
   override readonly name = 'LifecycleStreamError';
}

/** The SSE event name a progress heartbeat travels under. */
export const PROGRESS_EVENT = 'task.progress';

/**
 * One SSE frame. The payload is the whole event, so a frame stands alone.
 *
 * A progress heartbeat is an `event:` line with no data. A reader that
 * predates it dispatches nothing for a frame without data, exactly as for a
 * keepalive comment, so a new runtime never fails an older server's run.
 */
export function encodeLifecycle(event: LifecycleEvent): string {
   if (event.type === 'task.progress') return `event: ${PROGRESS_EVENT}\n\n`;
   return `data: ${JSON.stringify(event)}\n\n`;
}

/** A heartbeat, which is liveness only: it ends nothing and is never journaled. */
export function isProgress(event: LifecycleEvent): boolean {
   return event.type === 'task.progress';
}

export function isTerminal(event: LifecycleEvent): boolean {
   return event.type === 'task.completed' || event.type === 'task.failed';
}

/**
 * Frames out of a byte stream, in order.
 *
 * A malformed frame throws rather than being skipped: a lost `task.completed`
 * would turn a finished run into `RUNTIME_STREAM_ENDED`, and a lost usage frame
 * would under-bill quietly. Comment frames (`: ping`) are keepalives.
 */
export async function* parseLifecycleStream(
   chunks: AsyncIterable<Uint8Array | string>
): AsyncGenerator<LifecycleEvent> {
   const decoder = new TextDecoder();
   let buffer = '';
   for await (const chunk of chunks) {
      buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      buffer = buffer.replaceAll('\r\n', '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
         const frame = buffer.slice(0, boundary);
         buffer = buffer.slice(boundary + 2);
         const event = decodeFrame(frame);
         if (event) yield event;
         boundary = buffer.indexOf('\n\n');
      }
   }
   buffer = (buffer + decoder.decode()).replaceAll('\r\n', '\n');
   if (buffer.trim() !== '') {
      const event = decodeFrame(buffer);
      if (event) yield event;
   }
}

function decodeFrame(frame: string): LifecycleEvent | null {
   const data = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
   if (data === '') {
      const named = frame.split('\n').some((line) => line.replace(/^event:\s?/, '') === PROGRESS_EVENT && line.startsWith('event:'));
      return named ? { type: 'task.progress' } : null;
   }
   let parsed: unknown;
   try {
      parsed = JSON.parse(data);
   } catch {
      throw new LifecycleStreamError('the runtime sent a lifecycle frame that is not JSON');
   }
   const result = lifecycleEventSchema.safeParse(parsed);
   if (!result.success) {
      throw new LifecycleStreamError(
         `the runtime sent an unrecognised lifecycle frame: ${result.error.issues
            .map((issue) => issue.path.join('.') || issue.message)
            .join(', ')}`
      );
   }
   return result.data;
}
