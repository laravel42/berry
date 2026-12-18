import { DefaultModelRetryStrategy, ExponentialBackoff, ModelThrottledError } from '@strands-agents/sdk';
import type { Failure } from '../../runs/ledger.ts';
import { truncateUtf8 } from './utf8.ts';

/**
 * How a model failure is read, in one place.
 *
 * Retrying and reporting used to disagree: the single-completion client
 * retried on the AWS error name while the run path classified on a `.status`
 * field that AWS SDK v3 never sets, so a Bedrock throttle was recorded as a
 * non-retryable runtime error — the one case a retryable flag exists for.
 * One predicate now serves both.
 */

const TRANSIENT_NAMES = new Set([
   'ThrottlingException',
   'ModelTimeoutException',
   'ServiceUnavailableException',
   'InternalServerException',
   'TooManyRequestsException',
   // AbortSignal.timeout's DOMException: a direct provider call ran past its budget.
   'TimeoutError',
]);

/**
 * The HTTP status an error carries, wherever its SDK put it.
 *
 * Follows `cause`: the agent SDK wraps a provider's error in its own, and the
 * status is on the one underneath.
 */
export function httpStatus(error: unknown): number | null {
   if (typeof error !== 'object' || error === null) return null;
   const source = error as {
      $metadata?: { httpStatusCode?: unknown };
      status?: unknown;
      statusCode?: unknown;
      cause?: unknown;
   };
   const candidates = [source.$metadata?.httpStatusCode, source.status, source.statusCode];
   for (const candidate of candidates) {
      if (typeof candidate === 'number') return candidate;
   }
   return source.cause !== undefined && source.cause !== error ? httpStatus(source.cause) : null;
}

/**
 * Whether trying again could plausibly work.
 *
 * Deliberately narrow. A retryable failure invites another paid run, and an
 * agent's tools have side effects, so anything not clearly transient is final.
 * A 5xx alone is not enough: only a known transient name, a gateway status
 * (502/503/504), or a throttle (429/ModelThrottledError) retries — a bare
 * 500/InternalServerException with an unknown name is final, so it does not
 * burn paid model retries.
 */
export function isTransient(error: unknown): boolean {
   if (error instanceof ModelThrottledError) return true;
   // An error that already knows: the direct provider client (api-token-model)
   // marks a throttle, a provider 5xx, a timeout or a lost connection.
   if ((error as { transient?: unknown })?.transient === true) return true;
   const name = (error as { name?: unknown })?.name;
   if (typeof name === 'string' && TRANSIENT_NAMES.has(name)) return true;
   if (isNetworkFault(error)) return true;
   const status = httpStatus(error);
   if (status === 429 || status === 502 || status === 503 || status === 504) return true;
   // The SDK wraps a provider error; the name is on the one underneath.
   const cause = (error as { cause?: unknown })?.cause;
   return cause !== undefined && cause !== error && isTransient(cause);
}

/**
 * The connection failed, not the request: the provider never answered.
 *
 * Seen in the field as `fetch failed` and as the AWS SDK's
 * `Stream timed out because of no activity`, both recorded as final runtime
 * errors — the task dropped back to To do over a network blip. The system
 * error code is on the cause (undici puts it there); the SDK's stream timeout
 * has only its text. A model call has no side effects, so asking again is safe.
 */
const NETWORK_CODES = new Set([
   'ECONNRESET',
   'ECONNREFUSED',
   'ETIMEDOUT',
   'ENOTFOUND',
   'EAI_AGAIN',
   'EPIPE',
   'ENETUNREACH',
   'EHOSTUNREACH',
   'UND_ERR_SOCKET',
   'UND_ERR_CONNECT_TIMEOUT',
   'UND_ERR_HEADERS_TIMEOUT',
   'UND_ERR_BODY_TIMEOUT',
]);
const NETWORK_TEXT = /Stream timed out because of no activity|socket hang up|timed out while sending the response|sent nothing for \d+s|^fetch failed$/i;

function isNetworkFault(error: unknown): boolean {
   const code = (error as { code?: unknown })?.code;
   if (typeof code === 'string' && NETWORK_CODES.has(code)) return true;
   const message = (error as { message?: unknown })?.message;
   return typeof message === 'string' && NETWORK_TEXT.test(message);
}

/**
 * The provider refused to produce the output, as opposed to failing to.
 *
 * Bedrock reports its content filter as a model error whose text names the
 * policy — seen live when an agent set out to put a song's real lyrics
 * into a speech tool. It is not transient and not a bug in the run, and a
 * person can only fix it by changing what was asked, so it gets a name and
 * a message that says that.
 */
const BLOCKED = /content filter|content filtering|guardrail|blocked by/i;

export function isContentBlocked(error: unknown): boolean {
   if (typeof error === 'object' && error !== null) {
      // Bedrock/Strands signal the block structurally as well as in prose; the
      // text is only a fallback for shapes that carry neither field.
      const source = error as {
         name?: unknown;
         stopReason?: unknown;
         stop_reason?: unknown;
         'amazon-bedrock-guardrailAction'?: unknown;
      };
      const name = source.name;
      if (typeof name === 'string' && (name === 'GuardrailInterventionError' || /guardrail/i.test(name))) return true;
      const stop = source.stopReason ?? source.stop_reason;
      if (stop === 'guardrail_intervened') return true;
      if (source['amazon-bedrock-guardrailAction'] === 'INTERVENED') return true;
   }
   const message = (error as { message?: unknown })?.message;
   if (typeof message === 'string' && BLOCKED.test(message)) return true;
   const cause = (error as { cause?: unknown })?.cause;
   return cause !== undefined && cause !== error && isContentBlocked(cause);
}

/**
 * The model exists but this account may not use it yet: covered models
 * (Claude Fable 5 and later) require 30-day data retention, and on Bedrock the
 * account's retention setting — not the request — decides. Every run on the
 * model fails the same way until a person changes that setting or the agent's
 * model, so the message says both.
 */
const RETENTION = /data retention/i;

/** The first message in the cause chain that names data retention, if any. */
function retentionMessage(error: unknown): string | null {
   const message = (error as { message?: unknown })?.message;
   if (typeof message === 'string' && RETENTION.test(message)) return message;
   const cause = (error as { cause?: unknown })?.cause;
   return cause !== undefined && cause !== error ? retentionMessage(cause) : null;
}

/** Whether anything in the cause chain carries `marker` in its message. */
function carries(error: unknown, marker: string): boolean {
   const message = (error as { message?: unknown })?.message;
   if (typeof message === 'string' && message.includes(marker)) return true;
   const cause = (error as { cause?: unknown })?.cause;
   return cause !== undefined && cause !== error && carries(cause, marker);
}

function chainHas(error: unknown, test: (error: unknown) => boolean): boolean {
   if (test(error)) return true;
   const cause = (error as { cause?: unknown })?.cause;
   return cause !== undefined && cause !== error && chainHas(cause, test);
}

export function classify(error: unknown): Failure {
   // Kilo (ADR-0017): a paid model not served by the deployment's own key is
   // billed to Kilo credits, and 402 is the balance run out. It repeats on
   // every run until someone tops the balance up, so it does not retry.
   if (httpStatus(error) === 402) {
      return {
         code: 'GATEWAY_CREDITS',
         message:
            'The model gateway refused the request for lack of credits: this model is billed to the Kilo balance, ' +
            'not to one of the deployment\'s own provider keys, and the balance has run out. Top it up in the Kilo ' +
            `dashboard, or move the agent to a tier its own key serves. Provider message: ${truncateUtf8(String((error as Error)?.message ?? error), 500)}`,
         retryable: false,
      };
   }
   const text = retentionMessage(error);
   if (text !== null) {
      return {
         code: 'UPSTREAM_REJECTED',
         message:
            "This model can't be used by this account yet: it requires data retention (30 days for Claude Fable models), " +
            "and the provider account's retention setting doesn't allow it. Every run on this model will fail the same " +
            "way. Enable data retention for the model in the provider console (on Bedrock, per AWS account), or pick a " +
            `different model for this agent. Provider message: ${truncateUtf8(text, 500)}`,
         retryable: false,
      };
   }
   // The reply hit its output ceiling. Retrying the same call writes the same
   // too-long reply, so it is final, and the message says what to change.
   if (chainHas(error, (link) => (link as { name?: unknown })?.name === 'MaxTokensError')) {
      return {
         code: 'OUTPUT_TOKEN_LIMIT',
         message:
            "The model's reply reached its output token ceiling before it finished, so it was not used (a tool call cut " +
            "off mid-argument would run with the wrong input). Raise the agent's max tokens, or split the task into " +
            'smaller steps.',
         retryable: false,
      };
   }
   if (isContentBlocked(error)) {
      return {
         code: 'CONTENT_BLOCKED',
         message:
            "The model provider's content filter blocked what the agent was producing, so the run could not continue. " +
            'This is not a transient error: change what the task asks for (for example, original lyrics instead of a ' +
            `copyrighted song) and run it again. Provider message: ${truncateUtf8(String((error as Error)?.message ?? error), 500)}`,
         retryable: false,
      };
   }
   const status = httpStatus(error);
   const throttled = error instanceof ModelThrottledError || status === 429;
   const code = throttled
      ? 'RATE_LIMITED'
      : status !== null && status >= 500
        ? 'UPSTREAM_UNAVAILABLE'
        : status !== null
          ? 'UPSTREAM_REJECTED'
          : chainHas(error, isNetworkFault) || chainHas(error, (link) => (link as { name?: unknown })?.name === 'TimeoutError')
            ? 'UPSTREAM_UNAVAILABLE'
            : 'RUNTIME_ERROR';
   return {
      code,
      message: truncateUtf8(String((error as Error)?.message ?? error), 2_000),
      retryable: isTransient(error),
   };
}

export interface RetryOptions {
   maxAttempts?: number;
   baseDelayMs?: number;
}

/**
 * The SDK's retry loop with Berry's idea of transient.
 *
 * Passed as `retryStrategy` on every agent Berry builds — replacing the
 * SDK's default rather than joining it — so a throttled model call is retried
 * with backoff inside the SDK and only its final failure reaches `classify`.
 */
export class BerryRetryStrategy extends DefaultModelRetryStrategy {
   override readonly name = 'berry:retry';

   constructor(options: RetryOptions = {}) {
      super({
         maxAttempts: options.maxAttempts ?? 4,
         ...(options.baseDelayMs === undefined
            ? {}
            : { backoff: new ExponentialBackoff({ baseMs: options.baseDelayMs, maxMs: options.baseDelayMs * 8 }) }),
      });
   }

   protected override isRetryable(error: Error): boolean {
      return isTransient(error);
   }
}
