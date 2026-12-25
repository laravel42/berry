import { randomUUID } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { GEMINI_CLI_LOGIN } from '../../../runtime/envelope.ts';
import { KiroAcpClient, spawnKiroProcess, type KiroSpawn, type KiroChild } from './kiro-acp.ts';
import { startBerryTools } from './kiro-mcp.ts';
import { GEMINI_DISABLED_NATIVE_TOOLS } from './disabled-native-tools.ts';
import { geminiBerryTool, geminiModels, geminiPermission, geminiSettings, record } from './gemini-acp.ts';
import { findGeminiExecutables, type GeminiExecutable } from './gemini-executable.ts';
import { runtimeTurnNoteFor } from '../tool-note.ts';
import { ledgerToolName } from '../runtime-aliases.ts';
import { logRuntimePrompt } from '../prompt-log.ts';
import {
   RuntimeAdapterError, type AgentProcessAdapter, type AgentProcessResult, type AgentProcessRun,
   type RuntimeAvailability, type RuntimeConnectionStatus, type RuntimeCredential, type RuntimeModel,
   type RuntimePrincipalIsolation,
} from './types.ts';

const HANDSHAKE_MS = 30_000;
const VERSION_PROBE_MS = 10_000;
const DEADLINE_MS = 2 * 60 * 60 * 1000;
const LOGIN_HINT = 'Sign in with an eligible Google Code Assist account in Gemini CLI using GEMINI_CLI_HOME=$HOME/.berry/gemini-cli, then reconnect. Personal Gemini CLI access is being retired.';

export interface GeminiAdapterOptions {
   command?: string;
   principalIsolation?: RuntimePrincipalIsolation;
   launcher?: (spec: KiroSpawn) => KiroChild;
   deadlineMs?: number;
   /** Test-only override; production uses Berry's dedicated CLI home. */
   loginHome?: string;
}

/** Official Gemini CLI ACP. No Google OAuth token is obtained by Berry. */
export class GeminiAgentAdapter implements AgentProcessAdapter {
   readonly disabledNativeTools = GEMINI_DISABLED_NATIVE_TOOLS;
   readonly identity = {
      id: 'gemini-cli',
      name: 'Gemini CLI',
      kind: 'agent_process' as const,
      provider: 'Google Gemini Code Assist',
      billing: 'subscription' as const,
      capabilities: { modelDiscovery: true, streaming: true, tools: true, sessions: true, cancellation: true, usage: false },
   };

   readonly #command: string | undefined;
   readonly #launch: (spec: KiroSpawn) => KiroChild;
   readonly #isolation: RuntimePrincipalIsolation;
   readonly #deadline: number;
   readonly #loginHome: string;
   readonly #active = new Map<string, KiroAcpClient>();

   constructor(options: GeminiAdapterOptions = {}) {
      this.#command = options.command;
      this.#launch = options.launcher ?? spawnKiroProcess;
      this.#isolation = options.principalIsolation ?? 'workstation';
      this.#deadline = options.deadlineMs ?? DEADLINE_MS;
      this.#loginHome = options.loginHome ?? join(homedir(), '.berry', 'gemini-cli');
   }

   async checkAvailability(): Promise<RuntimeAvailability> {
      const unavailable = (reason: string): RuntimeAvailability => ({
         available: false, version: null, reason, protocolVersion: 1, principalIsolation: this.#isolation,
      });
      if (this.#isolation !== 'workstation') return unavailable('Gemini CLI requires an isolated workstation process.');
      if (process.platform === 'win32') return unavailable('Gemini CLI in Berry currently requires macOS or Linux.');
      const dir = await mkdtemp(join(tmpdir(), 'berry-gemini-check-'));
      try {
         const installed = await this.#discoverInstallation(dir, childEnvironment());
         return { available: true, version: installed.version, reason: null, protocolVersion: 1, principalIsolation: this.#isolation };
      } catch (cause) {
         return unavailable(cause instanceof RuntimeAdapterError
            ? cause.message
            : 'Gemini CLI could not be discovered on this workstation.');
      } finally {
         await rm(dir, { recursive: true, force: true });
      }
   }

   /** Verify the exact executable before using it for either a probe or a run. */
   async #discoverInstallation(
      cwd: string,
      env: Record<string, string>,
      signal?: AbortSignal
   ): Promise<GeminiExecutable & { version: string }> {
      const candidates = this.#command === undefined
         ? await findGeminiExecutables()
         : [{
              command: this.#command,
              path: [isAbsolute(this.#command) ? dirname(this.#command) : undefined, env.PATH]
                 .filter((value): value is string => Boolean(value)).join(delimiter),
           }];
      const deadline = Date.now() + HANDSHAKE_MS;
      for (const candidate of candidates) {
         signal?.throwIfAborted();
         const remaining = deadline - Date.now();
         if (remaining <= 0) break;
         const version = await this.#probeVersion(
            candidate, cwd, env, Math.min(VERSION_PROBE_MS, remaining), signal
         );
         signal?.throwIfAborted();
         if (version) return { ...candidate, version };
      }
      throw new RuntimeAdapterError(
         'RUNTIME_NOT_INSTALLED',
         candidates.length === 0
            ? 'Gemini CLI was not found on this workstation. Install it or set BERRY_GEMINI_CLI_PATH on the server.'
            : 'Gemini CLI was found but did not return a version. Check the CLI and its Node.js installation.',
         false
      );
   }

   async #probeVersion(
      candidate: GeminiExecutable,
      cwd: string,
      env: Record<string, string>,
      timeoutMs: number,
      signal?: AbortSignal
   ): Promise<string | null> {
      let child: KiroChild | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort: (() => void) | undefined;
      try {
         const running = this.#launch({
            command: candidate.command, args: ['--version'], cwd, env: { ...env, PATH: candidate.path },
         });
         child = running;
         let version = '';
         const stdout = (async () => {
            for await (const line of running.lines()) {
               if (!version && /\b\d+\.\d+\.\d+\b/.test(line)) version = line.trim().slice(0, 80);
            }
         })();
         const stderr = (async () => { for await (const _line of running.errors()) { /* discard */ } })();
         const stopped = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), timeoutMs);
            abort = () => resolve(null);
            signal?.addEventListener('abort', abort, { once: true });
            if (signal?.aborted) abort();
         });
         const outcome = await Promise.race([Promise.all([running.exited, stdout, stderr]), stopped]);
         return outcome && outcome[0].code === 0 && version ? version : null;
      } catch {
         return null;
      } finally {
         if (timer) clearTimeout(timer);
         if (abort) signal?.removeEventListener('abort', abort);
         child?.kill();
      }
   }

   async connectionStatus(credential: RuntimeCredential | null): Promise<RuntimeConnectionStatus> {
      if (!validLogin(credential)) return { status: 'missing', accountId: null, accountName: null, detail: LOGIN_HINT };
      try {
         await this.discoverModels(credential);
         return { status: 'connected', accountId: null, accountName: 'Google Code Assist', detail: null };
      } catch (cause) {
         const error = geminiFailure(cause);
         return { status: error.code === 'AUTH_REQUIRED' ? 'missing' : error.code === 'AUTH_EXPIRED' ? 'expired' : 'error',
            accountId: null, accountName: null, detail: error.message };
      }
   }

   async discoverModels(credential: RuntimeCredential): Promise<RuntimeModel[]> {
      this.#assertLogin(credential);
      const prepared = await prepareCli(this.#loginHome);
      let client: KiroAcpClient | undefined;
      try {
         const installed = await this.#discoverInstallation(prepared.cwd, prepared.env);
         client = this.#open(prepared, installed, () => undefined, () => ({ outcome: { outcome: 'cancelled' } }));
         await initialize(client);
         const session = await client.request('session/new', { cwd: prepared.cwd, mcpServers: [] }, HANDSHAKE_MS);
         requireSession(session);
         return geminiModels(session);
      } catch (cause) {
         throw geminiFailure(cause);
      } finally {
         await client?.close();
         await rm(prepared.cwd, { recursive: true, force: true });
      }
   }

   start(input: AgentProcessRun): Promise<AgentProcessResult> { return this.#run(input); }

   // The CLI's project is private per turn; Berry restores its durable transcript.
   resume(input: AgentProcessRun & { sessionId: string }): Promise<AgentProcessResult> { return this.#run(input); }

   async cancel(sessionId: string): Promise<void> {
      const client = this.#active.get(sessionId);
      client?.notify('session/cancel', { sessionId });
      await client?.close();
   }

   async disconnect(): Promise<void> {
      await Promise.all([...this.#active.keys()].map((id) => this.cancel(id)));
      this.#active.clear();
   }

   async #run(input: AgentProcessRun): Promise<AgentProcessResult> {
      const runtime = input.envelope.runtime;
      if (!runtime || runtime.id !== this.identity.id || !runtime.model) {
         throw new RuntimeAdapterError('RUNTIME_PROTOCOL', 'The Gemini CLI task envelope is incomplete.', false);
      }
      this.#assertLogin(input.credential);
      input.signal.throwIfAborted();
      const prepared = await prepareCli(this.#loginHome);
      let host: Awaited<ReturnType<typeof startBerryTools>> | undefined;
      let client: KiroAcpClient | undefined;
      let sessionId = '';
      let text = '';
      let thinking = 0;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const admitted = new Set(input.tools.map((tool) => tool.name));
      const started = new Set<string>();
      const abort = () => {
         if (client && sessionId) client.notify('session/cancel', { sessionId });
         void client?.close();
      };
      try {
         const installed = await this.#discoverInstallation(prepared.cwd, prepared.env, input.signal);
         // The CLI never opens the repository. All file and command access runs
         // through the role-scoped Berry MCP tools against the actual checkout.
         host = await startBerryTools({
            runtimeName: 'Gemini CLI', bridge: 'line',
            socketPath: join(process.platform === 'win32' ? tmpdir() : '/tmp', `berry-gemini-${randomUUID().slice(0, 16)}.sock`),
            tools: input.tools, workingDirectory: input.workingDirectory, signal: input.signal,
            heartbeat: () => input.emit({ type: 'task.progress' }),
         });
         client = this.#open(prepared, installed, (params) => {
            const update = record(record(params).update);
            const content = record(update.content);
            if (update.sessionUpdate === 'agent_message_chunk' && content.type === 'text' && typeof content.text === 'string') {
               text += content.text;
               input.emit({ type: 'task.message', message: { kind: 'output', channel: 'assistant', text: content.text } });
            }
            if (update.sessionUpdate === 'agent_thought_chunk' && typeof content.text === 'string') {
               thinking += content.text.length;
               input.emit({ type: 'task.message', message: { kind: 'thinking', chars: thinking } });
            }
            const id = update.toolCallId;
            if (update.sessionUpdate === 'tool_call' && typeof id === 'string' && !started.has(id)) {
               const name = geminiBerryTool(update);
               if (name && admitted.has(name)) {
                  started.add(id);
                  input.emit({ type: 'task.message', message: { kind: 'tool.started', toolCallId: id,
                     name: ledgerToolName('gemini-cli', name, update.rawInput, admitted) } });
               }
            }
            if (update.sessionUpdate === 'tool_call_update' && typeof id === 'string' && started.has(id) &&
               (update.status === 'completed' || update.status === 'failed')) {
               started.delete(id);
               input.emit({ type: 'task.message', message: { kind: 'tool.completed', toolCallId: id, succeeded: update.status === 'completed' } });
            }
         }, (params) => geminiPermission(params, admitted));
         input.signal.addEventListener('abort', abort, { once: true });
         input.signal.throwIfAborted();
         await initialize(client);
         host.superviseConnection('Gemini CLI', abort);
         const session = await client.request('session/new', {
            cwd: prepared.cwd, mcpServers: [{ name: 'berry', ...host.launch, env: [] }],
         }, HANDSHAKE_MS);
         sessionId = requireSession(session);
         this.#active.set(sessionId, client);
         if (runtime.model !== 'default') {
            if (!geminiModels(session).some((model) => model.id === runtime.model)) {
               throw new RuntimeAdapterError('MODEL_UNAVAILABLE', 'The selected model is not listed by this Gemini CLI account.', false);
            }
            if (record(record(session).models).currentModelId !== runtime.model) {
               await client.request('session/set_model', { sessionId, modelId: runtime.model }, HANDSHAKE_MS);
            }
         }
         const history = input.envelope.transcript.map((entry) => `${entry.role}: ${entry.text}`).join('\n');
         const prompt = `${history ? `Conversation restored by Berry:\n${history}\n\n` : ''}${input.envelope.agent.instructions}\n\n${input.envelope.task.prompt}${runtimeTurnNoteFor(input.envelope, 'mcp_berry_list_run_tools')}\nUse only Berry MCP tools for repository access, commands, and task updates.`;
         logRuntimePrompt(input.emit, 'user', prompt);
         timer = setTimeout(() => { timedOut = true; abort(); }, this.#deadline);
         const result = record(await client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, this.#deadline));
         host.throwIfToolsUnreachable();
         if (input.signal.aborted || result.stopReason === 'cancelled') throw new RuntimeAdapterError('RUNTIME_CANCELLED', 'The Gemini CLI run was cancelled.', false);
         if (result.stopReason === 'max_tokens' || result.stopReason === 'max_turn_requests') throw new RuntimeAdapterError('RUNTIME_LIMIT_REACHED', 'Gemini CLI reached its turn limit.', false);
         if (result.stopReason !== 'end_turn') throw new RuntimeAdapterError('RUNTIME_ERROR', 'Gemini CLI did not complete the turn.', false);
         host.assertToolsReached();
         return { text, sessionId };
      } catch (cause) {
         host?.throwIfToolsUnreachable();
         if (timedOut) throw new RuntimeAdapterError('RUNTIME_TIMEOUT', 'Gemini CLI exceeded the run deadline.', true);
         if (input.signal.aborted) throw new RuntimeAdapterError('RUNTIME_CANCELLED', 'The Gemini CLI run was cancelled.', false);
         throw geminiFailure(cause);
      } finally {
         if (timer) clearTimeout(timer);
         input.signal.removeEventListener('abort', abort);
         this.#active.delete(sessionId);
         await client?.close();
         await host?.close();
         await rm(prepared.cwd, { recursive: true, force: true });
      }
   }

   #open(prepared: PreparedCli, executable: GeminiExecutable, onUpdate: (value: unknown) => void, onPermission: (value: unknown) => unknown): KiroAcpClient {
      const child = this.#launch({
         command: executable.command, args: ['--acp', '--approval-mode', 'default', '--allowed-mcp-server-names', 'berry'],
         cwd: prepared.cwd, env: { ...prepared.env, PATH: executable.path },
      });
      const client = new KiroAcpClient(child, '', { onUpdate, onPermission });
      client.start();
      return client;
   }

   #assertLogin(credential: RuntimeCredential | null): asserts credential is RuntimeCredential {
      if (!validLogin(credential)) throw new RuntimeAdapterError('AUTH_REQUIRED', LOGIN_HINT, false);
      if (this.#isolation !== 'workstation' || process.platform === 'win32') throw new RuntimeAdapterError('RUNTIME_ISOLATION_REQUIRED', 'Gemini CLI requires an isolated macOS or Linux workstation process.', false);
   }
}

function validLogin(credential: RuntimeCredential | null): credential is RuntimeCredential {
   return credential?.type === 'oauth' && credential.token === GEMINI_CLI_LOGIN;
}

function childEnvironment(): Record<string, string> {
   const env: Record<string, string> = {};
   for (const name of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR',
      'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT_ID',
      'USERPROFILE', 'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP',
      'VOLTA_HOME', 'ASDF_DATA_DIR', 'MISE_DATA_DIR', 'FNM_DIR', 'NVM_DIR', 'PNPM_HOME', 'XDG_DATA_HOME']) {
      const value = process.env[name];
      if (value) env[name] = value;
   }
   // Google API keys, Vertex/ADC and OAuth access tokens are never forwarded.
   return env;
}

interface PreparedCli { cwd: string; env: Record<string, string> }

async function prepareCli(home: string): Promise<PreparedCli> {
   // Never replace an enterprise administrator's configured settings.
   const systemPath = process.platform === 'darwin' ? '/Library/Application Support/GeminiCli/settings.json'
      : process.platform === 'win32' ? join(process.env.ProgramData ?? 'C:\\ProgramData', 'gemini-cli', 'settings.json')
      : '/etc/gemini-cli/settings.json';
   if (process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || process.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH || await access(systemPath).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')) {
      throw new RuntimeAdapterError('RUNTIME_ISOLATION_REQUIRED', 'Gemini CLI has administrator settings. Berry cannot replace them with its tool restrictions.', false);
   }
   const cwd = await mkdtemp(join(tmpdir(), 'berry-gemini-'));
   try {
      await mkdir(home, { recursive: true, mode: 0o700 });
      await chmod(home, 0o700);
      const settings = join(cwd, 'settings.json');
      await writeFile(settings, JSON.stringify(geminiSettings()), { mode: 0o600 });
      return { cwd, env: { ...childEnvironment(), GEMINI_CLI_HOME: home, GEMINI_CLI_SYSTEM_SETTINGS_PATH: settings } };
   } catch (cause) {
      await rm(cwd, { recursive: true, force: true });
      throw cause;
   }
}

async function initialize(client: KiroAcpClient): Promise<void> {
   const response = record(await client.request('initialize', {
      protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'berry', version: '0.1.0' },
   }, HANDSHAKE_MS));
   if (response.protocolVersion !== 1) throw new RuntimeAdapterError('RUNTIME_PROTOCOL', 'Gemini CLI does not support ACP protocol version 1.', false);
}

function requireSession(value: unknown): string {
   const id = record(value).sessionId;
   if (typeof id !== 'string' || !id) throw new RuntimeAdapterError('RUNTIME_PROTOCOL', 'Gemini CLI did not return a session id.', false);
   return id;
}

/** The shared ACP client may include provider stderr. Never surface it or a credential. */
function geminiFailure(cause: unknown): RuntimeAdapterError {
   const error = cause instanceof RuntimeAdapterError ? cause : null;
   const message = cause instanceof Error ? cause.message : '';
   if (error?.code === 'RUNTIME_NOT_INSTALLED') return new RuntimeAdapterError('RUNTIME_NOT_INSTALLED', 'Gemini CLI is missing or could not start. Check the installation, Node.js, or BERRY_GEMINI_CLI_PATH.', false);
   if (error?.code === 'AUTH_EXPIRED') return new RuntimeAdapterError('AUTH_EXPIRED', LOGIN_HINT, false);
   if (error?.code === 'AUTH_REQUIRED' || /authenticat|sign in|login|unauthori[sz]ed/i.test(message)) return new RuntimeAdapterError('AUTH_REQUIRED', LOGIN_HINT, false);
   if (error?.code === 'QUOTA_EXHAUSTED' || /quota|rate limit|429/i.test(message)) return new RuntimeAdapterError('QUOTA_EXHAUSTED', 'Gemini CLI account quota is exhausted.', false);
   if (error?.code === 'MODEL_UNAVAILABLE') return new RuntimeAdapterError('MODEL_UNAVAILABLE', 'The selected Gemini CLI model is unavailable for this account.', false);
   if (error?.code === 'RUNTIME_CANCELLED') return new RuntimeAdapterError('RUNTIME_CANCELLED', 'The Gemini CLI run was cancelled.', false);
   if (error?.code === 'RUNTIME_ISOLATION_REQUIRED') return new RuntimeAdapterError('RUNTIME_ISOLATION_REQUIRED', 'Gemini CLI cannot run with the workstation isolation or administrator settings.', false);
   const code = error?.code ?? 'RUNTIME_ERROR';
   return new RuntimeAdapterError(code, 'Gemini CLI could not complete the ACP operation. Check the CLI version and account eligibility.', error?.retryable ?? true);
}
