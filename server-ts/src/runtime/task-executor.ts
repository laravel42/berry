import type { Logger } from '../observability/log.ts';
import { usageEventIdentity } from './usage-identity.ts';
import type { Tier } from '../agents/model-tiers.ts';
import { randomUUID } from 'node:crypto';
import type { Sql } from '../db/pool.ts';
import { nullRunMemory, type RunMemory } from '../agentcore/memory.ts';
import { gitWriteInvisible, type GitHubClient } from '../integrations/github.ts';
import type { GitLabClient } from '../integrations/gitlab.ts';
import { isDetached, type Executor } from '../runs/dispatcher.ts';
import { WORKSTATION_RUNTIME_KEYS } from '../runs/execution-policy.ts';
import { RunLedger, type Dispatch, type Failure, type Usage } from '../runs/ledger.ts';
import { handoffDocument, isHandoffDocument, withHandoffFile } from '../runs/handoff.ts';
import { postRunResult } from '../runs/result-comment.ts';
import { mintTaskToken, revokeTaskTokens } from './agent-tools/tokens.ts';
import { AI_RUNTIME_ADAPTER_PROTOCOL_VERSION, type RuntimeControlResponse } from './envelope.ts';
import { recordDelivery, type DeliveryHost } from './delivery.ts';
import { LIMIT_CODE, continuedMessage, continueAfterLimit, retryAfterFault, retryNote, type ContinuationOutcome, type RetryOutcome } from '../runs/continuation.ts';
import { AiRuntimeEnvelopeError, loadTask, type DeliveryPlan, type EnvelopeBuilder, type TaskRow } from './envelope-builder.ts';
import { agentLogEvent, exchangeLog, type ExchangeLog } from './exchange-log.ts';
import { LifecycleStreamError, type LifecycleEvent, type TaskDelivery, type TaskMessage, type TaskResult } from './lifecycle.ts';
import { directRecorder, ledgerRecorder, type TaskRecorder } from './recorders.ts';
import {
   RunNotResumable,
   RuntimeMisconfigured,
   RuntimeUnavailable,
   type RuntimeTarget,
   type RuntimeTransport,
} from './transport.ts';
import type { WorkstationKiro } from './workstation-kiro.ts';
import { scheduleReview } from '../runs/followups.ts';
import { HELD_NOTE, holdsTask } from '../runs/held.ts';
import { parseRepository } from '../agents/checkout.ts';
import { publishTrustedDelivery, type CandidatePublisher } from './trusted-delivery.ts';
import { runtimeSessionIdFor } from './session-id.ts';
import { hostFor, singleHost, type RuntimeHosts } from './runtimes.ts';
import { isApiTokenRuntime } from './ai-runtime-catalog.ts';
import { withoutNul } from './without-nul.ts';

export type UsageRecorder = (
   sql: Sql,
   input: {
      runId: string;
      eventId?: string;
      workspaceId: string;
      agentId: string;
      runtimeId?: string;
      model: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      /** The gateway's own cost report (ADR-0017); absent means Berry prices it. */
      reportedCostMicros?: number | null;
      /** The Berry tier that chose the model; absent or null when the agent named its own. */
      tier?: Tier | null;
      /** Served by the run's fallback model. */
      fellBack?: boolean;
   }
) => Promise<void>;

export interface TaskOutcome {
   runId: string;
   status: 'succeeded' | 'failed' | 'cancelled';
   summary: string | null;
   usage: Usage;
   failure?: Failure;
   result?: TaskResult;
}

export interface RuntimeTaskExecutorOptions {
   sql: Sql;
   transport: RuntimeTransport;
   builder: EnvelopeBuilder;
   /** The deployment's runtime when a task names none. Null means tasks fail as unconfigured. */
   defaultTarget: RuntimeTarget | null;
   /** Every host the deployment runs, for agents bound to one. Absent means `defaultTarget` alone. */
   hosts?: RuntimeHosts;
   /** Kiro runs here, on the workstation, instead of inside the runtime container. */
   workstation?: WorkstationKiro;
   recordUsage: UsageRecorder;
   ledger?: RunLedger;
   memory?: RunMemory;
   gitCredential?: ((workspaceId: string, owner?: string | null) => Promise<{ username: string; password: string }>) | undefined;
   github?: (token: string) => GitHubClient;
   /** The workspace's GitLab connection, for a run that delivers to a GitLab project. */
   gitlab?: ((workspaceId: string) => Promise<GitLabClient>) | undefined;
   reviewGate?: { review(runId: string): Promise<unknown> };
   onGateError?: (error: unknown) => void;
   onUsageError?: (error: unknown) => void;
   /** Where a prompt-log write that failed is reported. The task is unaffected. */
   onExchangeLogError?: (error: unknown) => void;
   /** Where a refused session stop is reported. The cancellation still stands. */
   onCancelError?: (error: unknown) => void;
   /** The runtime's maxLifetime: a token never outlives the microVM it was minted for. */
   tokenTtlSeconds?: number;
   /** How many times a task stopped at its step limit is continued unattended. Zero turns it off. */
   maxContinuations?: number;
   onContinuationError?: (error: unknown) => void;
   clock?: () => Date;
   newId?: () => string;
   /** Writes each prompt the runtime hands a model. Absent in tests. */
   logger?: Logger;
   /**
    * How long the runtime stream may go without a frame before the run fails
    * as idle (retryable). Defaults to five minutes.
    */
   streamIdleMs?: number;
   /**
    * Which hosts recently said a personal runtime's adapter is there. One per
    * executor by default; a test passes its own to control the clock.
    */
   availabilityCache?: AvailabilityCache;
   /**
    * How long output deltas are held to be written as one: a run's log
    * otherwise rewrote `runs.output` in its own transaction once per delta.
    * Defaults to one second, and a quarter of that for a chat reply someone
    * is reading as it arrives.
    */
   outputFlushMs?: number;
}

/** Failures that say the host no longer has what its availability check reported. */
const STALE_AVAILABILITY = new Set(['RUNTIME_NOT_INSTALLED', 'AI_RUNTIME_INCOMPATIBLE']);

/**
 * Hosts that recently said a personal runtime's adapter is installed, by host
 * and runtime. Every run used to start its own VM session just to ask, before
 * the task's own; a yes is now believed for ten minutes. Only a yes is kept:
 * a host that said no is asked again. In memory and bounded, oldest out first.
 */
export class AvailabilityCache {
   readonly #ttlMs: number;
   readonly #max: number;
   readonly #clock: () => number;
   readonly #until = new Map<string, number>();

   constructor(options: { ttlMs?: number; max?: number; clock?: () => number } = {}) {
      this.#ttlMs = options.ttlMs ?? 10 * 60_000;
      this.#max = Math.max(1, options.max ?? 256);
      this.#clock = options.clock ?? Date.now;
   }

   has(key: string): boolean {
      const until = this.#until.get(key);
      if (until === undefined) return false;
      if (until > this.#clock()) return true;
      this.#until.delete(key);
      return false;
   }

   remember(key: string): void {
      this.#until.delete(key);
      this.#until.set(key, this.#clock() + this.#ttlMs);
      while (this.#until.size > this.#max) {
         const oldest = this.#until.keys().next().value;
         if (oldest === undefined) break;
         this.#until.delete(oldest);
      }
   }

   forget(key: string): void {
      this.#until.delete(key);
   }
}

/** The cache key for a runtime on a host; null `target` is this workstation. */
export function availabilityKeyFor(target: RuntimeTarget | null, aiRuntimeId: string): string {
   if (!target) return JSON.stringify(['workstation', aiRuntimeId]);
   return JSON.stringify([target.id, target.driver, target.arn, target.qualifier, target.region, target.endpointUrl, aiRuntimeId]);
}

/** What finishing a run needs that only its envelope build knew; kept on the row for a resume. */
interface Resumable {
   delivery: DeliveryPlan | null;
   model: string;
   tier: Tier | null;
}

/** A run whose stream is being recorded. */
interface Consuming extends Resumable {
   usageEvents?: Set<string>;
   task: TaskRow;
   recorder: TaskRecorder;
   usage: Usage;
   target: RuntimeTarget;
   session: string;
   abort: AbortSignal;
   log: ExchangeLog | null;
   /** How many frames of the stream were recorded before this one began. */
   cursor: number;
   resumed: boolean;
   /** Aborts the in-flight runtime call when the stream goes idle. */
   onIdle?: () => void;
}

/** How often the frame count is saved while a stream flows: a crash replays at most this much. */
const CURSOR_SAVE_MS = 500;

/** How long output deltas are held to be written together, on a task run and on a chat reply. */
const OUTPUT_FLUSH_MS = 1_000;
const CHAT_OUTPUT_FLUSH_MS = 250;
/** Held output is written once it reaches this many bytes, whatever its age. */
const OUTPUT_FLUSH_BYTES = 4 * 1024;
/** At most one liveness write per this long, however many commands are beating. */
const PROGRESS_TOUCH_MS = 10_000;

/**
 * Output deltas held to be written as one.
 *
 * Writes go through one chain, so a flush the timer starts and one a later
 * frame starts land in order; a delta of another channel writes what is held
 * first. `advance` runs once per delta, after the write that carried it.
 */
export class OutputCoalescer {
   readonly #write: (channel: string, text: string) => Promise<void>;
   readonly #advance: () => Promise<void>;
   readonly #flushMs: number;
   readonly #flushBytes: number;
   #channel: string | null = null;
   #text = '';
   #bytes = 0;
   #frames = 0;
   #timer: ReturnType<typeof setTimeout> | undefined;
   #chain: Promise<void> = Promise.resolve();

   constructor(options: {
      write: (channel: string, text: string) => Promise<void>;
      advance: () => Promise<void>;
      flushMs: number;
      flushBytes?: number;
   }) {
      this.#write = options.write;
      this.#advance = options.advance;
      this.#flushMs = options.flushMs;
      this.#flushBytes = options.flushBytes ?? OUTPUT_FLUSH_BYTES;
   }

   async add(channel: string, text: string): Promise<void> {
      if (this.#channel !== null && this.#channel !== channel) await this.flush();
      this.#channel = channel;
      this.#text += text;
      this.#bytes += Buffer.byteLength(text, 'utf8');
      this.#frames += 1;
      if (this.#bytes >= this.#flushBytes || this.#flushMs <= 0) {
         await this.flush();
         return;
      }
      if (this.#timer === undefined) {
         this.#timer = setTimeout(() => {
            this.#timer = undefined;
            // A failed write surfaces on the next flush the stream awaits.
            void this.flush().catch(() => undefined);
         }, this.#flushMs);
         this.#timer.unref?.();
      }
   }

   /** Writes what is held, after everything already on its way. */
   flush(): Promise<void> {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      if (this.#frames > 0 && this.#channel !== null) {
         const channel = this.#channel;
         const text = this.#text;
         const frames = this.#frames;
         this.#channel = null;
         this.#text = '';
         this.#bytes = 0;
         this.#frames = 0;
         this.#chain = this.#chain.then(async () => {
            await this.#write(channel, text);
            for (let index = 0; index < frames; index += 1) await this.#advance();
         });
      }
      return this.#chain;
   }

   /** Stops the timer; whatever is still held is dropped. */
   close(): void {
      clearTimeout(this.#timer);
      this.#timer = undefined;
   }
}

/**
 * How long a run's runtime stream may go without a single frame before the
 * run is failed as idle. The dispatcher's lease is renewed while the executor
 * awaits the stream, so a runtime that stops responding would otherwise hold
 * its slot forever; five minutes without an event means the stream is dead.
 */
const STREAM_IDLE_MS = 5 * 60_000;

/** The runtime stream produced no frame within the idle window. */
export class StreamIdleTimeout extends Error {
   override readonly name = 'StreamIdleTimeout';
   constructor() {
      super('The runtime stream produced no event within the idle timeout.');
   }
}

/** `first`, then the rest of `rest`: a stream whose first read was taken to see whether it opened. */
async function* prepend<T>(first: IteratorResult<T>, rest: AsyncIterator<T>): AsyncGenerator<T> {
   if (first.done) return;
   yield first.value;
   while (true) {
      const next = await rest.next();
      if (next.done) return;
      yield next.value;
   }
}

const ZERO: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, costMicros: null, currency: null };

/** Kiro, Claude, Codex, Kimi, Cursor, Grok, and Qoder run in a process beside the server, so they need no AgentCore or HTTP host. */
const WORKSTATION_TARGET: RuntimeTarget = {
   id: null,
   driver: 'http',
   arn: null,
   qualifier: 'DEFAULT',
   region: null,
   endpointUrl: null,
};

function runsOnWorkstation(aiRuntimeId: string | null): boolean {
   return aiRuntimeId !== null && (WORKSTATION_RUNTIME_KEYS as readonly string[]).includes(aiRuntimeId);
}
const STREAM_ENDED: Failure = {
   code: 'RUNTIME_STREAM_ENDED',
   message: 'The runtime stopped reporting before the task finished.',
   retryable: true,
};

/**
 * A repository task that ends with no report and no change has nothing for a
 * reviewer to accept. An answer with no commit is still a result, and so is a
 * commit or a pull request opened for work an earlier run of this task already
 * pushed. Only the empty case is a fault, and it is retried once.
 */
export function emptyRepositoryRun(input: {
   repository: boolean;
   summary: string | null;
   delivery: TaskDelivery | null | undefined;
   pullRequest: number | null;
}): boolean {
   if (!input.repository) return false;
   if (input.summary !== null && input.summary.trim() !== '') return false;
   if (input.delivery?.committed) return false;
   if (input.pullRequest !== null) return false;
   return true;
}

/**
 * The dispatcher's executor, now that the loop is in the runtime.
 *
 * It claims, builds the envelope, invokes, and turns each lifecycle event
 * into the ledger write the in-process executor used to make itself. The
 * ledger stays the only writer of run state; this only reads a stream.
 */
export class RuntimeTaskExecutor implements Executor {
   readonly #o: RuntimeTaskExecutorOptions;
   readonly #ledger: RunLedger;
   readonly #memory: RunMemory;

   #hosts(): RuntimeHosts {
      return this.#o.hosts ?? singleHost(this.#o.defaultTarget);
   }

   readonly #streamIdleMs: number;
   readonly #availability: AvailabilityCache;

   constructor(options: RuntimeTaskExecutorOptions) {
      this.#o = options;
      this.#ledger = options.ledger ?? new RunLedger({ sql: options.sql });
      this.#memory = options.memory ?? nullRunMemory();
      this.#streamIdleMs = options.streamIdleMs ?? STREAM_IDLE_MS;
      this.#availability = options.availabilityCache ?? new AvailabilityCache();
   }

   /** Prepare a pull delivery without probing or invoking a compute host. */
   async prepareCompanion(runId: string) {
      const task = await loadTask(this.#o.sql, runId);
      const dispatch = task.issueId ? await this.#ledger.claimDispatch(runId) : (await this.#ledger.claimTaskDispatch(runId), null);
      const token = await mintTaskToken(this.#o.sql, {
         runId, workspaceId: task.workspaceId, agentId: task.agentId,
         scopes: task.kind === 'completion' ? [] : ['task:read', 'task:write'], ttlSeconds: this.#o.tokenTtlSeconds ?? 28_800,
      });
      return this.#o.builder.build({ task, dispatch, token, companion: true });
   }

   /** Called under the companion's row lock; metadata and the event commit together. */
   async companionEvent(sql: Sql, ledger: RunLedger, runId: string, event: LifecycleEvent, cursor: number, usage: Usage, model: string, alreadyRunning: boolean, usageEvents: Set<string>) {
      const executor = new RuntimeTaskExecutor({ ...this.#o, sql, ledger });
      const task = await loadTask(sql, runId);
      async function* events() { yield event; }
      return executor.#record({
         task, recorder: ledgerRecorder(executor.#ledger, runId, alreadyRunning),
         usage, target: WORKSTATION_TARGET, session: runId, abort: new AbortController().signal,
         log: null, cursor, resumed: alreadyRunning, delivery: null, model, tier: null, usageEvents,
      }, events(), async () => {}, true);
   }

   /** Null when this process let go of the run while it was being recorded (`Detached`). */
   async execute(runId: string, signal?: AbortSignal): Promise<TaskOutcome | null> {
      const { sql } = this.#o;
      const task = await loadTask(sql, runId);
      const dispatch = task.issueId ? await this.#ledger.claimDispatch(runId) : await claimDirect(sql, runId);
      // A chat task has no issue, so it records on the row — but its output is
      // a reply someone is reading as it arrives, so the deltas go to the
      // ledger too and the conversation's stream follows them.
      const recorder: TaskRecorder = task.issueId
         ? ledgerRecorder(this.#ledger, runId)
         : directRecorder(sql, runId, this.#ledger);
      const usage: Usage = { ...ZERO };
      const abort = signal ?? new AbortController().signal;

      const onWorkstation = runsOnWorkstation(task.aiRuntimeId);
      const target =
         (await resolveTarget(sql, task.workspaceId, task.runtimeId, this.#hosts())) ??
         (onWorkstation ? WORKSTATION_TARGET : null);
      if (!target) {
         return this.#fail(task, recorder, usage, { code: 'RUNTIME_UNCONFIGURED', message: 'No agent runtime is configured for this workspace.', retryable: false });
      }
      // A personal runtime's adapter is checked on its host before the task
      // runs there. A host that said yes recently is believed (`#availability`);
      // otherwise the check runs beside the token and the envelope build rather
      // than before them, and is awaited before anything is invoked.
      let preflight: Promise<Failure | null> = Promise.resolve(null);
      let availabilityKey: string | null = null;
      if (task.aiRuntimeId && !isApiTokenRuntime(task.aiRuntimeId)) {
         const workstation = this.#o.workstation;
         const control = this.#o.transport.control;
         if (onWorkstation && !workstation) {
            return this.#fail(task, recorder, usage, {
               code: 'AI_RUNTIME_INCOMPATIBLE',
               message: 'This AI runtime runs on this workstation, and that process is not available.',
               retryable: false,
            });
         }
         if (!onWorkstation && !control) {
            return this.#fail(task, recorder, usage, {
               code: 'AI_RUNTIME_INCOMPATIBLE',
               message: 'The selected compute host cannot verify personal AI runtime adapters. Update its runtime image.',
               retryable: false,
            });
         }
         const key = availabilityKeyFor(onWorkstation ? null : target, task.aiRuntimeId);
         availabilityKey = key;
         if (!this.#availability.has(key)) {
            const aiRuntimeId = task.aiRuntimeId;
            preflight = (async (): Promise<Failure | null> => {
               let checked: RuntimeControlResponse;
               try {
                  const request = {
                     runtimeSessionId: runtimeSessionIdFor(`adapter-preflight:${runId}`),
                     operation: 'availability' as const,
                     runtimeId: aiRuntimeId,
                     credential: null,
                  };
                  checked = onWorkstation && workstation
                     ? await workstation.control(request, abort)
                     : await control!({
                          target,
                          request,
                          signal: abort,
                       });
               } catch (error) {
                  return {
                     code: 'AI_RUNTIME_UNAVAILABLE',
                     message: error instanceof Error ? error.message : 'The selected runtime host could not be verified.',
                     retryable: true,
                  };
               }
               const availability = 'error' in checked ? null : checked.availability;
               if (
                  'error' in checked ||
                  !availability?.available ||
                  availability.protocolVersion !== AI_RUNTIME_ADAPTER_PROTOCOL_VERSION ||
                  availability.principalIsolation === 'shared_process'
               ) {
                  return {
                     code: 'AI_RUNTIME_INCOMPATIBLE',
                     message:
                        ('error' in checked ? checked.error.message : availability?.reason) ??
                        'The selected compute host does not provide the required isolated AI runtime adapter protocol.',
                     retryable: false,
                  };
               }
               this.#availability.remember(key);
               return null;
            })();
         }
      }

      let envelopeSession = '';
      let log: ExchangeLog | null = null;
      let detached = false;
      try {
         const token = await mintTaskToken(sql, {
            runId, workspaceId: task.workspaceId, agentId: task.agentId,
            scopes: task.kind === 'completion' ? [] : ['task:read', 'task:write'],
            ttlSeconds: this.#o.tokenTtlSeconds ?? 28_800,
         });
         let built: Awaited<ReturnType<EnvelopeBuilder['build']>>;
         try {
            built = await this.#o.builder.build({ task, dispatch: task.issueId ? (dispatch as Dispatch) : null, token });
         } catch (error) {
            // The host's answer comes first, as it did when it was asked first.
            const refused = await preflight;
            if (refused) return await this.#fail(task, recorder, usage, refused);
            return await this.#fail(
               task,
               recorder,
               usage,
               error instanceof AiRuntimeEnvelopeError
                  ? { code: error.code, message: error.message, retryable: error.retryable }
                  : {
                       code: 'TASK_PREPARATION_FAILED',
                       message: error instanceof Error ? error.message : String(error),
                       retryable: false,
                    }
            );
         }
         const refused = await preflight;
         if (refused) return await this.#fail(task, recorder, usage, refused);
         const { envelope, delivery, model, tier } = built;
         envelopeSession = envelope.runtimeSessionId;
         const resumable: Resumable = { delivery, model, tier: tier ?? null };
         await sql`
            UPDATE runs
               SET runtime_session_id = ${envelope.runtimeSessionId}, runtime_cursor = 0,
                   runtime_resume = ${task.kind === 'agent' ? sql.json(resumable as never) : null}
             WHERE id = ${runId}`;
         // Kept for the Logs page: what was sent to the runtime and what came
         // back. A completion keeps its whole exchange. An agent run keeps the
         // envelope — the system prompt, instructions, transcript and tools its
         // model starts from — and the shape of its stream, not the thousands
         // of text deltas its own run log already holds (`agentLogEvent`).
         log = exchangeLog(
            sql,
            { runId, workspaceId: task.workspaceId, envelope },
            {
               ...(this.#o.clock ? { clock: this.#o.clock } : {}),
               ...(this.#o.onExchangeLogError ? { onError: this.#o.onExchangeLogError } : {}),
               ...(task.kind === 'completion' ? {} : { keep: agentLogEvent }),
            }
         );

         // The idle timeout gets its own controller so it can abort the runtime
         // call without looking like a dispatcher detach or a cancellation.
         const idle = new AbortController();
         const streamSignal = AbortSignal.any([abort, idle.signal]);
         const stream =
            onWorkstation && this.#o.workstation
               ? this.#o.workstation.invoke(envelope, streamSignal)
               : this.#o.transport.invoke({ target, envelope, signal: streamSignal, observe: log?.observer });
         const outcome = await this.#consume(
            { task, recorder, usage, target, session: envelopeSession, abort, log, cursor: 0, resumed: false, onIdle: () => idle.abort(new StreamIdleTimeout()), ...resumable },
            stream
         );
         if (outcome === null) detached = true;
         // A host that said the adapter was there and then could not find it
         // is asked again next time, not believed for the rest of the TTL.
         if (availabilityKey && outcome?.failure && STALE_AVAILABILITY.has(outcome.failure.code)) {
            this.#availability.forget(availabilityKey);
         }
         return outcome;
      } catch (error) {
         if (isDetached(abort)) {
            detached = true;
            return null;
         }
         if (error instanceof StreamIdleTimeout) {
            return await this.#fail(task, recorder, usage, { code: 'STREAM_IDLE_TIMEOUT', message: error.message, retryable: true });
         }
         if (abort.aborted) return await this.#cancel(task, recorder, usage, target, envelopeSession);
         if (error instanceof RuntimeMisconfigured) {
            log?.failed(error.message);
            return await this.#fail(task, recorder, usage, { code: 'RUNTIME_MISCONFIGURED', message: error.message, retryable: false });
         }
         if (error instanceof RuntimeUnavailable) {
            log?.failed(error.message);
            return await this.#fail(task, recorder, usage, { code: 'RUNTIME_UNAVAILABLE', message: error.message, retryable: true });
         }
         if (error instanceof LifecycleStreamError) {
            log?.failed(error.message);
            return await this.#fail(task, recorder, usage, { code: 'RUNTIME_PROTOCOL', message: error.message, retryable: true });
         }
         throw error;
      } finally {
         // A completion's session is its own and nothing reuses it, so it is
         // ended here rather than left idle on AgentCore until the idle
         // timeout reaps it: an idle session still bills its memory. A
         // cancelled one was stopped by #cancel already.
         if (task.kind === 'completion' && envelopeSession && !abort.aborted && !onWorkstation) {
            await this.#o.transport
               .stop({ target, runtimeSessionId: envelopeSession })
               .catch((error: unknown) => this.#o.onCancelError?.(error));
         }
         // A run let go of keeps its token: the runtime is still working on it
         // and calls Berry's tools with it until a process resumes the run.
         if (!detached) await revokeTaskTokens(sql, runId).catch(() => undefined);
         await log?.flush();
      }
   }

   /**
    * Collects a run another process left mid-stream: the frames after the
    * ones it recorded, from the runtime still working on it, recorded as that
    * process would have. Null when the run cannot be resumed — not an agent
    * run, not running, or no longer held by its runtime — and nothing was
    * recorded; the dispatcher then abandons it as before.
    */
   async resume(runId: string, signal: AbortSignal): Promise<TaskOutcome | null> {
      const { sql, transport } = this.#o;
      const [row] = await sql<Array<{ status: string; kind: string; runtime_session_id: string | null; runtime_cursor: number; runtime_resume: Resumable | null }>>`
         SELECT status, kind, runtime_session_id, runtime_cursor, runtime_resume FROM runs WHERE id = ${runId}`;
      if (!row || row.status !== 'running' || row.kind !== 'agent' || !row.runtime_session_id || !row.runtime_resume) return null;
      const task = await loadTask(sql, runId);
      // A workstation run's process outlives the server that started it
      // (workstation-runs.ts): this server follows its events from the cursor.
      const workstation = runsOnWorkstation(task.aiRuntimeId) ? this.#o.workstation : undefined;
      if (runsOnWorkstation(task.aiRuntimeId) && !workstation) return null;
      if (!workstation && !transport.resume) return null;
      const target = workstation
         ? ((await resolveTarget(sql, task.workspaceId, task.runtimeId, this.#hosts())) ?? WORKSTATION_TARGET)
         : await resolveTarget(sql, task.workspaceId, task.runtimeId, this.#hosts());
      if (!target) return null;
      const session = row.runtime_session_id;
      const recorder: TaskRecorder = task.issueId ? ledgerRecorder(this.#ledger, runId, true) : directRecorder(sql, runId, this.#ledger);
      const usage: Usage = { ...ZERO };
      const idle = new AbortController();
      const resumeSignal = AbortSignal.any([signal, idle.signal]);
      const stream = (
         workstation
            ? workstation.resume(runId, row.runtime_cursor, resumeSignal)
            : transport.resume!({ target, runtimeSessionId: session, runId, after: row.runtime_cursor, signal: resumeSignal })
      )[Symbol.asyncIterator]();
      let first: IteratorResult<LifecycleEvent>;
      try {
         first = await stream.next();
      } catch (error) {
         if (error instanceof RunNotResumable) return null;
         throw error;
      }
      let detached = false;
      try {
         const outcome = await this.#consume(
            { task, recorder, usage, target, session, abort: signal, log: null, cursor: row.runtime_cursor, resumed: true, onIdle: () => idle.abort(new StreamIdleTimeout()), ...row.runtime_resume },
            prepend(first, stream)
         );
         if (outcome === null) detached = true;
         return outcome;
      } catch (error) {
         if (isDetached(signal)) {
            detached = true;
            return null;
         }
         if (error instanceof StreamIdleTimeout) {
            return await this.#fail(task, recorder, usage, { code: 'STREAM_IDLE_TIMEOUT', message: error.message, retryable: true });
         }
         if (signal.aborted) return await this.#cancel(task, recorder, usage, target, session);
         if (error instanceof RuntimeMisconfigured) {
            return await this.#fail(task, recorder, usage, { code: 'RUNTIME_MISCONFIGURED', message: error.message, retryable: false });
         }
         if (error instanceof RuntimeUnavailable) {
            return await this.#fail(task, recorder, usage, { code: 'RUNTIME_UNAVAILABLE', message: error.message, retryable: true });
         }
         if (error instanceof LifecycleStreamError) {
            return await this.#fail(task, recorder, usage, { code: 'RUNTIME_PROTOCOL', message: error.message, retryable: true });
         }
         throw error;
      } finally {
         if (!detached) await revokeTaskTokens(sql, runId).catch(() => undefined);
      }
   }

   /**
    * Records a run's lifecycle stream: each frame as the ledger write it
    * stands for, until a terminal frame ends the run. Counts the frames and
    * saves the count, so a process that resumes the run asks for what comes
    * after. Null when this process let go of the run (`Detached`).
    */
   async #consume(run: Consuming, events: AsyncIterable<LifecycleEvent>): Promise<TaskOutcome | null> {
      const { sql } = this.#o;
      const { abort } = run;
      const runId = run.task.runId;
      let cursor = run.cursor;
      let savedAt = 0;
      const save = async (force: boolean) => {
         const now = Date.now();
         if (!force && now - savedAt < CURSOR_SAVE_MS) return;
         savedAt = now;
         await sql`UPDATE runs SET runtime_cursor = ${cursor} WHERE id = ${runId}`.catch(() => undefined);
      };
      try {
         return await this.#record(run, this.#idleGuard(events, this.#streamIdleMs), async () => {
            cursor += 1;
            // The first frame at once, so a resume never replays the start.
            await save(cursor === 1);
         });
      } catch (error) {
         if (error instanceof StreamIdleTimeout) {
            // Free the runtime call too, not just the run.
            run.onIdle?.();
            throw error;
         }
         if (!isDetached(abort)) throw error;
      }
      await save(true);
      return null;
   }

   /**
    * The stream, with a deadline on every frame: a runtime that stops
    * responding fails the run instead of holding its slot until the lease
    * runs out — which the heartbeat keeps renewing, so without this the run
    * would never time out at all.
    */
   async *#idleGuard(
      events: AsyncIterable<LifecycleEvent>,
      idleMs: number
   ): AsyncGenerator<LifecycleEvent> {
      const iterator = events[Symbol.asyncIterator]();
      while (true) {
         let timer: ReturnType<typeof setTimeout> | undefined;
         try {
            const next = await Promise.race([
               iterator.next(),
               new Promise<IteratorResult<LifecycleEvent>>((_, reject) => {
                  timer = setTimeout(() => reject(new StreamIdleTimeout()), idleMs);
               }),
            ]);
            if (next.done) return;
            yield next.value;
         } finally {
            clearTimeout(timer);
         }
      }
   }

   /**
    * The frames, recorded in order; `advance` after each one that does not end
    * the run, once what it carried is written.
    *
    * Output deltas are held briefly and written as one (`#outputFlushMs`, or
    * 4 KiB): each delta was its own transaction rewriting `runs.output`. Any
    * other frame writes what is held first, so the log keeps its order, and
    * the cursor only counts a delta once it is written, so a resume never
    * skips text that was held when the process went.
    */
   async #record(run: Consuming, events: AsyncIterable<LifecycleEvent>, advance: () => Promise<void>, partial = false): Promise<TaskOutcome | null> {
      const { sql } = this.#o;
      const { task, recorder, usage, target, abort, log, delivery, model, tier } = run;
      const runId = task.runId;
      let verified: Extract<TaskMessage, { kind: 'verified' }> | null = null;
      const usageEvents = run.usageEvents ?? new Set<string>();
      let frame = run.cursor;
      const output = new OutputCoalescer({
         write: (channel, text) => recorder.message({ kind: 'output', channel, text }),
         advance,
         flushMs: this.#o.outputFlushMs ?? (task.issueId ? OUTPUT_FLUSH_MS : CHAT_OUTPUT_FLUSH_MS),
      });
      let touchedAt = 0;
      try {
         for await (const received of events) {
            // Postgres stores no NUL; a command's output may carry one.
            const event = withoutNul(received);
            if (event.type === 'task.progress') {
               // Liveness, not a frame: no cursor, no log, no event. The idle
               // guard already saw it; the sweep reads `last_event_at`.
               const now = Date.now();
               if (now - touchedAt >= PROGRESS_TOUCH_MS) {
                  touchedAt = now;
                  await this.#ledger.appendProgress(runId).catch(() => undefined);
               }
               continue;
            }
            log?.event(event);
            if (abort.aborted) break;
            const frameIndex = frame++;
            if (event.type === 'task.message' && event.message.kind === 'output') {
               await output.add(event.message.channel, event.message.text);
               continue;
            }
            await output.flush();
            if (event.type === 'task.started') {
               // A resumed run started long ago; only a fresh one is moved to running.
               if (!run.resumed) await recorder.started();
            } else if (event.type === 'task.prompt') {
               this.#o.logger?.info('runtime prompt', { runId, role: event.prompt.role, prompt: event.prompt.text });
            } else if (event.type === 'task.message') {
               if (event.message.kind === 'verified') verified = event.message;
               await recorder.message(event.message);
            } else if (event.type === 'task.usage') {
               const eventId = usageEventIdentity(event.usage.eventId, run.session, frameIndex);
               if (!usageEvents.has(eventId)) {
                  usageEvents.add(eventId);
                  usage.inputTokens += event.usage.inputTokens;
                  usage.outputTokens += event.usage.outputTokens;
                  usage.totalTokens = usage.inputTokens + usage.outputTokens;
                  await this.#o
                     .recordUsage(sql, {
                        runId, workspaceId: task.workspaceId, agentId: task.agentId,
                        eventId,
                        ...(target.id ? { runtimeId: target.id } : {}),
                        model: event.usage.model || model,
                        inputTokens: event.usage.inputTokens, outputTokens: event.usage.outputTokens,
                        cacheReadTokens: event.usage.cacheReadTokens, cacheWriteTokens: event.usage.cacheWriteTokens,
                        ...(event.usage.reportedCostMicros === undefined ? {} : { reportedCostMicros: event.usage.reportedCostMicros }),
                        ...(tier ? { tier } : {}),
                        ...(event.usage.fellBack ? { fellBack: true } : {}),
                     })
                     .catch((error: unknown) => {
                        this.#o.onUsageError?.(error);
                        throw new RuntimeUnavailable('Usage could not be recorded; execution accounting is incomplete');
                     });
               }
            } else if (event.type === 'task.failed') {
               const reported = {
                  code: event.failure.code,
                  message: event.failure.message,
                  retryable: event.failure.retryable,
                  ...(event.failure.summary ? { summary: event.failure.summary } : {}),
               };
               const failure =
                  event.delivery && delivery
                     ? await this.#checkpoint(task, delivery, event.delivery, reported)
                     : reported;
               return await this.#fail(task, recorder, usage, failure);
            } else if (event.type === 'task.completed') {
               return await this.#succeed(task, recorder, usage, event.result, delivery, verified);
            }
            await advance();
         }
         await output.flush();
      } catch (error) {
         // What was held is still the run's: written before the error ends it,
         // when it can be. The error, not a failed write, is what is reported.
         await output.flush().catch(() => undefined);
         throw error;
      } finally {
         output.close();
      }
      if (partial) return null;
      if (isDetached(abort)) throw abort.reason;
      if (abort.aborted) return await this.#cancel(task, recorder, usage, target, run.session);
      return await this.#fail(task, recorder, usage, STREAM_ENDED);
   }

   async #succeed(
      task: TaskRow,
      recorder: TaskRecorder,
      usage: Usage,
      result: TaskResult,
      plan: Awaited<ReturnType<EnvelopeBuilder['build']>>['delivery'],
      verified: Extract<TaskMessage, { kind: 'verified' }> | null
   ): Promise<TaskOutcome> {
      const summary = result.text === '' ? null : result.text;
      if (plan && result.delivery) {
         try {
            const github = await this.#host(task, plan);
            if (result.delivery.candidate) {
               if (!github) throw new Error('Trusted repository delivery is not configured');
               // Hold the (possibly handoff-rewritten) delivery in a non-null
               // local: reassigning `result` below otherwise widens
               // `result.delivery` back to nullable and loses the narrowing.
               let delivery = result.delivery;
               if (task.kind === 'agent' && summary) {
                  const document = isHandoffDocument(summary)
                     ? summary.endsWith('\n') ? summary : `${summary}\n`
                     : await this.#handoffText(task, summary, plan, delivery, null);
                  if (document && delivery.candidate) {
                     delivery = { ...delivery, candidate: withHandoffFile(delivery.candidate, document) };
                     result = { ...result, delivery };
                  }
               }
               delivery = await publishTrustedDelivery(this.#o.sql, task.runId, github, delivery);
               result = { ...result, delivery };
            } else {
               const [snapshot] = await this.#o.sql`SELECT run_id FROM run_repository_snapshots WHERE run_id = ${task.runId}`;
               if (snapshot) throw new Error('Runtime did not return a delivery candidate; update the runtime image');
            }
            if (!result.delivery) throw new Error('Delivery did not return a result');
            await recordDelivery({
               sql: this.#o.sql,
               ledger: this.#ledger,
               github,
               runId: task.runId,
               plan,
               delivery: result.delivery,
               summary,
               verified,
            });
         } catch (error) {
            return this.#fail(task, recorder, usage, {
               code: 'DELIVERY_FAILED',
               message: `Repository delivery could not finish: ${error instanceof Error ? error.message : String(error)}`,
               // A missing repository stays failed. A git-data 404 is also how
               // GitHub reports a token that cannot write workflow files, and
               // that one is fixed by reconnecting, so it is tried once more.
               retryable: gitWriteInvisible(error),
            });
         }
      }
      const [opened] = plan
         ? await this.#o.sql<Array<{ pull_request_number: number | null }>>`
              SELECT pull_request_number FROM runs WHERE id = ${task.runId}`
         : [];
      if (
         emptyRepositoryRun({
            repository: Boolean(plan),
            summary,
            delivery: result.delivery,
            pullRequest: opened?.pull_request_number ?? null,
         })
      ) {
         return this.#fail(task, recorder, usage, {
            code: 'EMPTY_RUN',
            message: 'The run finished without a report and without changing the repository.',
            retryable: true,
         });
      }
      // Persist before publishing success. The worker only admits succeeded parents.
      if (task.kind === 'agent' && task.issueId && this.#o.reviewGate) await scheduleReview(this.#o.sql, task.runId);
      await recorder.succeeded({ summary, usage, result });
      if (task.kind === 'agent' && task.issueId) {
         if (summary) {
            await this.#memory.record({ agentId: task.agentId, issueId: task.issueId, role: 'ASSISTANT', text: summary, runId: task.runId });
            const occurredAt = (this.#o.clock ?? (() => new Date()))().toISOString();
            await postRunResult(this.#o.sql, {
               issueId: task.issueId, agentId: task.agentId, text: result.text, cut: result.truncated,
               occurredAt, newId: this.#o.newId ?? randomUUID,
               runId: task.runId,
            }).catch(() => null);
         }
      }
      return { runId: task.runId, status: 'succeeded', summary, usage, result };
   }

   /**
    * The client a run's delivery goes through: GitHub's, with a token minted
    * for the account that holds the repository, or the workspace's GitLab
    * connection. Null when the host is not configured here.
    */
   async #host(
      task: TaskRow,
      plan: NonNullable<Awaited<ReturnType<EnvelopeBuilder['build']>>['delivery']>
   ): Promise<(CandidatePublisher & DeliveryHost) | null> {
      if (plan.provider === 'gitlab') return this.#o.gitlab ? await this.#o.gitlab(task.workspaceId) : null;
      const credential = this.#o.gitCredential
         ? await this.#o.gitCredential(task.workspaceId, parseRepository(plan.fullName).owner)
         : null;
      return credential && this.#o.github ? this.#o.github(credential.password) : null;
   }

   /** The handoff file for this run, or null when the task cannot be named. */
   async #handoffText(
      task: TaskRow,
      summary: string,
      plan: Awaited<ReturnType<EnvelopeBuilder['build']>>['delivery'],
      delivery: TaskResult['delivery'] | null | undefined,
      pullRequest: number | null
   ): Promise<string | null> {
      if (!task.issueId) return null;
      const [issue] = await this.#o.sql<Array<{ identifier: string; title: string }>>`
         SELECT berry_issue_identifier(board.workspace_id, issue.number) AS identifier, issue.title
           FROM issues AS issue
           JOIN boards AS board ON board.id = issue.board_id
          WHERE issue.id = ${task.issueId}`;
      if (!issue) return null;
      const written = (delivery?.candidate ?? [])
         .filter((file) => file.path !== 'HANDOFF.md' && !file.path.startsWith('.handoffs/') && file.content !== null)
         .map((file) => file.path);
      return handoffDocument({
         identifier: issue.identifier,
         title: issue.title,
         summary,
         files: written.length > 0 ? written : (delivery?.files ?? []).filter((file) => file !== 'HANDOFF.md' && !file.startsWith('.handoffs/')),
         repository: plan?.fullName ?? null,
         branch: delivery?.branch ?? plan?.branch ?? null,
         commit: delivery?.commit ?? null,
         pullRequest,
      });
   }

   /**
    * Publishes the work a failed run had done — a run stopped at its step or
    * output limit — to the task's branch, and says where it went.
    *
    * The same trusted path as a finished run, with one difference: no pull
    * request. Unfinished work is kept, not proposed. The next run on the task
    * starts from the branch head (see the repository snapshot), so it carries
    * on instead of starting over. Must run before the run is marked failed:
    * publication is only allowed while the run is still running.
    */
   async #checkpoint(
      task: TaskRow,
      plan: NonNullable<Awaited<ReturnType<EnvelopeBuilder['build']>>['delivery']>,
      candidate: TaskDelivery,
      failure: Failure
   ): Promise<Failure> {
      try {
         const github = await this.#host(task, plan);
         if (!github) throw new Error('repository delivery is not configured');
         const published = await publishTrustedDelivery(this.#o.sql, task.runId, github, candidate);
         if (!published.committed || !published.commit) {
            return { ...failure, message: `${failure.message} It had not changed any files yet.` };
         }
         await recordDelivery({
            sql: this.#o.sql,
            ledger: this.#ledger,
            github: null,
            runId: task.runId,
            plan: { ...plan, mayOpenPullRequest: false },
            delivery: published,
            summary: null,
            verified: null,
         });
         const count = published.filesChanged;
         return {
            ...failure,
            message:
               `${failure.message} Its work so far is saved on branch ${plan.branch} ` +
               `(${count} file${count === 1 ? '' : 's'}, commit ${published.commit.slice(0, 7)}); ` +
               'running the task again continues from there.',
         };
      } catch (error) {
         return {
            ...failure,
            message: `${failure.message} Its repository work could not be saved: ${error instanceof Error ? error.message : String(error)}`,
         };
      }
   }

   async #fail(task: TaskRow, recorder: TaskRecorder, usage: Usage, failure: Failure): Promise<TaskOutcome> {
      await recorder.failed({ failure, usage });
      // After the run is recorded as ended, because a task admits one run at a
      // time; before the comment, so the comment can say what happens next.
      const next = await this.#continue(task, failure);
      const retry = await this.#retry(task, failure);
      if (next?.continued) {
         // Paused, not failed: the reason every view of the run shows says so.
         // The task's activity feed does not. A limit stop is a fresh run, and
         // the summary travels in that run's instructions.
         await this.#o.sql`UPDATE runs SET failure_message = ${continuedMessage(next)} WHERE id = ${task.runId}`.catch(() => null);
      }
      if (task.kind === 'agent' && task.issueId && failure.code !== LIMIT_CODE) {
         // A retryable failure used to post nothing, which left a task back in
         // To do with no word of why. It is reported like any other now, with
         // what Berry did about it. A step-limit stop is the exception: it
         // summarizes and starts a fresh run, and that is not a comment.
         await postRunResult(this.#o.sql, {
            issueId: task.issueId, agentId: task.agentId, runId: task.runId,
            text: `This run failed (${failure.code}). ${failure.message}${retry ? retryNote(retry) : ''}${holdsTask(failure) ? HELD_NOTE : ''}`,
            cut: false,
            occurredAt: new Date().toISOString(),
         }).catch(() => null);
         await this.#memory.record({
            agentId: task.agentId, issueId: task.issueId, role: 'ASSISTANT',
            text: `An earlier run failed with ${failure.code}: ${failure.message}`, runId: task.runId,
         });
      }
      return { runId: task.runId, status: 'failed', summary: null, usage, failure };
   }

   /**
    * Queues the next segment of a task that was stopped at its limit while it
    * was still getting somewhere. Never fails the failure: a continuation that
    * cannot be queued leaves the run exactly as it was, for a person to rerun.
    */
   async #continue(task: TaskRow, failure: Failure): Promise<ContinuationOutcome | null> {
      if (failure.code !== LIMIT_CODE || !task.issueId) return null;
      try {
         return await continueAfterLimit(this.#o.sql, {
            runId: task.runId,
            ...(failure.summary ? { summary: failure.summary } : {}),
            ...(this.#o.maxContinuations === undefined ? {} : { maxContinuations: this.#o.maxContinuations }),
         });
      } catch (error) {
         this.#o.onContinuationError?.(error);
         return null;
      }
   }

   /** Queues the task once more after a fault outside it; never fails the failure. */
   async #retry(task: TaskRow, failure: Failure): Promise<RetryOutcome | null> {
      if (!failure.retryable || !task.issueId || task.kind !== 'agent') return null;
      try {
         return await retryAfterFault(this.#o.sql, { runId: task.runId });
      } catch (error) {
         this.#o.onContinuationError?.(error);
         return null;
      }
   }

   async #cancel(task: TaskRow, recorder: TaskRecorder, usage: Usage, target: RuntimeTarget, session: string): Promise<TaskOutcome> {
      // StopRuntimeSession ends a session later runs may have reused; the
      // cold path restores it from the transcript (spec 2.2a).
      //
      // A stop that fails must not strand the run. The HTTP transport throws on
      // a refused, mismatched or unreachable endpoint, and letting that
      // propagate would leave the row `running` behind a lease nobody renews —
      // so a cancellation someone asked for would reappear as an abandoned
      // retryable failure a sweep later. The session is the runtime's to reap;
      // the run's own ending is ours, and it is recorded either way.
      if (session && !runsOnWorkstation(task.aiRuntimeId)) {
         await this.#o.transport
            .stop({ target, runtimeSessionId: session })
            .catch((error: unknown) => this.#o.onCancelError?.(error));
      }
      // A workstation run may be a process another server started; the
      // stream's own stop reaches only one this server follows.
      if (runsOnWorkstation(task.aiRuntimeId)) {
         await this.#o.workstation?.stop(task.runId).catch((error: unknown) => this.#o.onCancelError?.(error));
      }
      await recorder.cancelled(usage);
      return { runId: task.runId, status: 'cancelled', summary: null, usage };
   }
}

/** The claim for a task with no issue: the same one-shot transition the ledger makes. */
async function claimDirect(sql: Sql, runId: string): Promise<null> {
   const rows = await sql`
      UPDATE runs SET dispatch_state = 'dispatching', dispatch_version = dispatch_version + 1,
             dispatch_attempted_at = now(), updated_at = now()
       WHERE id = ${runId} AND status = 'queued' AND dispatch_state = 'pending'
       RETURNING id`;
   if (rows.length === 0) throw new Error(`run ${runId} is not claimable`);
   return null;
}

/**
 * The target a task runs on: its runtime row's, else the default host. A
 * platform row stands for one of the deployment's hosts; one whose host is not
 * configured here runs on the default instead of not at all.
 */
export async function resolveTarget(
   sql: Sql,
   workspaceId: string,
   runtimeId: string | null,
   hosts: RuntimeHosts
): Promise<RuntimeTarget | null> {
   const fallback = hosts.default;
   if (!runtimeId) return fallback;
   // `agents.runtime_id` is a plain FK; a runtime of another workspace is never used.
   const [row] = await sql`
      SELECT id, kind, driver, arn, qualifier, region, endpoint_url, status FROM agent_runtimes
       WHERE id = ${runtimeId} AND workspace_id = ${workspaceId}`;
   if (!row || row.status === 'disabled') return fallback;
   // A platform row names no target of its own: it is that host as configured.
   if (row.kind === 'platform') {
      const host = hostFor(hosts, row.driver as RuntimeTarget['driver']) ?? fallback;
      return host ? { ...host, id: row.id as string } : null;
   }
   if (!row.arn && !row.endpoint_url) return fallback ? { ...fallback, id: row.id as string } : null;
   return {
      id: row.id as string,
      driver: row.driver as RuntimeTarget['driver'],
      arn: (row.arn as string | null) ?? null,
      qualifier: (row.qualifier as string | null) ?? 'DEFAULT',
      region: (row.region as string | null) ?? null,
      endpointUrl: (row.endpoint_url as string | null) ?? null,
   };
}
