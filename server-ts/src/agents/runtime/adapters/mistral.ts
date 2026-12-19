import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MISTRAL_CLI_LOGIN } from '../../../runtime/envelope.ts';
import type { LifecycleEvent } from '../../../runtime/lifecycle.ts';
import { ledgerToolName } from '../runtime-aliases.ts';
import { logRuntimePrompt } from '../prompt-log.ts';
import { runtimeTurnNoteFor } from '../tool-note.ts';
import { BerryMcpHost, bridgeLaunch } from './kiro-mcp.ts';
import {
   RuntimeAdapterError,
   type AgentProcessAdapter,
   type AgentProcessResult,
   type AgentProcessRun,
   type RuntimeAvailability,
   type RuntimeConnectionStatus,
   type RuntimeCredential,
   type RuntimeModel,
   type RuntimePrincipalIsolation,
} from './types.ts';


/**
 * The only tools a Vibe run may have: Berry's MCP server's. Vibe names an MCP
 * tool `<server>_<tool>` (`berry_read_file`), and its unified harness groups
 * them as `mcp_<server>.<tool>`; both forms are listed. `--enabled-tools` in
 * headless mode disables every other tool, so a built-in Vibe adds in a later
 * release (as `process_start` and `agents_spawn` were) is off by default
 * rather than auto-approved. This is an allowlist, and it is what makes
 * `--approval-policy auto-approve` safe: only these tools are left to approve.
 */
export const MISTRAL_ENABLED_TOOLS = ['berry_*', 'mcp_berry*'] as const;

/**
 * Vibe's own built-ins, disabled by name as well, after the allowlist. Belt
 * and braces: a Vibe build that ignored the allowlist still loses these.
 * Berry's MCP server serves the useful ones (read_file, grep, bash…) under
 * `berry_`-prefixed names, which none of these match.
 */
export const MISTRAL_DISABLED_TOOLS = [
   'bash',
   'bash_output',
   'bash_stdin',
   'bash_sessions',
   'bash_log_file',
   'experimental_bash',
   'git_bash',
   'git_bash_output',
   'git_bash_stdin',
   'git_bash_sessions',
   'git_bash_log_file',
   'powershell',
   'powershell_output',
   'powershell_stdin',
   'powershell_sessions',
   'powershell_log_file',
   'windows_shell',
   'process_start',
   'run_typescript',
   'read_file',
   'grep',
   'write_file',
   'edit',
   'search_replace',
   'todo',
   'web_fetch',
   'web_search',
   'connector_*',
   'task',
   'agents_spawn',
   'skill',
   'ask_user_question',
] as const;

/**
 * Built-ins that run a command, write a file, start an agent or reach the
 * network. If Vibe ever reports one of these running, the allowlist did not
 * hold, and the run is stopped rather than left to finish: fail closed.
 * Compared after `.` becomes `_` (`agents.spawn`, `process.start`).
 */
const MISTRAL_FORBIDDEN_RUNNING = new Set([
   'bash',
   'bash_stdin',
   'experimental_bash',
   'git_bash',
   'git_bash_stdin',
   'powershell',
   'powershell_stdin',
   'windows_shell',
   'process_start',
   'run_typescript',
   'write_file',
   'edit',
   'search_replace',
   'web_fetch',
   'web_search',
   // `task`/`agents_spawn` are not fail-closed: the mistral dictionary routes
   // them to delegate_to_agent, so a Vibe build that runs them anyway records
   // a Berry delegation instead of losing the run.
]);

/**
 * Whether a tool Vibe reports running is one of its own forbidden built-ins.
 * Vibe 3 groups its built-ins (`file_system.bash`, `process.start`), and a
 * later release may regroup them, so both the whole name and its last part
 * are checked. Berry's own tools (`mcp_berry.write_file`, `berry_bash`) are
 * never forbidden, whatever they are called.
 */
export function mistralForbiddenTool(toolName: string): boolean {
   const name = toolName.trim().toLowerCase();
   if (isBerryToolName(name)) return false;
   const whole = name.replaceAll('.', '_');
   const last = name.split('.').pop() ?? name;
   return MISTRAL_FORBIDDEN_RUNNING.has(whole) || MISTRAL_FORBIDDEN_RUNNING.has(last);
}

/** A tool Berry's MCP server serves, in any form Vibe has named it. */
function isBerryToolName(lowercased: string): boolean {
   return lowercased.startsWith('mcp_berry') || lowercased.startsWith('berry_') || lowercased.startsWith('berry.');
}

/**
 * The ledger name for a tool Vibe reports. `agents_spawn`/`agents.spawn`/`task`
 * are Vibe's own sub-agent spawn, which the mistral alias dictionary routes to
 * Berry's delegate_to_agent — a build that runs the built-in anyway records the
 * Berry tool it stands for, not the run-killing failure.
 */
function mistralLedgerName(toolName: string, input?: unknown): string {
   const normalized = toolName.trim().toLowerCase().replaceAll('.', '_');
   if (normalized === 'agents_spawn' || normalized === 'task') return 'delegate_to_agent';
   // Vibe 2 names an MCP tool `<server>_<tool>`.
   const flat = toolName.startsWith('berry_') ? toolName.slice('berry_'.length) : toolName;
   return ledgerToolName('mistral', flat, input);
}

/** Vibe's arguments that limit a run to Berry's MCP tools. */
export function mistralToolArgs(): string[] {
   return [
      ...MISTRAL_ENABLED_TOOLS.flatMap((tool) => ['--enabled-tools', tool]),
      ...MISTRAL_DISABLED_TOOLS.flatMap((tool) => ['--disabled-tools', tool]),
   ];
}

const INHERITED = [
   'PATH',
   'HOME',
   'USER',
   'LOGNAME',
   'SHELL',
   'LANG',
   'LC_ALL',
   'LC_CTYPE',
   'TMPDIR',
   'SSL_CERT_FILE',
   'SSL_CERT_DIR',
   'NODE_EXTRA_CA_CERTS',
   // Vibe reads its OIDC token from the system keyring over D-Bus. Without
   // these the CLI cannot reach the keyring and reports the sign-in expired.
   'DBUS_SESSION_BUS_ADDRESS',
   'XDG_RUNTIME_DIR',
   'SSH_AUTH_SOCK',
   // Vibe's own config home. Inherited so a probe finds the user's own
   // subscription login; Berry never reads the credential files.
   'VIBE_HOME',
] as const;

export interface MistralSpawn {
   command: string;
   args: string[];
   cwd: string;
   env: Record<string, string>;
   stdin: string;
}

export interface MistralChild {
   lines(): AsyncIterable<string>;
   exited: Promise<{ code: number | null; error: Error | null; stderr: string }>;
   kill(): void;
}

export type MistralLauncher = (spec: MistralSpawn) => MistralChild;

export interface MistralAdapterOptions {
   command?: string;
   launcher?: MistralLauncher;
   principalIsolation?: RuntimePrincipalIsolation;
}

/**
 * Mistral Vibe CLI on this workstation.
 *
 * The CLI keeps its own login: OIDC device flow (`vibe` interactive first
 * run, or `vibe --setup` for API key), stored under `~/.vibe/`. Berry never
 * reads that store and never passes an API key. Berry writes a per-run
 * project config that enables only Berry's MCP tools (an allowlist, so every
 * built-in, present or future, is off) and registers Berry's MCP server — so
 * the process may only call Berry tools. A built-in seen running anyway stops
 * the run.
 */
export class MistralAgentAdapter implements AgentProcessAdapter {
   readonly identity = {
      id: 'mistral',
      name: 'Mistral',
      kind: 'agent_process' as const,
      provider: 'Mistral Vibe model service',
      billing: 'subscription' as const,
      capabilities: {
         modelDiscovery: true,
         streaming: true,
         tools: true,
         sessions: true,
         cancellation: true,
         usage: true,
      },
   };

   readonly #command: string;
   readonly #launch: MistralLauncher;
   readonly #principalIsolation: RuntimePrincipalIsolation;
   readonly #active = new Map<string, MistralChild>();

   constructor(options: MistralAdapterOptions = {}) {
      this.#command = options.command ?? 'vibe';
      this.#launch = options.launcher ?? spawnMistralProcess;
      this.#principalIsolation = options.principalIsolation ?? 'workstation';
   }

   async checkAvailability(): Promise<RuntimeAvailability> {
      if (this.#principalIsolation === 'shared_process') return this.#isolatedAvailability();
      const home = await mkdtemp(join(tmpdir(), 'berry-vibe-'));
      const child = this.#launch({
         command: this.#command,
         args: ['--version'],
         cwd: home,
         env: childEnvironment(),
         stdin: '',
      });
      let version = '';
      try {
         for await (const line of child.lines()) {
            if (version === '' && line.trim() !== '') version = line.trim();
         }
      } catch {
         version = '';
      }
      const exit = await child.exited;
      await rm(home, { recursive: true, force: true });
      if (exit.error && (exit.error as NodeJS.ErrnoException).code === 'ENOENT') return this.#missing();
      if (exit.code !== 0 && version === '') return this.#missing();
      return {
         available: true,
         version: version.slice(0, 80) || 'vibe',
         reason: null,
         protocolVersion: 1,
         principalIsolation: this.#principalIsolation,
      };
   }

   async connectionStatus(credential: RuntimeCredential | null): Promise<RuntimeConnectionStatus> {
      this.#assertLogin(credential);
      // Vibe has no `auth status` subcommand. Login state lives in
      // ~/.vibe/auth_mechanism.json (OIDC) or the system keyring (API key).
      // Berry checks for the OIDC mechanism file; an API key in the
      // environment is a separate billing path and is refused.
      try {
         if (apiKeyInEnvironment()) {
            return {
               status: 'error',
               accountId: null,
               accountName: null,
               detail: 'MISTRAL_API_KEY is set in the environment (API billing). Unset it and sign in with Vibe OIDC login on this workstation.',
            };
         }
         const mechanismPath = join(realVibeHome(), 'auth_mechanism.json');
         const raw = await readFile(mechanismPath, 'utf8');
         const mechanism = JSON.parse(raw) as { mechanism?: string };
         if (mechanism.mechanism === 'oidc') {
            return { status: 'connected', accountId: null, accountName: 'Mistral', detail: null };
         }
         return {
            status: 'missing',
            accountId: null,
            accountName: null,
            detail: 'Sign in to Vibe on this workstation (run `vibe` interactively and complete the OIDC login, or `vibe --setup`), then connect again.',
         };
      } catch (cause) {
         const code = (cause as NodeJS.ErrnoException).code;
         if (code === 'ENOENT') {
            return {
               status: 'missing',
               accountId: null,
               accountName: null,
               detail: 'Sign in to Vibe on this workstation (run `vibe` interactively and complete the OIDC login, or `vibe --setup`), then connect again.',
            };
         }
         return {
            status: 'error',
            accountId: credential?.accountId ?? null,
            accountName: credential?.accountName ?? null,
            detail: cause instanceof Error ? cause.message : 'Vibe CLI could not report its login.',
         };
      }
   }

   async disconnect(): Promise<void> {
      for (const child of this.#active.values()) child.kill();
      this.#active.clear();
   }

   async discoverModels(credential: RuntimeCredential): Promise<RuntimeModel[]> {
      this.#assertLogin(credential);
      // Vibe has no `models` subcommand. The model catalog is cached in
      // ~/.vibe/model_catalog_cache.json after a successful authenticated
      // session. Berry reads that cache; Berry never calls the model API.
      try {
         const cachePath = join(realVibeHome(), 'model_catalog_cache.json');
         const raw = await readFile(cachePath, 'utf8');
         const cache = JSON.parse(raw) as Record<string, { payload?: unknown }>;
         const models: RuntimeModel[] = [];
         const seen = new Set<string>();
         for (const entry of Object.values(cache)) {
            const payload = entry.payload;
            if (!payload || typeof payload !== 'object') continue;
            const list = (payload as { models?: unknown }).models;
            if (!Array.isArray(list)) continue;
            for (const item of list) {
               if (!item || typeof item !== 'object') continue;
               const m = item as Record<string, unknown>;
               const alias = typeof m.alias === 'string' && m.alias !== '' ? m.alias
                  : typeof m.id === 'string' && m.id !== '' ? m.id
                  : '';
               if (alias === '' || seen.has(alias)) continue;
               seen.add(alias);
               const name = typeof m.name === 'string' && m.name !== '' ? m.name : alias;
               models.push({ id: alias, name, reasoning: null, tools: true, policy: null });
            }
         }
         if (models.length > 0) return models;
      } catch {
         // Cache missing or unreadable — fall through to default.
      }
      return [DEFAULT_MODEL];
   }

   start(input: AgentProcessRun): Promise<AgentProcessResult> {
      return this.#run(input, null);
   }

   resume(input: AgentProcessRun & { sessionId: string }): Promise<AgentProcessResult> {
      return this.#run(input, input.sessionId);
   }

   async cancel(sessionId: string): Promise<void> {
      this.#active.get(sessionId)?.kill();
   }

   async #run(input: AgentProcessRun, resume: string | null): Promise<AgentProcessResult> {
      const runtime = input.envelope.runtime;
      if (!runtime || runtime.id !== this.identity.id) {
         throw new RuntimeAdapterError('RUNTIME_PROTOCOL', 'The Mistral task envelope is incomplete.', false);
      }
      this.#assertLogin(input.credential);
      this.#assertIsolated();
      await mkdir(input.stateDirectory, { recursive: true, mode: 0o700 });
      await chmod(input.stateDirectory, 0o700);
      const socketPath = join(process.platform === 'win32' ? tmpdir() : '/tmp', `berry-vibe-${randomSuffix()}.sock`);
      const host = new BerryMcpHost(socketPath, input.tools, input.workingDirectory, input.signal);
      await host.listen();
      await host.verifyBridge(bridgeLaunch('line', socketPath), 'Mistral Vibe').catch(async (cause: unknown) => {
         await host.close();
         throw cause;
      });
      // Vibe reads MCP server config from the project's `.vibe/config.toml`
      // (with --trust) or the user's `~/.vibe/config.toml`. Berry must not
      // touch the user's real config, so it writes `.vibe/config.toml` into
      // the run's checkout and removes it when the run ends. The checkout is
      // a per-run worktree, so a temp file there never reaches a commit.
      const projectVibeDir = join(input.workingDirectory, '.vibe');
      const projectConfigPath = join(projectVibeDir, 'config.toml');
      // The repository may have its own `.vibe/`. Berry's config replaces its
      // config.toml for the run only, and the run puts back what was there.
      const hadVibeDir = await stat(projectVibeDir).then((entry) => entry.isDirectory(), () => false);
      const priorConfig = await readFile(projectConfigPath).catch(() => null);
      await this.#writeProjectConfig(projectVibeDir, projectConfigPath, socketPath);
      const promptPath = join(input.stateDirectory, 'prompt.txt');
      const prompt = promptFor(input);
      logRuntimePrompt(input.emit, 'user', prompt);
      await writeFile(promptPath, prompt);
      const model = runtime.model;
      const args = [
         '-p',
         '',
         '--prompt-file', promptPath,
         '--output', 'streaming',
         // Trust the working directory so its .vibe/config.toml is read.
         '--trust',
         // Enable only Berry's MCP tools; in headless mode that disables
         // every other tool. The built-ins are also disabled by name.
         ...mistralToolArgs(),
         // In headless mode, unapproved tool calls are denied, not prompted.
         // The allowlist above leaves only Berry's MCP tools to approve, and
         // Berry admits each call itself.
         '--approval-policy', 'auto-approve',
      ];
      if (model && model !== 'default') args.push('--model', model);
      if (resume) args.push('--resume', resume);
      const child = this.#launch({
         command: this.#command,
         args,
         cwd: input.workingDirectory,
         env: childEnvironment(),
         stdin: '',
      });
      const tracked = resume ?? input.envelope.runId;
      this.#active.set(tracked, child);
      host.superviseConnection('Mistral Vibe', () => child.kill());
      let text = '';
      let sessionId = resume ?? '';
      const started = new Set<string>();
      const stop = () => child.kill();
      input.signal.addEventListener('abort', stop, { once: true });
      try {
         for await (const line of child.lines()) {
            const parsed = readEvent(line, model ?? 'vibe');
            if (!parsed) continue;
            if (parsed.sessionId) sessionId = parsed.sessionId;
            if (parsed.text) {
               text += parsed.text;
               input.emit({ type: 'task.message', message: { kind: 'output', channel: 'assistant', text: parsed.text } });
            }
            for (const message of parsed.messages) {
               const event = message.type === 'task.message' ? message.message : null;
               if (event?.kind === 'tool.started') {
                  if (started.has(event.toolCallId)) continue;
                  started.add(event.toolCallId);
               }
               if (event?.kind === 'tool.completed' && !started.has(event.toolCallId)) {
                  // Vibe reported the call only once it settled: record the
                  // start first, so the run log names the tool.
                  started.add(event.toolCallId);
                  input.emit({
                     type: 'task.message',
                     message: { kind: 'tool.started', toolCallId: event.toolCallId, name: parsed.toolName ?? 'unknown' },
                  });
               }
               input.emit(message);
            }
            if (parsed.usage) input.emit(parsed.usage);
            if (parsed.failure) {
               // Stop the CLI before reporting: a policy stop must not leave it running.
               child.kill();
               throw new RuntimeAdapterError(parsed.failure.code, parsed.failure.message, parsed.failure.retryable);
            }
         }
         const exit = await child.exited;
         host.throwIfToolsUnreachable();
         if (input.signal.aborted) {
            throw new RuntimeAdapterError('RUNTIME_CANCELLED', 'The Vibe CLI was stopped.', false);
         }
         if (exit.code !== 0 && text === '') {
            throw new RuntimeAdapterError('RUNTIME_ERROR', exit.stderr || `Vibe CLI exited ${exit.code ?? 'without a status'}.`, true);
         }
      } finally {
         input.signal.removeEventListener('abort', stop);
         this.#active.delete(tracked);
         await restoreProjectConfig(projectVibeDir, projectConfigPath, hadVibeDir, priorConfig);
         await host.close();
      }
      return { text, sessionId: sessionId || input.envelope.runId };
   }

   /**
    * Writes `.vibe/config.toml` into the run's checkout so Vibe (with --trust)
    * loads Berry's MCP server. The file is removed when the run ends.
    */
   async #writeProjectConfig(dir: string, path: string, socketPath: string): Promise<void> {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // `command` is the interpreter and `args` follow it, as in argv[1..]:
      // repeating the interpreter here makes node run its own binary as a
      // script, the bridge never starts, and Vibe reports mcp_transport_failed.
      const launch = bridgeLaunch('line', socketPath);
      const argv = tomlArray(launch.args);
      // Vibe expects [[mcp_servers]] with a `transport` discriminator field.
      // The allowlist is written here as well as passed as flags, so a Vibe
      // build that reads one and not the other still runs only Berry's tools.
      const toml = [
         `enabled_tools = ${tomlArray([...MISTRAL_ENABLED_TOOLS])}`,
         `disabled_tools = ${tomlArray([...MISTRAL_DISABLED_TOOLS])}`,
         '',
         '[[mcp_servers]]',
         'name = "berry"',
         'transport = "stdio"',
         `command = ${tomlString(launch.command)}`,
         `args = ${argv}`,
         '',
      ].join('\n');
      await writeFile(path, toml);
   }

   #assertLogin(credential: RuntimeCredential | null): asserts credential is RuntimeCredential {
      if (!credential || credential.type !== 'oauth' || credential.token !== MISTRAL_CLI_LOGIN) {
         throw new RuntimeAdapterError(
            'AUTH_REQUIRED',
            'Connect Mistral in AI Runtimes. Berry uses the Vibe CLI login on this workstation.',
            false
         );
      }
   }

   #assertIsolated(): void {
      if (this.#principalIsolation === 'shared_process') {
         throw new RuntimeAdapterError('RUNTIME_ISOLATION_REQUIRED', 'Mistral Vibe runs as its own process on the user workstation.', false);
      }
   }

   #isolatedAvailability(): RuntimeAvailability {
      return {
         available: false,
         version: null,
         reason: 'Mistral Vibe runs as its own process on the user workstation.',
         protocolVersion: 1,
         principalIsolation: this.#principalIsolation,
      };
   }

   #missing(): RuntimeAvailability {
      return {
         available: false,
         version: null,
         reason: 'vibe is not installed on this workstation.',
         protocolVersion: 1,
         principalIsolation: this.#principalIsolation,
      };
   }
}

/**
 * Undoes the per-run `.vibe/config.toml`. A `.vibe/` Berry created goes
 * entirely, with anything Vibe wrote into it, so none of it is delivered with
 * the run's commit; a repository's own `.vibe/` keeps its config.toml.
 */
async function restoreProjectConfig(dir: string, path: string, hadDir: boolean, prior: Buffer | null): Promise<void> {
   try {
      if (!hadDir) {
         await rm(dir, { recursive: true, force: true });
      } else if (prior !== null) {
         await writeFile(path, prior);
      } else {
         await rm(path, { force: true });
      }
   } catch {
      // Best effort: the checkout is per run.
   }
}

export function spawnMistralProcess(spec: MistralSpawn): MistralChild {
   const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe'] });
   child.stdin.on('error', () => undefined);
   child.stdin.end(spec.stdin);
   let error: Error | null = null;
   const stderr: string[] = [];
   child.on('error', (cause) => {
      error = cause;
   });
   child.stderr.on('data', (chunk: Buffer | string) => {
      stderr.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
   });
   return {
      async *lines() {
         let buffer = '';
         for await (const chunk of child.stdout) {
            buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
            let newline = buffer.indexOf('\n');
            while (newline !== -1) {
               const line = buffer.slice(0, newline).trim();
               buffer = buffer.slice(newline + 1);
               if (line) yield line;
               newline = buffer.indexOf('\n');
            }
         }
         const rest = buffer.trim();
         if (rest) yield rest;
      },
      exited: new Promise((resolve) => {
         child.on('close', (code) => resolve({ code, error, stderr: redact(stderr.join('')).slice(-500) }));
      }),
      kill() {
         child.kill('SIGTERM');
      },
   };
}

function realVibeHome(): string {
   const configured = process.env.VIBE_HOME;
   if (typeof configured === 'string' && configured.trim() !== '') return configured;
   return join(homedir(), '.vibe');
}

function childEnvironment(vibeHome?: string): Record<string, string> {
   const env: Record<string, string> = {};
   for (const name of INHERITED) {
      const value = process.env[name];
      if (value) env[name] = value;
   }
   // Never forward an API key: the subscription session login must own the run.
   delete env.MISTRAL_API_KEY;
   // A run points Vibe at the private per-run home. A probe leaves VIBE_HOME
   // as inherited.
   if (vibeHome !== undefined) env.VIBE_HOME = vibeHome;
   return env;
}

function apiKeyInEnvironment(): boolean {
   const key = process.env.MISTRAL_API_KEY;
   return typeof key === 'string' && key.trim() !== '';
}

function randomSuffix(): string {
   return `${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
}

function promptFor(input: AgentProcessRun): string {
   const transcript = input.envelope.transcript
      .map((message) => `${message.role}: ${message.text}`)
      .join('\n');
   const restored = transcript === '' ? '' : `Conversation restored by Berry before this turn:\n${transcript}\n\n`;
   return `${restored}${input.envelope.agent.instructions}\n\n${input.envelope.task.prompt}${runtimeTurnNoteFor(input.envelope, 'berry__list_run_tools')}`;
}

function tomlString(value: string): string {
   return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function tomlArray(values: string[]): string {
   return `[${values.map(tomlString).join(', ')}]`;
}

/** Effect states in which Vibe refused or failed a call, so it did not run. */
const SETTLED_REFUSED = new Set(['failed', 'error', 'rejected', 'denied']);

/** Vibe's default model when the catalog cannot be read. */
const DEFAULT_MODEL: RuntimeModel = { id: 'default', name: 'Vibe (CLI default)', reasoning: null, tools: true, policy: null };

interface ParsedLine {
   sessionId: string | null;
   text: string;
   messages: LifecycleEvent[];
   usage: LifecycleEvent | null;
   failure: { code: 'RUNTIME_ERROR' | 'QUOTA_EXHAUSTED' | 'RUNTIME_PROTOCOL'; message: string; retryable: boolean } | null;
   /**
    * The ledger name of the tool a settled effect ran. Vibe often reports a
    * call only once it has finished, so the run uses this to record the start
    * it never saw; without it the run log lists nameless tool results.
    */
   toolName?: string;
}

/**
 * Vibe's `streaming` output is newline-delimited JSON. Event types:
 * - `message` with `role: "assistant"` and `content[]` — text or tool calls
 * - `message` with `role: "user"` — the prompt echo
 * - `reasoning` — model thinking
 * - `effect` — tool execution with `detail.toolName`, `state.status`
 */
export function readEvent(line: string, model: string): ParsedLine | null {
   let parsed: unknown;
   try {
      parsed = JSON.parse(line);
   } catch {
      return null;
   }
   if (!parsed || typeof parsed !== 'object') return null;
   const record = parsed as Record<string, unknown>;
   const type = typeof record.type === 'string' ? record.type : '';
   const sessionId = typeof record.sessionId === 'string' ? record.sessionId : null;

   if (type === 'message') {
      const role = typeof record.role === 'string' ? record.role : '';
      if (role !== 'assistant') return { sessionId, text: '', messages: [], usage: null, failure: null };
      const content = Array.isArray(record.content) ? record.content : [];
      let text = '';
      const messages: LifecycleEvent[] = [];
      for (const block of content) {
         if (!block || typeof block !== 'object') continue;
         const part = block as Record<string, unknown>;
         if (part.type === 'text' && typeof part.text === 'string' && part.text !== '') {
            text += part.text;
         }
         if (part.type === 'tool_use' || part.type === 'tool_call') {
            const id = typeof part.id === 'string' ? part.id : '';
            const rawName = typeof part.name === 'string' ? part.name : '';
            if (id && rawName) {
               messages.push({
                  type: 'task.message',
                  message: { kind: 'tool.started', toolCallId: id, name: mistralLedgerName(rawName, part.input) },
               });
            }
         }
      }
      return { sessionId, text, messages, usage: null, failure: null };
   }

   if (type === 'effect') {
      const detail = (record.detail ?? {}) as Record<string, unknown>;
      const state = (record.state ?? {}) as Record<string, unknown>;
      const toolName = typeof detail.toolName === 'string' ? detail.toolName : '';
      const status = typeof state.status === 'string' ? state.status : '';
      const effectId = typeof record.id === 'string' ? record.id : '';
      // A refused call (an unknown or disabled tool) is reported as failed and
      // is fine. A forbidden built-in that runs or ran means the allowlist
      // did not hold: stop the run.
      if (toolName && !SETTLED_REFUSED.has(status) && mistralForbiddenTool(toolName)) {
         return {
            sessionId, text: '', messages: [], usage: null,
            failure: {
               code: 'RUNTIME_PROTOCOL',
               message: `Vibe ran its own \`${toolName.slice(0, 80)}\` tool, which Berry does not allow. The run was stopped. Update Vibe, or report this to Berry.`,
               retryable: false,
            },
         };
      }
      if (toolName && effectId) {
         const ledgerName = mistralLedgerName(toolName, detail.input);
         if (status === 'completed' || status === 'success' || status === 'succeeded') {
            return {
               sessionId, text: '', usage: null, failure: null, toolName: ledgerName,
               messages: [{ type: 'task.message', message: { kind: 'tool.completed', toolCallId: effectId, succeeded: true } }],
            };
         }
         if (status === 'failed' || status === 'error' || status === 'rejected' || status === 'denied') {
            return {
               sessionId, text: '', usage: null, failure: null, toolName: ledgerName,
               messages: [{ type: 'task.message', message: { kind: 'tool.completed', toolCallId: effectId, succeeded: false } }],
            };
         }
         // running/pending — record the start
         return {
            sessionId, text: '', usage: null, failure: null,
            messages: [{ type: 'task.message', message: { kind: 'tool.started', toolCallId: effectId, name: mistralLedgerName(toolName, detail.input) } }],
         };
      }
      // Non-tool effects (tool discovery etc.) — check for errors
      const error = state.error as Record<string, unknown> | undefined;
      if (error && typeof error.message === 'string') {
         const msg = error.message;
         const quota = /quota|rate limit|usage limit|insufficient|402|429/i.test(msg);
         return {
            sessionId, text: '', messages: [], usage: null,
            failure: { code: quota ? 'QUOTA_EXHAUSTED' : 'RUNTIME_ERROR', message: msg.slice(0, 500), retryable: quota },
         };
      }
      return null;
   }

   if (type === 'reasoning') {
      return null; // thinking — not forwarded as text
   }

   // Usage may appear as a top-level event or embedded in the session
   if (type === 'usage' || type === 'done' || type === 'end') {
      const err = typeof record.error === 'string' ? record.error : '';
      if (err) {
         const quota = /quota|rate limit|usage limit|insufficient/i.test(err);
         return {
            sessionId, text: '', messages: [],
            usage: usageEvent(record.usage, model),
            failure: { code: quota ? 'QUOTA_EXHAUSTED' : 'RUNTIME_ERROR', message: err.slice(0, 500), retryable: quota },
         };
      }
      return { sessionId, text: '', messages: [], usage: usageEvent(record.usage ?? record, model), failure: null };
   }

   return null;
}

function usageEvent(value: unknown, model: string): LifecycleEvent | null {
   if (!value || typeof value !== 'object') return null;
   const source = value as Record<string, unknown>;
   const whole = (key: string): number => {
      const item = source[key];
      return typeof item === 'number' && Number.isFinite(item) && item >= 0 ? Math.floor(item) : 0;
   };
   const inputTokens = whole('input_tokens') || whole('prompt_tokens');
   const outputTokens = whole('output_tokens') || whole('completion_tokens');
   const cacheReadTokens = whole('cached_input_tokens') || whole('cache_read_input_tokens');
   const cacheWriteTokens = whole('cache_creation_input_tokens');
   if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0) return null;
   return {
      type: 'task.usage',
      usage: {
         eventId: 'vibe-response',
         model,
         inputTokens,
         outputTokens,
         cacheReadTokens,
         cacheWriteTokens,
         reportedCostMicros: null,
      },
   };
}

function redact(text: string): string {
   return text.replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').replace(/mistral-[A-Za-z0-9_-]+/gi, '[redacted]');
}
