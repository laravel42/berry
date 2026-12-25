import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
   runtimeControlResponseSchema,
   type RuntimeControlRequest,
   type RuntimeControlResponse,
   type TaskEnvelope,
} from './envelope.ts';
import { LifecycleStreamError, lifecycleEventSchema, type LifecycleEvent } from './lifecycle.ts';
import { RuntimeUnavailable } from './transport.ts';
import { resumeDetached, startDetached, stopDetached } from './workstation-runs.ts';

/** Where the workstation host keeps each session's workspace; the same rule host.ts reads. */
function workstationWorkRoot(): string {
   return (process.env.BERRY_WORKSTATION_WORK_ROOT ?? '').trim() || join(homedir(), '.berry', 'workstation');
}

const HOST = fileURLToPath(new URL('../agents/runtime/workstation/host.ts', import.meta.url));

/** Names the workstation process may inherit. The API key travels on stdin, not in the environment. */
const INHERITED = new Set([
   'PATH',
   'HOME',
   'USER',
   'LOGNAME',
   'SHELL',
   'LANG',
   'LC_ALL',
   'LC_CTYPE',
   'TMPDIR',
   'NODE_EXTRA_CA_CERTS',
   'SSL_CERT_FILE',
   'SSL_CERT_DIR',
   // Grok reads its subscription login from $GROK_HOME (default ~/.grok);
   // forward it so a non-default config home still finds the user's login.
   'GROK_HOME',
   // Gemini's installed executable and non-secret Node-manager locations.
   // The adapter needs these to discover a CLI on sparse desktop/service PATHs.
   'BERRY_GEMINI_CLI_PATH',
   'NVM_DIR',
   'FNM_DIR',
   'FNM_MULTISHELL_PATH',
   'VOLTA_HOME',
   'ASDF_DATA_DIR',
   'MISE_DATA_DIR',
   'PNPM_HOME',
   'BUN_INSTALL',
   'NPM_CONFIG_PREFIX',
   'npm_config_prefix',
   'HOMEBREW_PREFIX',
   'XDG_DATA_HOME',
   'XDG_BIN_HOME',
   // A Code Assist account can require a project ID; never forward Google keys.
   'GOOGLE_CLOUD_PROJECT',
   'GOOGLE_CLOUD_PROJECT_ID',
   // The adapter must see custom admin settings so it can refuse to override them.
   'GEMINI_CLI_SYSTEM_SETTINGS_PATH',
   'GEMINI_CLI_SYSTEM_DEFAULTS_PATH',
   // Vibe reads its OIDC token from the system keyring over D-Bus. Without
   // these, a workstation child process cannot reach the keyring and reports
   // the sign-in as expired.
   'DBUS_SESSION_BUS_ADDRESS',
   'XDG_RUNTIME_DIR',
   'SSH_AUTH_SOCK',
]);

export interface WorkstationKiro {
   control(request: RuntimeControlRequest, signal?: AbortSignal): Promise<RuntimeControlResponse>;
   invoke(envelope: TaskEnvelope, signal: AbortSignal): AsyncIterable<LifecycleEvent>;
   /**
    * The rest of a run another server process started, after its first
    * `after` frames (workstation-runs.ts). Throws RunNotResumable when the
    * process is gone without finishing.
    */
   resume(runId: string, after: number, signal: AbortSignal): AsyncIterable<LifecycleEvent>;
   /** Stops a run's process, whichever server process started it. */
   stop(runId: string): Promise<void>;
}

export interface WorkstationKiroOptions {
   /** Defaults to this Node binary running the workstation host. */
   command?: string;
   args?: string[];
   /**
    * Where this process calls Berry's tool API. The container callback
    * (`host.docker.internal`) does not resolve on the workstation, and this
    * process is a child of the server, so the address is loopback.
    */
   callbackUrl?: string;
}

/** Runs Kiro on this machine. The runtime container is not asked to start `kiro-cli`. */
export function workstationKiro(options: WorkstationKiroOptions = {}): WorkstationKiro {
   const command = options.command ?? process.execPath;
   const args = options.args ?? ['--experimental-strip-types', HOST];
   const callbackUrl = options.callbackUrl;
   return {
      control(request, signal = AbortSignal.timeout(120_000)) {
         return collect(command, args, { control: request }, signal).then((stdout) => {
            let parsed: unknown;
            try {
               parsed = JSON.parse(stdout.trim());
            } catch {
               throw new RuntimeUnavailable('The workstation process returned a control response Berry could not read.');
            }
            const response = runtimeControlResponseSchema.safeParse(parsed);
            if (!response.success) {
               throw new RuntimeUnavailable('The workstation process returned a control response Berry could not read.');
            }
            return response.data;
         });
      },
      async *invoke(envelope, signal) {
         const body = callbackUrl
            ? { ...envelope, berry: { ...envelope.berry, apiUrl: callbackUrl } }
            : envelope;
         // Detached, events in a file: a server restart lets go of the run
         // instead of killing it (workstation-runs.ts).
         // The host's workspace for this session (workstation/host.ts): what a
         // run leaves running there is stopped with the run.
         const workspace = envelope.runtimeSessionId ? join(workstationWorkRoot(), envelope.runtimeSessionId) : undefined;
         yield* startDetached(envelope.runId, { command, args, env: inheritedEnv(), body, parse: parseEvent, ...(workspace ? { workspace } : {}) }, signal);
      },
      resume(runId, after, signal) {
         return resumeDetached(runId, after, parseEvent, signal);
      },
      stop(runId) {
         return stopDetached(runId);
      },
   };
}

function inheritedEnv(): NodeJS.ProcessEnv {
   const env: NodeJS.ProcessEnv = {};
   for (const name of INHERITED) {
      const value = process.env[name];
      if (value) env[name] = value;
   }
   return env;
}

function collect(command: string, args: string[], body: unknown, signal: AbortSignal): Promise<string> {
   return new Promise((resolve, reject) => {
      const child = spawn(command, args, { env: inheritedEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const stop = () => child.kill('SIGTERM');
      signal.addEventListener('abort', stop, { once: true });
      child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
      child.on('error', (error) => {
         signal.removeEventListener('abort', stop);
         reject(new RuntimeUnavailable(`could not start Kiro on this workstation: ${error.message}`));
      });
      child.on('close', (code) => {
         signal.removeEventListener('abort', stop);
         if (signal.aborted) {
            reject(new RuntimeUnavailable('The workstation process was stopped.'));
            return;
         }
         if (code !== 0 && out.length === 0) {
            reject(new RuntimeUnavailable(tail(err) || `The workstation process exited ${code ?? 'without a status'}.`));
            return;
         }
         resolve(Buffer.concat(out).toString('utf8'));
      });
      child.stdin.end(JSON.stringify(body));
   });
}

function parseEvent(line: string): LifecycleEvent {
   let parsed: unknown;
   try {
      parsed = JSON.parse(line);
   } catch {
      throw new LifecycleStreamError('The workstation process wrote a lifecycle event Berry could not read (invalid JSON).');
   }
   const event = lifecycleEventSchema.safeParse(parsed);
   if (!event.success) {
      const issue = event.error.issues[0];
      const where = issue ? `${issue.path.join('.')}: ${issue.message}` : 'schema';
      throw new LifecycleStreamError(`The workstation process wrote a lifecycle event Berry could not read (${where}).`);
   }
   return event.data;
}

function tail(chunks: Buffer[]): string {
   return chunks
      .join('')
      .replace(/ksk_[A-Za-z0-9_-]+/g, '[redacted]')
      .trim()
      .slice(-500);
}
