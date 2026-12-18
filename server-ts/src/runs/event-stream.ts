import type { Sql } from '../db/pool.ts';
import { goJSON } from '../http/app.ts';
import type { RunRepository } from './repository.ts';

/**
 * One run's events, followed over SSE.
 *
 * Replayed from `run_events` rather than subscribed to, for the same reason the
 * workspace stream is: the rows are the record, so a reader that missed a
 * second gets the second rather than a gap. Two mounts serve this — a run under
 * its task, and a chat task under its conversation — and they differ only in
 * how they authorize, so the pump itself lives here.
 */

/** One page of events per read; a long log arrives in order rather than at once. */
const PAGE = 200;
/**
 * Tighter than the workspace stream's 500ms, because this one is read while a
 * person waits on the words. The runtime already coalesces prose into roughly
 * quarter-second deltas, so a slower poll would simply add to that wait; the
 * query behind it is an indexed `sequence >` on one run.
 *
 * Only when nothing wakes the stream: with `listenForRunEvents` running, a
 * stream reads the moment its run's events commit, and polls only as the net
 * for a notification lost to a reconnect.
 */
const POLL_MS = 120;
const FALLBACK_POLL_MS = 1_000;

/**
 * Wakes run streams when their run's events commit (`berry_run_event`,
 * migration 267). One shared listener connection for the process; each
 * notification fans out in process to the streams following that run.
 */
export class RunEventWakeups {
   readonly #followers = new Map<string, Set<Follower>>();
   #listening = false;

   /** True while a listener feeds this; streams then poll only as a fallback. */
   get listening(): boolean {
      return this.#listening;
   }

   setListening(value: boolean): void {
      this.#listening = value;
   }

   /** Called with a notification's payload: the run whose events just committed. */
   wake(runId: string): void {
      for (const follower of this.#followers.get(runId) ?? []) follower.wake();
   }

   /** Every stream reads now: after a reconnect, when notifications may have been lost. */
   wakeAll(): void {
      for (const set of this.#followers.values()) for (const follower of set) follower.wake();
   }

   follow(runId: string): Follower {
      const follower = new Follower(() => {
         const set = this.#followers.get(runId);
         set?.delete(follower);
         if (set?.size === 0) this.#followers.delete(runId);
      });
      let set = this.#followers.get(runId);
      if (!set) {
         set = new Set();
         this.#followers.set(runId, set);
      }
      set.add(follower);
      return follower;
   }
}

/**
 * One stream's place in line for wake-ups. Registered for the whole stream,
 * so a notification that lands while the stream is reading is not lost: the
 * next wait returns at once.
 */
class Follower {
   readonly #leave: () => void;
   #woken = false;
   #resolve: (() => void) | null = null;

   constructor(leave: () => void) {
      this.#leave = leave;
   }

   wake(): void {
      this.#woken = true;
      this.#resolve?.();
   }

   /** Until woken, the timeout, or the signal; whichever is first. */
   wait(ms: number, signal: AbortSignal): Promise<void> {
      if (this.#woken || signal.aborted) {
         this.#woken = false;
         return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
         const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            this.#resolve = null;
            this.#woken = false;
            resolve();
         };
         const timer = setTimeout(finish, ms);
         timer.unref?.();
         signal.addEventListener('abort', finish, { once: true });
         this.#resolve = finish;
      });
   }

   leave(): void {
      this.#leave();
   }
}

/** The process's wake-ups; `listenForRunEvents` feeds them. */
export const runEventWakeups = new RunEventWakeups();

/**
 * Starts the shared listener. Returns how to stop it. Without LISTEN (an
 * embedded database that has none) or on an error, streams keep polling at
 * their full rate and nothing else changes.
 */
export async function listenForRunEvents(
   sql: Sql,
   options: { wakeups?: RunEventWakeups; onError?: (error: unknown) => void } = {}
): Promise<() => Promise<void>> {
   const wakeups = options.wakeups ?? runEventWakeups;
   const listen = (sql as { listen?: Sql['listen'] }).listen;
   if (typeof listen !== 'function') return async () => undefined;
   try {
      const subscription = await listen.call(
         sql,
         'berry_run_event',
         (payload: string) => wakeups.wake(payload),
         // A reconnect may have dropped notifications: wake every stream once.
         () => {
            wakeups.setListening(true);
            wakeups.wakeAll();
         }
      );
      wakeups.setListening(true);
      return async () => {
         wakeups.setListening(false);
         await subscription.unlisten().catch(() => undefined);
      };
   } catch (error) {
      options.onError?.(error);
      return async () => undefined;
   }
}
const HEARTBEAT_MS = 10_000;
/**
 * A ceiling on one connection, so a run that never reaches a terminal event — a
 * dispatcher that died mid-task — cannot hold a stream open forever. The client
 * reconnects with its cursor and loses nothing.
 */
const MAX_MS = 30 * 60 * 1000;

const TERMINAL_EVENTS = new Set(['run.completed', 'run.failed', 'run.cancelled']);

/** The headers a followed run stream answers with. */
export const RUN_STREAM_HEADERS: Readonly<Record<string, string>> = {
   'Content-Type': 'text/event-stream; charset=utf-8',
   'Cache-Control': 'no-cache, no-transform',
   Connection: 'keep-alive',
   // Nginx buffers a body by default, which turns a live stream into one long
   // silence followed by everything at once.
   'X-Accel-Buffering': 'no',
};

/** Whether the caller asked for a stream rather than a page. */
export function wantsEventStream(accept: string | undefined): boolean {
   return (accept ?? '').toLowerCase().includes('text/event-stream');
}

/**
 * The cursor a reader resumes from: a sequence, exclusive.
 *
 * A sequence rather than an event id, because `RunRepository.events` pages on
 * `sequence > after`. Anything unparseable is treated as no cursor, which
 * replays the run from its start — the safe direction, since a stream that
 * silently skipped ahead would drop the very text it exists to deliver.
 */
export function streamCursor(after: string | null, lastEventId: string | undefined): number | null {
   const raw = (after ?? lastEventId ?? '').trim();
   if (raw === '' || !/^\d+$/.test(raw)) return null;
   const parsed = Number(raw);
   return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Follows one run's events until it ends, the client leaves, or the ceiling.
 *
 * `id` on each frame is the event's sequence, which is what a reconnecting
 * client sends back as `Last-Event-ID`, and `event` is the type so a listener
 * can switch without parsing every payload.
 */
export async function followRunEvents(options: {
   controller: ReadableStreamDefaultController<Uint8Array>;
   runs: Pick<RunRepository, 'events'>;
   runId: string;
   after: number | null;
   signal: AbortSignal;
   /** Where commits of this run's events are announced; the process's own by default. */
   wakeups?: RunEventWakeups;
}): Promise<void> {
   const encoder = new TextEncoder();
   const wakeups = options.wakeups ?? runEventWakeups;
   const follower = wakeups.follow(options.runId);
   const started = Date.now();
   let after = options.after;
   let closed = false;

   const send = (text: string): boolean => {
      if (closed) return false;
      try {
         options.controller.enqueue(encoder.encode(text));
         return true;
      } catch {
         // The client hung up between the read and the write.
         closed = true;
         return false;
      }
   };

   /** Sends everything after the cursor. 'done' once a terminal event is out. */
   const drain = async (): Promise<'following' | 'done' | 'gone'> => {
      for (;;) {
         const found = await options.runs.events(options.runId, after, PAGE);
         for (const event of found) {
            const body = {
               id: event.id,
               type: event.type,
               occurredAt: event.occurredAt,
               boardId: event.boardId,
               issueId: event.issueId,
               runId: event.runId,
               sequence: event.sequence,
               payload: event.payload,
            };
            if (!send(`id: ${event.sequence}\nevent: ${event.type}\ndata: ${goJSON(body)}\n\n`)) {
               return 'gone';
            }
            after = event.sequence;
            // Sent first, then stop: the reader needs to see how the run ended.
            if (TERMINAL_EVENTS.has(event.type)) return 'done';
         }
         // A short page means the log is drained; a full one means there is more
         // behind it, and stopping here would strand the rest.
         if (found.length < PAGE) return 'following';
      }
   };

   try {
      // Tells the browser how long to wait before reconnecting.
      if (!send('retry: 3000\n\n')) return;
      let lastSent = Date.now();
      let primed = false;
      while (!options.signal.aborted && !closed) {
         const before = after;
         const outcome = await drain();
         // The backlog is in hand, including when it was empty. A comment, so
         // older clients ignore it; the console waits on it before showing an
         // empty log.
         if (!primed && outcome !== 'gone') {
            primed = true;
            if (!send(': ready\n\n')) return;
         }
         if (outcome !== 'following') break;
         if (after !== before) lastSent = Date.now();
         else if (Date.now() - lastSent >= HEARTBEAT_MS) {
            // A comment frame, so a proxy that would close an idle connection
            // sees traffic and the client learns the stream is alive.
            if (!send(': heartbeat\n\n')) break;
            lastSent = Date.now();
         }
         if (Date.now() - started >= MAX_MS) break;
         await follower.wait(wakeups.listening ? FALLBACK_POLL_MS : POLL_MS, options.signal);
      }
   } catch {
      // Any failure ends the stream. The client reconnects with its last id and
      // resumes where it stopped, which is what the cursor is for.
   } finally {
      follower.leave();
      if (!closed) {
         try {
            options.controller.close();
         } catch {
            // Already closed by the runtime when the socket went.
         }
      }
   }
}

/** The stream a mount returns once it has authorized the run. */
export function runEventStream(options: {
   runs: Pick<RunRepository, 'events'>;
   runId: string;
   after: number | null;
   signal: AbortSignal;
}): Response {
   const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
         void followRunEvents({ ...options, controller });
      },
   });
   return new Response(stream, { status: 200, headers: { ...RUN_STREAM_HEADERS } });
}

