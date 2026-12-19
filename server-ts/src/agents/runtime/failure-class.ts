/**
 * What kind of failure a runtime's error is, whatever the runtime called it.
 *
 * Adapters report most CLI exits as a retryable RUNTIME_ERROR carrying the
 * CLI's own stderr. Some of those can never pass on a retry: a config the CLI
 * refuses, a CLI that is not installed, a login that has expired. On
 * 2026-12-18 a refused Vibe config was retried as transient, run after run.
 * This reads the message and names the failure for what it is, so it is not
 * retried and the runtime's breaker (runs/runtime-health.ts) sees it.
 */
export interface RuntimeFailure {
   code: string;
   message: string;
   retryable: boolean;
}

interface Rule {
   code: string;
   retryable: boolean;
   patterns: RegExp[];
}

const RULES: readonly Rule[] = [
   {
      // The CLI could not read its own sign-in because the system keyring is
      // locked or waiting on an unlock prompt. Retrying cannot help until a
      // person unlocks it: on 2026-12-19 one locked keyring cost a failed run
      // and two retries within a minute. Not retryable; the runtime pauses
      // (runs/runtime-health.ts) and the message says what to do.
      code: 'AI_RUNTIME_KEYRING_LOCKED',
      retryable: false,
      patterns: [
         /keyring has not answered/i,
         /can'?t read your [\w .-]*sign-?in from the credential store/i,
         /unlock the (system |os )?keyring/i,
         /(secret service|keyring)[^.]*\b(is )?locked\b/i,
      ],
   },
   {
      // The CLI refused its own configuration: Berry's per-run config, or a
      // setting a new CLI release no longer accepts.
      code: 'RUNTIME_PROTOCOL',
      retryable: false,
      patterns: [
         /cannot load the [\w .-]*config/i,
         /invalid configuration/i,
         /config(uration)? (file )?(is )?(invalid|malformed)/i,
         /unknown (option|flag|argument|setting)/i,
         /unrecognized (option|argument|arguments|flag)/i,
         /unexpected argument/i,
         /input should be '[^']+'/i,
         /unable to extract tag using discriminator/i,
         /must be a list, not a dictionary/i,
      ],
   },
   {
      code: 'AUTH_EXPIRED',
      retryable: false,
      patterns: [
         /sign-?in (has )?expired/i,
         /(login|session|token) (has )?expired/i,
         /not (logged|signed) in/i,
         /please (log|sign) ?in/i,
         /run `[^`]*(login|--setup|auth)[^`]*`/i,
      ],
   },
   {
      code: 'RUNTIME_NOT_INSTALLED',
      retryable: false,
      patterns: [/command not found/i, /spawn \S+ ENOENT/i, /is not installed/i],
   },
];

/** Codes whose retryable flag the adapter already set deliberately. */
const SETTLED: ReadonlySet<string> = new Set([
   'RUNTIME_CANCELLED',
   'RUN_CANCELLED',
   'RUNTIME_LIMIT_REACHED',
   'QUOTA_EXHAUSTED',
   'RUNTIME_ISOLATION_REQUIRED',
]);

export function classifyRuntimeFailure(failure: RuntimeFailure): RuntimeFailure {
   if (SETTLED.has(failure.code)) return failure;
   for (const rule of RULES) {
      if (rule.patterns.some((pattern) => pattern.test(failure.message))) {
         // Never turn a deliberate non-retryable stop back into a retryable one.
         return { code: rule.code, message: failure.message, retryable: failure.retryable && rule.retryable };
      }
   }
   return failure;
}

interface VersionedRuntime {
   readonly identity: { name: string };
   checkAvailability(): Promise<{ version: string | null }>;
}

/**
 * The failure as recorded: classified, and naming the CLI and the version
 * that produced it, so a run log read later says "Mistral Vibe 3.2.7" — the
 * first thing to know when a CLI release changed under Berry. Asked only on
 * the failure path; a CLI that cannot say its version adds nothing.
 */
export async function recordedRuntimeFailure(failure: RuntimeFailure, runtime: VersionedRuntime | null): Promise<RuntimeFailure> {
   const classified = classifyRuntimeFailure(failure);
   if (!runtime) return classified;
   const version = await Promise.race([
      runtime.checkAvailability().then((availability) => availability.version, () => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000).unref()),
   ]);
   if (!version) return classified;
   const label = version.toLowerCase().includes(runtime.identity.name.toLowerCase()) ? version : `${runtime.identity.name} ${version}`;
   if (classified.message.includes(label)) return classified;
   return { ...classified, message: `${classified.message} [${label}]`.slice(0, 4000) };
}
