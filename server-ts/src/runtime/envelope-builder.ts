import { z } from 'zod';
import type { Sql } from '../db/pool.ts';
import type { RunMemory } from '../agentcore/memory.ts';
import { priorWorkPrompt } from '../agentcore/memory.ts';
import type { GitHubClient } from '../integrations/github.ts';
import type { GitLabClient } from '../integrations/gitlab.ts';
import type { Sealer } from '../integrations/sealing.ts';
import { branchName, parseRepository, repositoryParts } from '../agents/checkout.ts';
import { permissionsOf } from '../agents/permissions.ts';
import { buildMessage, lastRejection, runPolicy } from '../agents/prompt.ts';
import { repositoryForIssue, type RepositoryContext } from '../agents/repository-context.ts';
import { loadIssue } from '../agents/repository-run.ts';
import { toolsForAgentRow } from '../organization/enforcement.ts';
import { ceilPermissions, ceilTools, ceilTurns, loopPolicyForRun } from '../autopilots/policy.ts';
import type { Dispatch } from '../runs/ledger.ts';
import { CLAUDE_CLI_LOGIN, CODEX_CLI_LOGIN, CURSOR_CLI_LOGIN, GEMINI_CLI_LOGIN, GROK_CLI_LOGIN, KIMI_CLI_LOGIN, KIRO_CLI_LOGIN, QODER_CLI_LOGIN, type McpServerRef, type RepoPlan, type TaskEnvelope, type TranscriptMessage } from './envelope.ts';
import { runtimeSessionIdFor, sessionKeyFor } from './session-id.ts';
import { buildTranscript } from './transcript.ts';
import { findMerge, mergePrompt, planMerge, type MergePlan } from './merge-plan.ts';
import { envelopeSkill, loadAgentExtensions, type EnvelopeSkill, type ExtensionDeps } from '../agents/extensions.ts';
import { pluginMcpServers } from '../plugins/mcp.ts';
import { parseMentions } from '../work/mentions.ts';
import type { PluginContainers } from '../plugins/containers.ts';
import type { PluginRepository } from '../plugins/repository.ts';
import type { PluginRuntimeStore } from '../plugins/runtime-store.ts';
import { parseContract } from '../organization/contract.ts';
import { catalogRole } from '../organization/catalog.ts';
import type { RoleKey } from '../organization/contract.ts';
import type { Tier } from '../agents/model-tiers.ts';
import { COMPACT_THRESHOLD_TOKENS } from '../agents/runtime/adapter-tuning.ts';
import { lessonsForRepository } from '../runs/learning.ts';
import { invokedSkillNames, requiredSkillsContract } from '../skills/invoke.ts';
import { findAiRuntime, type AiRuntimeId } from './ai-runtime-catalog.ts';
import type { RuntimeCredential } from '../agents/runtime/adapters/types.ts';
import { handoffPath } from '../runs/handoff.ts';
import { chatWorkspaceNote, loadWorkspaceOverview } from './workspace-overview.ts';

/** How much of the tasks around a task goes into its prompt: enough to know the goal and the answers, not their history. */
const RELATED_PARENT_CHARS = 1500;
const RELATED_CHILD_CHARS = 600;
const RELATED_CHILDREN = 12;

/** How much of a blocking task's handoff is carried into the next prompt. */
const HANDOFF_CHARS = 2500;

export { chatWorkspaceNote } from './workspace-overview.ts';

export interface BlockerHandoff {
   identifier: string;
   title: string;
   body: string;
}

/**
 * What this run's checkout was unpacked from. A run on a branch that already
 * exists holds that branch, not the default branch, and a merge run holds both.
 */
export type Checkout =
   | { from: 'default'; baseBranch: string }
   | { from: 'task_branch'; branch: string; baseBranch: string }
   | { from: 'merge'; branch: string; baseBranch: string };

/**
 * The tasks this one waits on, and what that means for the checkout. A QA run
 * spent fifteen minutes polling `git status` for the task it depended on,
 * whose commits were on that task's own branch and could never appear.
 *
 * Berry's own words, so they are not fenced. The handoffs those tasks wrote
 * are another agent's, and go through `dependencyHandoffs` instead.
 */
export function dependencyNote(
   dependencies: TaskEnvelope['task']['dependencies'],
   checkout: Checkout | null = null
): string | null {
   const waitsOn = dependencies.filter((dependency) => dependency.direction === 'depends_on');
   if (waitsOn.length === 0) return null;
   return (
      'This task depends on:\n' +
      waitsOn.map((dependency) => `- ${dependency.identifier} (${dependency.status}): ${dependency.title}`).join('\n') +
      `\n${checkoutSentence(checkout)} ` +
      'Work on those tasks that is not in that commit stays on their own branches and does not appear in your ' +
      'workspace while this run lasts, so do not wait or poll for it. Build on what the checkout holds. When this ' +
      'task cannot be done without work that is not there, stop and say so: call report_blocked. Name the task ' +
      'you need, the exact file, interface or decision that is missing, and where you looked. A local problem — ' +
      'a busy port, a failed check — is not a hold; finish the run. Berry starts this task again once that task ' +
      'is done. In your report, say which of those tasks\' work you used and where you found it.'
   );
}

function checkoutSentence(checkout: Checkout | null): string {
   if (!checkout) return 'This run has no checkout of the repository.';
   switch (checkout.from) {
      case 'default':
         return `Your checkout holds the default branch, ${checkout.baseBranch}, as it was when this run started.`;
      case 'task_branch':
         return (
            `Your checkout holds this task's branch, ${checkout.branch}, as it was when this run started. It has ` +
            `what ${checkout.baseBranch} held when the branch was cut or last brought up to date, and nothing newer.`
         );
      case 'merge':
         return (
            `Your checkout holds ${checkout.baseBranch} as it was when this run started, with this task's branch, ` +
            `${checkout.branch}, to be merged into it.`
         );
   }
}

/** The handoffs of the tasks this one waits on, as evidence for the prompt. Null when there are none. */
export function dependencyHandoffs(handoffs: BlockerHandoff[]): string | null {
   if (handoffs.length === 0) return null;
   return handoffs
      .map((handoff) => {
         const body = handoff.body.trim();
         const clipped = body.length <= HANDOFF_CHARS ? body : `${body.slice(0, HANDOFF_CHARS).trimEnd()} […]`;
         return `${handoff.identifier} (${handoff.title}), ${handoffPath(handoff.identifier, handoff.title)}:\n${clipped}`;
      })
      .join('\n\n');
}

export interface CompletionSpec {
   purpose: string;
   system: string;
   jsonSchema: Record<string, unknown> | null;
   model: string | null;
   /** A multi-turn exchange before the prompt (chat replies). */
   transcript?: TranscriptMessage[];
   /** The task an AutoGate review call was for, so its console can list it. */
   issueId?: string;
}

export class AiRuntimeEnvelopeError extends Error {
   override readonly name = 'AiRuntimeEnvelopeError';
   readonly code: string;
   readonly retryable: boolean;

   constructor(code: string, message: string, retryable: boolean, options?: ErrorOptions) {
      super(message, options);
      this.code = code;
      this.retryable = retryable;
   }
}

export interface TaskRow {
   runId: string;
   workspaceId: string;
   agentId: string;
   issueId: string | null;
   boardId: string | null;
   chatSessionId: string | null;
   kind: 'agent' | 'completion';
   source: string;
   prompt: string | null;
   /** A chat run's chosen repository, `owner/name`. Null when none was chosen. */
   repository: string | null;
   /** A step-limit handover: a new session, and no restored conversation. */
   fresh: boolean;
   completionSpec: CompletionSpec | null;
   runtimeId: string | null;
   /** The personal AI adapter snapshot, distinct from the compute runtime above. */
   aiRuntimeId: AiRuntimeId | null;
   aiModelId: string | null;
   aiRuntimeAgent: string | null;
   aiRuntimeConnectionId: string | null;
   aiRuntimeUserId: string | null;
   aiRuntimeAccountId: string | null;
   aiRuntimeAccountName: string | null;
   requestedBy: string | null;
}

export interface AgentConfig {
   maxTurns?: number;
   maxOutputTokens?: number;
   id: string;
   name: string;
   instructions: string;
   model: string;
   /** Who serves `model`, or null when the agent names none. */
   modelProvider: string | null;
   /**
    * The tier the agent runs on when it names no model: its own
    * (`agents.model_tier`), else its contract's, else its role's in the
    * catalogue, else BerryLow for an agent outside the organization.
    */
   tier: Tier;
   /** The model a run falls back to when the first choice fails. */
   fallbackModel: string | null;
   permissions: string[];
   /** The tools this agent's role contract allows; null outside the organization. */
   tools: string[] | null;
   runtimeProfileId: string | null;
}

/** What the server needs after the runtime pushed, to open the pull request. */
export interface DeliveryPlan {
   /** Absent on a plan stored before GitLab runs: GitHub. */
   provider?: 'github' | 'gitlab';
   fullName: string;
   defaultBranch: string;
   branch: string;
   reference: string;
   title: string;
   mergeRequiresApproval: boolean;
   mayOpenPullRequest: boolean;
}

export interface EnvelopeDeps {
   maxTokens?: number | null;
   sql: Sql;
   /** `BERRY_PUBLIC_URL`: where the runtime calls the Berry tool API. */
   publicUrl: string;
   /** Opens a user-owned runtime credential only while building that user's task envelope. */
   runtimeCredential?: ((input: {
      workspaceId: string;
      runtimeId: AiRuntimeId;
      connectionId: string;
      userId: string;
      accountId: string | null;
   }) => Promise<RuntimeCredential>) | undefined;
   defaultModel: string;
   memory: RunMemory;
   sealer: Sealer | null;
   /** `owner` is the account holding the repository: a workspace with several accounts mints the right token by it. */
   gitCredential?: ((workspaceId: string, owner?: string | null) => Promise<{ username: string; password: string; canPush?: boolean }>) | undefined;
   github: (token: string) => GitHubClient;
   /** The workspace's GitLab connection, for a task whose repository is on GitLab. Absent: none is configured. */
   gitlab?: ((workspaceId: string) => Promise<GitLabClient>) | undefined;
   /**
    * The agent's skills, MCP servers and env (workstream D).
    * Absent: the agent carries none of them.
    */
   extensions?: Omit<ExtensionDeps, 'sql'> | undefined;
   /**
    * The workspace's enabled plugins' MCP servers, approved tools only
    * (workstream G). `ttlMs` bounds the plugin token minted into each
    * envelope. Absent: an agent carries no plugin tools.
    */
   plugins?: { plugins: PluginRepository; runtime: PluginRuntimeStore; ttlMs: number; containers?: PluginContainers | null } | undefined;
   /** Servers left out for want of a gateway, by name only. */
   onSkipped?: ((names: string[]) => void) | undefined;
   /** Where a failure that does not stop the run is reported. */
   onError?: ((message: string, error: unknown) => void) | undefined;
}

export async function loadTask(sql: Sql, runId: string): Promise<TaskRow> {
   const [row] = await sql`
      SELECT id, workspace_id, agent_id, issue_id, board_id, chat_session_id, kind, source,
             prompt, completion_spec, runtime_id, origin, ai_runtime_key, ai_model_id,
             ai_runtime_agent, ai_runtime_connection_id, ai_runtime_user_id, ai_runtime_account_id,
             ai_runtime_account_name, requested_by
        FROM runs WHERE id = ${runId}`;
   if (!row) throw new Error(`run ${runId} does not exist`);
   const origin = row.origin;
   const completionSpec = (row.completion_spec as CompletionSpec | null) ?? null;
   const provider = (value: unknown): string | null => (value as string | null) ?? null;
   const namedRepository =
      typeof origin === 'object' && origin !== null ? (origin as { repository?: unknown }).repository : null;
   return {
      runId: row.id as string,
      workspaceId: row.workspace_id as string,
      agentId: row.agent_id as string,
      issueId: (row.issue_id as string | null) ?? null,
      boardId: (row.board_id as string | null) ?? null,
      chatSessionId: (row.chat_session_id as string | null) ?? null,
      kind: row.kind as TaskRow['kind'],
      source: row.source as string,
      prompt: (row.prompt as string | null) ?? null,
      repository:
         typeof namedRepository === 'string' &&
         /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)+$/.test(namedRepository)
            ? namedRepository
            : null,
      fresh: typeof origin === 'object' && origin !== null && (origin as { fresh?: unknown }).fresh === true,
      completionSpec,
      runtimeId: (row.runtime_id as string | null) ?? null,
      aiRuntimeId: provider(row.ai_runtime_key) as AiRuntimeId | null,
      aiModelId: provider(row.ai_model_id),
      aiRuntimeAgent: provider(row.ai_runtime_agent),
      aiRuntimeConnectionId: provider(row.ai_runtime_connection_id),
      aiRuntimeUserId: provider(row.ai_runtime_user_id),
      aiRuntimeAccountId: provider(row.ai_runtime_account_id),
      aiRuntimeAccountName: provider(row.ai_runtime_account_name),
      requestedBy: (row.requested_by as string | null) ?? null,
   };
}

/**
 * Where a merge fix runs: a tier below its agent's. It only reconciles a
 * finished task with main, and on BerryMax those runs cost about $0.75 each
 * to resolve README prose. BerryLow has nothing below it.
 */
const TIER_BELOW: Record<Tier, Tier> = {
   berry_max: 'berry_xhigh',
   berry_xhigh: 'berry_high',
   berry_high: 'berry_mid',
   berry_mid: 'berry_low',
   berry_low: 'berry_low',
};

/**
 * The model a merge fix runs on, from the workspace's tier placements
 * (`workspace_tier_models`, entries `runtime/model`): the first model of the
 * same runtime on the tier below the agent's.
 *
 * Only when the run's model is one the agent's own tier placed on that
 * runtime: a model a person picked for the task or its project is theirs to
 * keep. Null — keep the agent's model and tier — when the agent is already
 * on the lowest tier or the tier below has no model on this runtime, since
 * the run must stay on the connection it was admitted with.
 */
export function mergeFixPlacement(
   placements: Partial<Record<Tier, unknown>>,
   runtimeId: string,
   model: string,
   tier: Tier
): { model: string; tier: Tier } | null {
   const below = TIER_BELOW[tier];
   if (below === tier) return null;
   const prefix = `${runtimeId}/`;
   const onRuntime = (value: unknown): string[] =>
      (Array.isArray(value) ? value : []).flatMap((entry) =>
         typeof entry === 'string' && entry.startsWith(prefix) && entry.length > prefix.length ? [entry.slice(prefix.length)] : []
      );
   if (!onRuntime(placements[tier]).includes(model)) return null;
   const cheaper = onRuntime(placements[below])[0];
   return cheaper ? { model: cheaper, tier: below } : null;
}

/** People's comments a run's prompt carries; `read_task` returns every comment. */
const PEOPLE_COMMENTS = 10;

export class EnvelopeBuilder {
   readonly #deps: EnvelopeDeps;

   constructor(deps: EnvelopeDeps) {
      this.#deps = deps;
   }

   async build(input: { task: TaskRow; dispatch: Dispatch | null; token: string; companion?: boolean }): Promise<{
      envelope: TaskEnvelope;
      delivery: DeliveryPlan | null;
      model: string;
      /** The tier that chose `model` (ADR-0017); null when a model was named. */
      tier: Tier | null;
   }> {
      const { task } = input;
      const agent = await this.#underLoopPolicy(task.runId, await this.#agent(task.agentId));
      // Once the agent is known these depend on nothing of each other, so
      // they are read together rather than one after another. A completion
      // carries no transcript, and a fresh continuation restores none.
      const [profile, selected, extensions, transcript] = await Promise.all([
         this.#profile(agent.runtimeProfileId, task.workspaceId),
         this.#runtime(task),
         task.kind === 'agent' && this.#deps.extensions
            ? loadAgentExtensions(
                 { sql: this.#deps.sql, ...this.#deps.extensions },
                 { workspaceId: task.workspaceId, agentId: task.agentId, issueId: task.issueId }
              )
            : null,
         task.kind === 'completion' || task.fresh
            ? ([] as TranscriptMessage[])
            : buildTranscript(this.#deps.sql, {
                 agentId: task.agentId, issueId: task.issueId, chatSessionId: task.chatSessionId, excludeRunId: task.runId,
              }),
      ]);
      if (extensions && extensions.skipped.length > 0) this.#deps.onSkipped?.(extensions.skipped);
      const [mergeFix, attached] = await Promise.all([
         selected ? this.#mergeFixModel(task, agent, selected.id, selected.model) : null,
         this.#mcpServers(task, extensions?.mcpServers ?? []),
      ]);
      const runtime = selected && mergeFix ? { ...selected, model: mergeFix.model } : selected;
      const baseSessionKey = sessionKeyFor({
         kind: task.kind, runId: task.runId, agentId: task.agentId, issueId: task.issueId, chatSessionId: task.chatSessionId,
         ...(task.fresh ? { fresh: true } : {}),
      });
      // A personal runtime session belongs to its connection as well as the
      // agent/task. Two people running the same task must never share the
      // provider process's transcript, files, or account state.
      const sessionKey = runtime && task.aiRuntimeConnectionId
         ? `${baseSessionKey}:connection:${task.aiRuntimeConnectionId}`
         : baseSessionKey;
      const { model, tier, fallback } = runtime
         ? { model: runtime.model, tier: mergeFix?.tier ?? null, fallback: null }
         : await this.#model(task, agent, profile.model);
      // An agent task carries its extensions (loaded above); a completion is
      // one model call and carries none.
      const instructions = agent.instructions;

      const base = {
         runId: task.runId,
         ...(runtime ? { runtime: { ...runtime, tuning: await this.#tuning(task.workspaceId, tier) } } : {}),
         sessionKey,
         runtimeSessionId: runtimeSessionIdFor(sessionKey),
         agent: {
            name: agent.name,
            instructions,
            model,
            ...(fallback ? { fallbackModel: fallback } : {}),
            // EnvelopeSkill and EnvelopeMcpServer are SkillRef and McpServerRef
            // field for field: no mapping, and tsc refuses a drift.
            skills: extensions?.skills ?? [],
            mcpServers: attached.servers,
            permissions: agent.permissions,
            tools: agent.tools,
            maxTokens: this.#deps.maxTokens ?? null,
            ...(agent.maxTurns ? { maxTurns: agent.maxTurns } : {}),
            ...(agent.maxOutputTokens ? { maxOutputTokens: agent.maxOutputTokens } : {}),
            temperature: null,
         },
         // The runtime profile's env first; the agent's own env wins a clash.
         env: { ...profile.env, ...(extensions?.env ?? {}) },
         berry: { apiUrl: this.#deps.publicUrl, token: input.token },
      };
      if (task.kind === 'completion') {
         const spec = task.completionSpec ?? { purpose: 'completion', system: '', jsonSchema: null, model: null };
         return {
            model,
            tier,
            delivery: null,
            envelope: {
               ...base,
               kind: 'completion',
               task: { prompt: task.prompt ?? '', issue: null, comments: [], dependencies: [], projectResources: [], priorWork: null },
               transcript: spec.transcript ?? [],
               repo: null,
               completion: { system: spec.system, jsonSchema: spec.jsonSchema },
            },
         };
      }

      // A fresh continuation keeps the summary in its instructions and none of
      // the conversation that filled the limit: `transcript` is empty for it.

      if (!task.issueId) {
         // A chat task: the prompt is the message, plus an open-work snapshot
         // so a summary does not spend the run listing. A skill the message
         // names is carried on this run. A chosen repository is checked out
         // read-only, so the answer is about that codebase.
         const chat = await this.#chatSkills(task.workspaceId, task.prompt ?? '', extensions?.skills ?? []);
         const [repo, overview] = await Promise.all([
            this.#chatRepository(task, agent),
            loadWorkspaceOverview(this.#deps.sql, task.workspaceId),
         ]);
         return {
            model,
            tier,
            delivery: null,
            envelope: {
               ...base,
               agent: { ...base.agent, skills: chat.skills },
               kind: 'agent',
               task: {
                  prompt: `${chat.prompt}\n\n${chatWorkspaceNote(overview)}`,
                  issue: null,
                  comments: [],
                  dependencies: [],
                  projectResources: task.repository
                     ? [{ title: task.repository, url: `https://github.com/${task.repository}`, content: null }]
                     : [],
                  priorWork: null,
               },
               transcript,
               repo,
               completion: null,
            },
         };
      }

      // An issue task always carries its issue, claimed or not: a caller that
      // builds an envelope without the ledger's claim (a preview, a retry
      // path) still gets the issue prompt rather than a bare message.
      const dispatch = input.dispatch ?? (await this.#readDispatch(task.runId));
      const [related, reviewFeedback, recalled, loadedComments, dependencies, handoffs, projectResources, checkedOut] = await Promise.all([
         this.#related(dispatch.issueId),
         lastRejection(this.#deps.sql, dispatch.issueId),
         // The transcript already carries this agent's earlier turns on the
         // task; recalled memory would say the same things a second time.
         transcript.length > 0 ? [] : this.#deps.memory.recall({ agentId: task.agentId, issueId: dispatch.issueId }),
         this.#comments(dispatch.issueId),
         this.#dependencies(dispatch.issueId),
         this.#handoffs(dispatch.issueId),
         this.#projectResources(dispatch.issueId, task.workspaceId),
         input.companion
            ? { repo: null, delivery: null, empty: false as const, checkout: null, workGone: false }
            : this.#repository(task, dispatch, agent),
      ]);
      const priorWork = priorWorkPrompt(recalled, transcript);
      const { repo, delivery, empty, checkout, workGone } = checkedOut;
      // What earlier runs on this repository had to find out (runs/learning.ts):
      // a pattern two runs hit, carried into this run's prompt.
      const lessons = repo && !repo.readOnly
         ? await lessonsForRepository(this.#deps.sql, task.workspaceId, repo.fullName).catch(() => [] as string[])
         : [];
      const note = dependencyNote(dependencies, checkout ?? null);
      const handed = dependencyHandoffs(handoffs);
      // A person's comment written after the last run is already the review
      // feedback; it is not carried twice.
      const { comments, people, olderPeople } = loadedComments;
      const direction = people.filter((comment) => !(reviewFeedback && reviewFeedback.includes(comment.body.trim())));
      return {
         model,
         tier,
         delivery,
         envelope: {
            ...base,
            // The run's fixed policy ends the system prompt, where it is cached across runs.
            agent: { ...base.agent, instructions: base.agent.instructions + runPolicy({ repository: dispatch.repository, repositoryEmpty: empty, repositoryReadOnly: repo?.readOnly }) },
            kind: 'agent',
            task: {
               prompt: buildMessage({
                  ...dispatch,
                  reviewFeedback,
                  ...(related ? { related } : {}),
                  ...(note ? { dependencyNote: note } : {}),
                  ...(handed ? { dependencyHandoffs: handed } : {}),
                  ...(dependencies.some((dependency) => dependency.direction === 'depends_on')
                     ? {
                          blockerHandoffs: dependencies
                             .filter((dependency) => dependency.direction === 'depends_on')
                             .map((dependency) => ({ identifier: dependency.identifier, title: dependency.title })),
                       }
                     : {}),
                  ...(priorWork ? { priorWork } : {}),
                  ...(repo?.readOnly ? { repositoryReadOnly: true } : {}),
                  ...(empty ? { repositoryEmpty: true } : {}),
                  ...(workGone ? { earlierWorkGone: true } : {}),
                  ...(lessons.length > 0 ? { repositoryLessons: lessons } : {}),
                  skills: (extensions?.skills ?? []).map((skill) => ({ name: skill.name, description: skillDescription(skill) })),
                  ...(attached.plugins.length > 0 ? { plugins: attached.plugins } : {}),
                  ...(repo?.merge
                     ? { merge: mergePrompt({ baseBranch: repo.baseBranch, branch: repo.branch, conflicts: repo.merge.conflicts }) }
                     : {}),
                  // An agent's comments are run reports, and what they did is
                  // in the checkout and the recalled work. People's comments
                  // are direction, kept however many reports sit between them.
                  ...(direction.length > 0
                     ? { comments: direction.map(({ author, body, createdAt }) => ({ author, body, createdAt })) }
                     : {}),
                  ...(olderPeople ? { olderComments: true } : {}),
               }),
               issue: {
                  id: dispatch.issueId,
                  identifier: dispatch.issueIdentifier,
                  title: dispatch.issueTitle,
                  description: dispatch.issueDescription,
               },
               comments,
               dependencies,
               projectResources,
               priorWork,
            },
            // The earlier work the replayed conversation describes is gone:
            // the transcript is dropped with it, and the prompt says so.
            transcript: workGone ? [] : transcript,
            repo,
            completion: null,
         },
      };
   }

   /**
    * The agent's own servers, then the plugins this task named.
    *
    * Plugin tokens are minted here and only here, straight into the envelope
    * — the one place secrets are opened (spec §11) — and only for an agent
    * task: a completion is one model call and gets none. An issue task
    * carries the plugins its description mentions, and each of those offers
    * every tool its MCP server lists (or the tools an admin approved, when
    * the plugin names them). A chat names no task, so it keeps every enabled
    * plugin. A plugin whose server name an agent's own server already uses
    * is left out rather than shadowing it.
    */
   async #mcpServers(task: TaskRow, own: McpServerRef[]): Promise<{
      servers: McpServerRef[];
      plugins: { name: string; server: string }[];
   }> {
      const plugins = this.#deps.plugins;
      if (task.kind !== 'agent' || !plugins) return { servers: own, plugins: [] };
      let named: Set<string> | undefined;
      if (task.issueId) {
         const [row] = await this.#deps.sql`SELECT description FROM issues WHERE id = ${task.issueId}`;
         named = new Set(parseMentions((row?.description as string | null) ?? '').plugins);
      }
      const taken = new Set(own.map((server) => server.name));
      const fromPlugins = (await pluginMcpServers(
         { ...plugins, apiUrl: this.#deps.publicUrl },
         task.workspaceId,
         plugins.ttlMs,
         named
      )).filter((server) => !taken.has(server.name));
      return {
         servers: [
            ...own,
            ...fromPlugins.map((server) => ({
               name: server.name,
               url: server.url,
               transport: server.transport,
               headers: server.headers,
               allowedTools: server.allowedTools,
            })),
         ],
         plugins: fromPlugins.map((server) => ({ name: server.title, server: server.name })),
      };
   }

   /** The issue context `claimDispatch` reads, without the claim: building an envelope changes no run state. */
   async #readDispatch(runId: string): Promise<Dispatch> {
      const [row] = await this.#deps.sql`
         SELECT r.id, r.issue_id, r.board_id, r.agent_id,
                i.title, i.description, r.instructions, r.request_id, r.traceparent,
                b.workspace_id,
                -- The task's own repository (migration 262), not its project's.
                COALESCE(i.gitlab_project_path, i.github_repo_full_name, '') AS repository,
                berry_issue_identifier(b.workspace_id, i.number) AS identifier
           FROM runs AS r
           JOIN issues AS i ON i.id = r.issue_id
           JOIN boards AS b ON b.id = r.board_id
          WHERE r.id = ${runId}`;
      if (!row) throw new Error(`run ${runId} is not on an issue`);
      return {
         runId: row.id as string,
         issueId: row.issue_id as string,
         boardId: row.board_id as string,
         workspaceId: row.workspace_id as string,
         agentId: row.agent_id as string,
         issueTitle: row.title as string,
         issueDescription: (row.description as string | null) ?? null,
         issueIdentifier: row.identifier as string,
         instructions: (row.instructions as string | null) ?? null,
         repository: (row.repository as string) ?? '',
         requestId: (row.request_id as string | null) ?? '',
         traceParent: (row.traceparent as string | null) ?? '',
      };
   }

   /**
    * The per-run tuning every runtime maps onto its own settings: a compaction
    * threshold, and the tier's saved reasoning level when it names one (null
    * means "lowest the model offers", which each adapter reads from its own
    * catalogue).
    */
   async #tuning(workspaceId: string, tier: Tier | null): Promise<{ compactThresholdTokens: number; reasoning: string | null }> {
      const [row] = await this.#deps.sql<Array<{ settings: unknown }>>`
         SELECT settings FROM workspaces WHERE id = ${workspaceId}`;
      const settings = row?.settings;
      const overrides =
         settings && typeof settings === 'object' && !Array.isArray(settings)
            ? (settings as Record<string, unknown>).tierReasoning
            : null;
      const reasoning =
         tier && overrides && typeof overrides === 'object' && !Array.isArray(overrides)
            ? (overrides as Record<string, unknown>)[tier]
            : null;
      return {
         compactThresholdTokens: COMPACT_THRESHOLD_TOKENS,
         reasoning: typeof reasoning === 'string' && reasoning !== '' ? reasoning : null,
      };
   }

   async #runtime(
      task: TaskRow
   ): Promise<(NonNullable<TaskEnvelope['runtime']> & { model: string }) | null> {
      if (!task.aiRuntimeId) return null;
      const definition = findAiRuntime(task.aiRuntimeId);
      if (!definition || definition.availability !== 'available') {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_UNAVAILABLE',
            definition?.unavailableReason ?? `AI runtime ${task.aiRuntimeId} is unavailable.`,
            false
         );
      }
      if (definition.executionMode !== 'agent_process' && definition.executionMode !== 'direct_inference') {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_UNAVAILABLE',
            `${definition.name} cannot run this task.`,
            false
         );
      }
      if (!task.aiRuntimeConnectionId || !task.aiRuntimeUserId || !this.#deps.runtimeCredential) {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_AUTH_REQUIRED',
            `Reconnect ${definition.name} for your account before running this task.`,
            false
         );
      }
      let credential: RuntimeCredential;
      try {
         credential = await this.#deps.runtimeCredential({
            workspaceId: task.workspaceId,
            runtimeId: task.aiRuntimeId,
            connectionId: task.aiRuntimeConnectionId,
            userId: task.aiRuntimeUserId,
            accountId: task.aiRuntimeAccountId,
         });
      } catch (cause) {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_AUTH_EXPIRED',
            `${definition.name} could not use your account. Reconnect it and run the task again.`,
            false,
            { cause }
         );
      }
      if (definition.executionMode === 'direct_inference' && credential.type !== 'api_key') {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_AUTH_REQUIRED',
            `Reconnect ${definition.name} with an API token before running this task.`,
            false
         );
      }
      if (task.aiRuntimeId === 'claude' && (credential.type !== 'oauth' || credential.token !== CLAUDE_CLI_LOGIN)) {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_AUTH_REQUIRED',
            'Connect Claude in AI Runtimes. Berry uses the Claude CLI login on this workstation.',
            false
         );
      }
      if (task.aiRuntimeId === 'codex' && (credential.type !== 'oauth' || credential.token !== CODEX_CLI_LOGIN)) {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_AUTH_REQUIRED',
            'Connect Codex in AI Runtimes. Berry uses the Codex CLI login on this workstation.',
            false
         );
      }
      if (task.aiRuntimeId === 'grok' && (credential.type !== 'oauth' || credential.token !== GROK_CLI_LOGIN)) {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_AUTH_REQUIRED',
            'Connect Grok in AI Runtimes. Berry uses the Grok CLI login on this workstation.',
            false
         );
      }
      if (task.aiRuntimeId === 'kimi' && (credential.type !== 'oauth' || credential.token !== KIMI_CLI_LOGIN)) {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_AUTH_REQUIRED',
            'Connect Kimi in AI Runtimes. Berry uses the Kimi Code CLI login on this workstation.',
            false
         );
      }
      if (task.aiRuntimeId === 'cursor' && (credential.type !== 'oauth' || credential.token !== CURSOR_CLI_LOGIN)) {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_AUTH_REQUIRED',
            'Connect Cursor in AI Runtimes. Berry uses the Cursor CLI login on this workstation.',
            false
         );
      }
      if (task.aiRuntimeId === 'gemini-cli' && (credential.type !== 'oauth' || credential.token !== GEMINI_CLI_LOGIN)) {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_AUTH_REQUIRED',
            'Connect Gemini CLI in AI Runtimes. Berry uses the Google Code Assist login on this workstation.',
            false
         );
      }
      if (task.aiRuntimeId === 'qoder' && (credential.type !== 'oauth' || credential.token !== QODER_CLI_LOGIN)) {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_AUTH_REQUIRED',
            'Connect Qoder in AI Runtimes. Berry uses the Qoder CLI login on this workstation.',
            false
         );
      }
      if (task.aiRuntimeId === 'kiro' && (credential.type !== 'oauth' || credential.token !== KIRO_CLI_LOGIN)) {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_AUTH_REQUIRED',
            'Connect Kiro in AI Runtimes. Berry uses the Kiro CLI login on this workstation.',
            false
         );
      }
      const model = task.aiModelId ?? definition.defaultModel;
      if (!model) {
         throw new AiRuntimeEnvelopeError(
            'AI_RUNTIME_MODEL_REQUIRED',
            `Choose a model for ${definition.name} before running this task.`,
            false
         );
      }
      return {
         id: definition.id,
         executionMode: definition.executionMode,
         provider: definition.provider,
         billing: definition.billing,
         model,
         agent: task.aiRuntimeAgent,
         credential,
      };
   }

   /** A merge fix's cheaper model (`mergeFixPlacement`), or null to keep the run's own. */
   async #mergeFixModel(task: TaskRow, agent: AgentConfig, runtimeId: string, model: string): Promise<{ model: string; tier: Tier } | null> {
      if (task.kind !== 'agent' || task.source !== 'merge_fix') return null;
      const [row] = await this.#deps.sql`
         SELECT berry_max, berry_xhigh, berry_high, berry_mid, berry_low FROM workspace_tier_models
          WHERE workspace_id = ${task.workspaceId}`;
      if (!row) return null;
      return mergeFixPlacement(row as Partial<Record<Tier, unknown>>, runtimeId, model, agent.tier);
   }

   /**
    * The model a native task would run on: the completion's own model, else
    * the agent's, else its runtime profile's, else the server default.
    * Subscription runs take the model from the selected runtime instead.
    */
   async #model(
      task: TaskRow,
      agent: AgentConfig,
      profileModel: string | null
   ): Promise<{ model: string; tier: Tier | null; fallback: string | null }> {
      const completionModel = task.kind === 'completion' ? (task.completionSpec?.model ?? null) : null;
      return {
         model: completionModel ?? (agent.model || profileModel || this.#deps.defaultModel),
         tier: null,
         fallback: agent.fallbackModel,
      };
   }

   /**
    * Skills a chat message invoked, added to the ones the agent already carries,
    * and a prompt that requires the agent to follow them.
    */
   async #chatSkills(
      workspaceId: string,
      body: string,
      carried: EnvelopeSkill[]
   ): Promise<{ skills: EnvelopeSkill[]; prompt: string }> {
      const names = invokedSkillNames(body);
      if (names.length === 0 || !this.#deps.extensions) return { skills: carried, prompt: body };
      const found = await this.#deps.extensions.skills.byNames(workspaceId, names);
      const have = new Set(carried.map((skill) => skill.name));
      const skills = [
         ...carried,
         ...found.filter((skill) => !have.has(skill.name)).map((skill) => envelopeSkill(skill)),
      ];
      const required = names.flatMap((name) => {
         const skill = found.find((candidate) => candidate.name === name);
         return skill ? [skill] : [];
      });
      const prompt = required.length === 0 ? body : `${body}${requiredSkillsContract(required)}`;
      return { skills, prompt };
   }

   /**
    * The agent as a Loop's run may use it. Tools and turns come down to the
    * Loop's mode and budget; permissions too, because they decide whether
    * the checkout is writable and whether a branch or pull request is
    * delivered — a recommend-mode run keeps only `read_repository`. The
    * agent-tools mount enforces the same ceiling on every call; this keeps
    * the agent from being told about tools it would be refused.
    */
   async #underLoopPolicy(runId: string, agent: AgentConfig): Promise<AgentConfig> {
      const loop = await loopPolicyForRun(this.#deps.sql, runId);
      if (!loop) return agent;
      const maxTurns = ceilTurns(agent.maxTurns, loop.maxTurns);
      const { maxTurns: _agentTurns, ...rest } = agent;
      return {
         ...rest,
         ...(maxTurns !== undefined ? { maxTurns } : {}),
         tools: ceilTools(agent.tools, loop.accessMode),
         permissions: ceilPermissions(agent.permissions, loop.accessMode),
      };
   }

   async #agent(agentId: string): Promise<AgentConfig> {
      const [row] = await this.#deps.sql`
         SELECT id, name, instructions, model_name, model_provider, model_tier, fallback_model, permissions, runtime_profile_id, role_key, role_contract, manifest_limits
           FROM agents WHERE id = ${agentId} AND archived_at IS NULL`;
      if (!row) throw new Error(`agent ${agentId} does not exist`);
      const name = row.name as string;
      const contract = parseContract(row.role_contract);
      const manifest = z.object({
         maxTurns: z.number().int().positive().optional(),
         maxTokens: z.number().int().positive().optional(),
      }).parse(row.manifest_limits ?? {});
      const turns = [contract?.run_limits.max_turns, manifest.maxTurns].filter((value): value is number => value !== undefined);
      const output = [contract?.run_limits.max_output_tokens, manifest.maxTokens].filter((value): value is number => value !== undefined);
      return {
         ...(turns.length ? { maxTurns: Math.min(...turns) } : {}),
         ...(output.length ? { maxOutputTokens: Math.min(...output) } : {}),
         id: row.id as string,
         name,
         instructions:
            ((row.instructions as string | null) ?? '').trim() ||
            `You are ${name}, an agent working a task in Berry. Do the task you are given and report what you did.`,
         model: (row.model_name as string | null) ?? '',
         modelProvider: (row.model_provider as string | null) ?? null,
         tier:
            (row.model_tier as Tier | null) ??
            contract?.tier ??
            catalogRole((row.role_key as RoleKey | null) ?? ('' as RoleKey))?.tier ??
            'berry_low',
         fallbackModel: (row.fallback_model as string | null) ?? null,
         permissions: (row.permissions as string[] | null) ?? [],
         tools: toolsForAgentRow({ role_key: (row.role_key as string | null) ?? null, role_contract: row.role_contract }),
         runtimeProfileId: (row.runtime_profile_id as string | null) ?? null,
      };
   }

   async #profile(profileId: string | null, workspaceId: string): Promise<{ env: Record<string, string>; model: string | null }> {
      if (!profileId) return { env: {}, model: null };
      // Scoped to the task's workspace: `agents.runtime_profile_id` is a plain
      // FK, so without this a mis-bound agent would open another tenant's env.
      const [row] = await this.#deps.sql`
         SELECT env_sealed, model_default FROM runtime_profiles
          WHERE id = ${profileId} AND workspace_id = ${workspaceId}`;
      if (!row) return { env: {}, model: null };
      const sealed = row.env_sealed as Buffer | null;
      const env = sealed && this.#deps.sealer ? (JSON.parse(this.#deps.sealer.open(sealed)) as Record<string, string>) : {};
      return { env, model: (row.model_default as string | null) ?? null };
   }

   /**
    * The latest comments, oldest first, for the envelope, and the latest that
    * people wrote, for the prompt. The envelope's window is the last 30; the
    * prompt's is the last `PEOPLE_COMMENTS` people wrote, counted apart so a
    * run of agent reports cannot push a person's correction out of it. Older
    * ones are a `read_task` away, and `olderPeople` says there are some.
    */
   async #comments(issueId: string): Promise<{
      comments: TaskEnvelope['task']['comments'];
      people: TaskEnvelope['task']['comments'];
      olderPeople: boolean;
   }> {
      const [rows, people] = await Promise.all([
         this.#deps.sql`
            SELECT c.body, c.created_at,
                   COALESCE(u.name, a.name, 'someone') AS author
              FROM comments AS c
              LEFT JOIN users AS u ON c.author_type = 'user' AND u.id = c.author_id
              LEFT JOIN agents AS a ON c.author_type = 'agent' AND a.id = c.author_id
             WHERE c.issue_id = ${issueId}
             ORDER BY c.created_at DESC LIMIT 30`,
         this.#deps.sql`
            SELECT c.body, c.created_at, COALESCE(u.name, 'someone') AS author
              FROM comments AS c
              LEFT JOIN users AS u ON u.id = c.author_id
             WHERE c.issue_id = ${issueId} AND c.author_type = 'user'
             ORDER BY c.created_at DESC LIMIT ${PEOPLE_COMMENTS + 1}`,
      ]);
      const shape = (row: (typeof rows)[number]) => ({
         author: row.author as string,
         body: row.body as string,
         createdAt: new Date(row.created_at as string).toISOString(),
      });
      return {
         comments: rows.reverse().map(shape),
         people: people.slice(0, PEOPLE_COMMENTS).reverse().map(shape),
         olderPeople: people.length > PEOPLE_COMMENTS,
      };
   }

   /**
    * The task this one was carved out of, and what its own sub-tasks came back
    * with, as text for the prompt. Short on purpose: a parent's goal and each
    * sub-task's summary, not their transcripts, because everything here is
    * paid for on every turn of the run. Null for a task with neither.
    */
   async #related(issueId: string): Promise<string | null> {
      const [parent] = await this.#deps.sql`
         SELECT berry_issue_identifier(pb.workspace_id, parent.number) AS identifier,
                parent.title, parent.description, parent.status::text AS status
           FROM issues AS me
           JOIN issues AS parent ON parent.id = me.parent_id AND parent.deleted_at IS NULL
           JOIN boards AS pb ON pb.id = parent.board_id
          WHERE me.id = ${issueId}`;
      const children = await this.#deps.sql`
         SELECT berry_issue_identifier(cb.workspace_id, child.number) AS identifier,
                child.title, child.status::text AS status,
                (SELECT run.summary FROM runs AS run
                  WHERE run.issue_id = child.id AND run.status = 'succeeded' AND run.summary IS NOT NULL
                  ORDER BY run.completed_at DESC NULLS LAST LIMIT 1) AS summary
           FROM issues AS child
           JOIN boards AS cb ON cb.id = child.board_id
          WHERE child.parent_id = ${issueId} AND child.deleted_at IS NULL
          ORDER BY child.created_at
          LIMIT ${RELATED_CHILDREN}`;
      if (!parent && children.length === 0) return null;
      const clip = (text: string | null, limit: number): string => {
         const flat = (text ?? '').trim();
         return flat.length <= limit ? flat : `${flat.slice(0, limit).trimEnd()} […]`;
      };
      const parts: string[] = [];
      if (parent) {
         parts.push(
            `This task is part of ${parent.identifier as string} (${parent.status as string}): ${parent.title as string}` +
               (parent.description ? `\n${clip(parent.description as string, RELATED_PARENT_CHARS)}` : '')
         );
      }
      if (children.length > 0) {
         parts.push(
            'Its sub-tasks:\n' +
               children
                  .map((child) => {
                     const summary = clip(child.summary as string | null, RELATED_CHILD_CHARS);
                     return `- ${child.identifier as string} (${child.status as string}): ${child.title as string}${summary ? `\n  Came back with: ${summary.replaceAll('\n', '\n  ')}` : ''}`;
                  })
                  .join('\n')
         );
      }
      return parts.join('\n\n');
   }

   /** Spec 2.2: the envelope carries the issue's dependencies (same query as the `list_dependencies` tool). */
   async #dependencies(issueId: string): Promise<TaskEnvelope['task']['dependencies']> {
      const rows = await this.#deps.sql`
         SELECT CASE WHEN edge.issue_id = ${issueId} THEN 'depends_on' ELSE 'blocks' END AS direction,
                other.title, other.status::text AS status,
                berry_issue_identifier(ob.workspace_id, other.number) AS identifier
           FROM issue_dependencies AS edge
           JOIN issues AS other
             ON other.id = CASE WHEN edge.issue_id = ${issueId} THEN edge.depends_on_issue_id ELSE edge.issue_id END
            AND other.deleted_at IS NULL
           JOIN boards AS ob ON ob.id = other.board_id
          WHERE edge.issue_id = ${issueId} OR edge.depends_on_issue_id = ${issueId}
          ORDER BY direction, identifier`;
      return rows.map((row) => ({
         identifier: row.identifier as string,
         title: row.title as string,
         status: row.status as string,
         direction: row.direction as 'depends_on' | 'blocks',
      }));
   }

   /**
    * The handoff posted on each task this one waits for, and on the tasks
    * those wait for.
    *
    * The run's comment is the copy the next prompt carries. An older note
    * whose body starts with `.handoffs/` or `HANDOFF.md` still counts. A file
    * saved only in object storage is unread when that store is down, and the
    * next agent would inventory the repository instead. The earliest handoff comes
    * first, so the foundation is read before the task that sits on it.
    */
   async #handoffs(issueId: string): Promise<BlockerHandoff[]> {
      const rows = await this.#deps.sql`
         WITH RECURSIVE blockers AS (
            SELECT edge.depends_on_issue_id AS id, 1 AS depth
              FROM issue_dependencies AS edge
             WHERE edge.issue_id = ${issueId}
            UNION
            SELECT edge.depends_on_issue_id, blockers.depth + 1
              FROM blockers
              JOIN issue_dependencies AS edge ON edge.issue_id = blockers.id
             WHERE blockers.depth < 12
         )
         SELECT identifier, title, body
           FROM (
              SELECT DISTINCT ON (blocker.id)
                     berry_issue_identifier(ob.workspace_id, blocker.number) AS identifier,
                     blocker.title,
                     handoff.body,
                     blockers.depth
                FROM blockers
                JOIN issues AS blocker ON blocker.id = blockers.id AND blocker.deleted_at IS NULL
                JOIN boards AS ob ON ob.id = blocker.board_id
                JOIN LATERAL (
                   SELECT body FROM comments
                    WHERE issue_id = blocker.id
                      AND parent_id IS NULL
                      AND (body LIKE '.handoffs/%' OR body LIKE 'HANDOFF.md%' OR run_id IS NOT NULL)
                    ORDER BY created_at DESC
                    LIMIT 1
                ) AS handoff ON true
               ORDER BY blocker.id, blockers.depth DESC
           ) AS found
          ORDER BY depth DESC, identifier`;
      return rows.map((row) => ({
         identifier: row.identifier as string,
         title: row.title as string,
         body: row.body as string,
      }));
   }

   /** Spec 2.2: the envelope carries the project resources (same rows as `read_project_resources`). */
   async #projectResources(issueId: string, workspaceId: string): Promise<TaskEnvelope['task']['projectResources']> {
      // The repository is the task's own (migration 262), the one the run
      // checks out; the project's is only its default. Naming the project's
      // here told an agent on a task with its own repository to work in
      // another one than it had in front of it.
      const rows = await this.#deps.sql`
         SELECT p.name, p.description,
                CASE WHEN i.github_repo_id IS NULL AND i.gitlab_project_id IS NULL
                     THEN p.github_repo_full_name ELSE i.github_repo_full_name END AS github_repo_full_name,
                CASE WHEN i.github_repo_id IS NULL AND i.gitlab_project_id IS NULL
                     THEN p.gitlab_project_path ELSE i.gitlab_project_path END AS gitlab_project_path
           FROM issue_project_links AS link
           JOIN projects AS p ON p.id = link.project_id AND p.deleted_at IS NULL
           JOIN issues AS i ON i.id = link.issue_id
          WHERE link.issue_id = ${issueId} AND p.workspace_id = ${workspaceId}`;
      return rows.map((row) => {
         const gitlab = row.gitlab_project_path as string | null;
         const github = row.github_repo_full_name as string | null;
         const repository = gitlab || github;
         const host = gitlab ? 'https://gitlab.com' : 'https://github.com';
         return {
            title: row.name as string,
            url: repository ? `${host}/${repository}` : null,
            content: (row.description as string | null) ?? null,
         };
      });
   }

   /**
    * A chat message that names a repository checks that repository out
    * read-only. The prompt already says to work inside it; the checkout is
    * the tree the agent reads. A missing credential or an empty repository
    * leaves the run with the name and no tree, rather than failing the reply.
    */
   async #chatRepository(task: TaskRow, agent: AgentConfig): Promise<RepoPlan | null> {
      const fullName = task.repository;
      if (!fullName || !this.#deps.gitCredential) return null;
      const permissions = permissionsOf(agent.permissions, agent.name);
      if (!permissions.has('read_repository')) return null;
      try {
         const { owner, name } = parseRepository(fullName);
         const credential = await this.#deps.gitCredential(task.workspaceId, owner);
         const client = this.#deps.github(credential.password);
         const remote = await client.repository(owner, name);
         const head = await client.branchHead(owner, name, remote.defaultBranch);
         if (!head) return null;
         await this.#deps.sql`INSERT INTO run_repository_snapshots (run_id, repository, branch, base_commit, default_commit, expected_head, read_only, merge_parent, merge_base)
            VALUES (${task.runId}, ${fullName}, ${remote.defaultBranch}, ${head}, ${head}, ${null}, ${true}, ${null}, ${null})
            ON CONFLICT (run_id) DO NOTHING`;
         const [snapshot] = await this.#deps.sql`SELECT base_commit FROM run_repository_snapshots WHERE run_id = ${task.runId}`;
         const commit = (snapshot?.base_commit as string | undefined) ?? head;
         return {
            readOnly: true,
            snapshotCommit: commit,
            fullName,
            branch: remote.defaultBranch,
            baseBranch: remote.defaultBranch,
            credential: { username: '', password: '' },
            verifyCommands: [],
            installCommand: null,
            testServices: [],
            testServicesLocation: null,
            issueReference: 'chat',
            issueTitle: 'Chat',
         };
      } catch (error) {
         this.#deps.onError?.('chat repository checkout was not attached', error);
         return null;
      }
   }


   /**
    * Whether an earlier run on this task left work on the task branch and
    * that branch is gone now. A restart then checks out the default branch
    * while the replayed conversation describes the lost work: the run must
    * be told the earlier work is gone and start fresh, with no replay.
    */
   async #earlierWorkGone(
      task: TaskRow,
      branchHead: string | null,
      readOnly: boolean,
      scm: { owner: string; name: string; defaultCommit: string; mergeBase: (owner: string, name: string, base: string, head: string) => Promise<{ commit: string } | null> }
   ): Promise<boolean> {
      if (readOnly || task.fresh || branchHead !== null) return false;
      const [previous] = await this.#deps.sql`
         SELECT r.branch, r.head_commit FROM runs r
          WHERE r.issue_id = ${task.issueId} AND r.kind = 'agent' AND r.id <> ${task.runId}
            AND r.branch IS NOT NULL AND r.head_commit IS NOT NULL
          ORDER BY r.created_at DESC, r.id DESC LIMIT 1`;
      if (!previous || typeof previous.head_commit !== 'string') return false;
      // The branch the earlier run wrote is gone. But when its commit is
      // reachable from the default branch — the pull request merged and the
      // branch was auto-deleted — the work is in this checkout after all,
      // and the run continues from it rather than starting fresh.
      const merged = await scm
         .mergeBase(scm.owner, scm.name, scm.defaultCommit, previous.head_commit as string)
         .catch(() => null);
      if (merged && merged.commit === (previous.head_commit as string)) return false;
      return true;
   }

   async #repository(
      task: TaskRow,
      dispatch: Dispatch,
      agent: AgentConfig
   ): Promise<{ repo: RepoPlan | null; delivery: DeliveryPlan | null; empty?: true; checkout?: Checkout; workGone?: boolean }> {
      const repository = await repositoryForIssue(this.#deps.sql, dispatch.issueId);
      if (!repository) return { repo: null, delivery: null };
      if (repository.provider === 'gitlab') return this.#gitlabRepository(task, dispatch, agent, repository);
      if (!this.#deps.gitCredential) return { repo: null, delivery: null };
      const permissions = permissionsOf(agent.permissions, agent.name);
      // Before a credential is opened: an agent that may not read the
      // repository never causes a token to be minted on its behalf.
      permissions.require('read_repository');
      const readOnly = !permissions.has('create_branches');
      // Minted for the account that holds the repository: a workspace with
      // more than one GitHub account gets the first account's token otherwise,
      // and that token answers 404 for every other account's repositories.
      const { owner, name } = parseRepository(repository.fullName);
      const gitCredential = this.#deps.gitCredential;
      // The issue (for the branch name) is read while the credential is
      // minted and the repository looked up: neither waits on the other.
      const [{ credential, client, remote }, issue] = await Promise.all([
         (async () => {
            const credential = await gitCredential(task.workspaceId, owner);
            const client = this.#deps.github(credential.password);
            return { credential, client, remote: await client.repository(owner, name) };
         })(),
         loadIssue(this.#deps.sql, dispatch.issueId),
      ]);
      if (!readOnly && !(credential.canPush ?? remote.canPush)) {
         throw new Error(`the GitHub connection cannot push to ${repository.fullName}`);
      }
      const branch = branchName(agent.name, issue.reference, issue.title);
      // Both heads at once. The task branch's head does not depend on the
      // default branch's: in an empty repository it is simply absent.
      const [existingHead, branchHead] = await Promise.all([
         client.branchHead(owner, name, remote.defaultBranch),
         readOnly ? null : client.branchHead(owner, name, branch),
      ]);
      // A repository with no commits has nothing to check out, and a run that
      // only reads has nothing to read: it works without a checkout and is
      // told why, rather than failing. Research and specs are what such a run
      // produces, and a project's first tasks are exactly those.
      if (!existingHead && readOnly) return { repo: null, delivery: null, empty: true };
      const defaultCommit =
         existingHead ?? (await initialiseRepository(client, { owner, name, fullName: repository.fullName, branch: remote.defaultBranch }));
      // Seeding an empty repository creates only its default branch, so a task
      // branch read before it is still the answer — unless the task branch is
      // the default branch, which the seed just created.
      const expectedHead = readOnly
         ? null
         : existingHead || branch !== remote.defaultBranch
           ? branchHead
           : await client.branchHead(owner, name, branch);
      const workGone = await this.#earlierWorkGone(task, branchHead, readOnly, { owner, name, defaultCommit, mergeBase: (o, n, b, h) => client.mergeBase(o, n, b, h) });
      // A branch that conflicts with the default branch gets a run that can
      // resolve it. Decided here, from the repository itself, rather than from
      // who sent the task back or why: whatever brought the run about, the
      // pull request cannot merge until the two sides are reconciled, and a
      // snapshot of the branch alone never shows the agent the other side.
      let merge: MergePlan | null = null;
      if (expectedHead) {
         merge = await findMerge(client, { owner, name, branchHead: expectedHead, defaultHead: defaultCommit }).catch((error: unknown) => {
            // Never a reason to stop the run: it works on its branch as before.
            this.#deps.onError?.('planning the merge with the default branch failed', error);
            return null;
         });
      }
      await this.#deps.sql`INSERT INTO run_repository_snapshots (run_id, repository, branch, base_commit, default_commit, expected_head, read_only, merge_parent, merge_base)
         VALUES (${task.runId}, ${repository.fullName}, ${branch}, ${expectedHead ?? defaultCommit}, ${defaultCommit}, ${expectedHead}, ${readOnly},
                 ${merge ? merge.theirs : null}, ${merge ? merge.base : null})
         ON CONFLICT (run_id) DO NOTHING`;
      const [snapshot] = await this.#deps.sql`SELECT base_commit, merge_parent, merge_base, expected_head FROM run_repository_snapshots WHERE run_id = ${task.runId}`;
      if (!snapshot) throw new Error('Repository snapshot was not persisted');
      // The row is the truth: an envelope built twice for one run keeps the
      // first snapshot, so the merge is read back from its commits rather than
      // from heads that may have moved in between.
      const mergeParent = (snapshot.merge_parent as string | null) ?? null;
      if (!mergeParent) merge = null;
      else if (!merge || merge.theirs !== mergeParent || merge.ours !== snapshot.base_commit) {
         merge = await planMerge(client, {
            owner, name, base: snapshot.merge_base as string, ours: snapshot.base_commit as string, theirs: mergeParent,
         });
         if (!merge) throw new Error('The merge this run was planned with can no longer be read');
      }
      const checkout: Checkout = mergeParent
         ? { from: 'merge', branch, baseBranch: remote.defaultBranch }
         : snapshot.expected_head
           ? { from: 'task_branch', branch, baseBranch: remote.defaultBranch }
           : { from: 'default', baseBranch: remote.defaultBranch };
      return {
         checkout,
         workGone,
         repo: {
            readOnly,
            // What the workspace is unpacked from: the default branch head on a
            // conflict-resolution run, otherwise the branch head (the default
            // branch's, for a branch that does not exist yet).
            snapshotCommit: mergeParent ?? (snapshot.base_commit as string),
            ...(merge ? { merge: { conflicts: merge.conflicts.map((conflict) => conflict.path) } } : {}),
            fullName: repository.fullName,
            branch,
            baseBranch: remote.defaultBranch,
            // Kept empty for wire compatibility. Repository tokens never enter the runtime.
            credential: { username: '', password: '' },
            verifyCommands: repository.verifyCommands,
            installCommand: repository.installCommand ?? null,
            testServices: repository.testServices,
            testServicesLocation: repository.testServicesLocation,
            issueReference: issue.reference,
            issueTitle: issue.title,
         },
         delivery: readOnly ? null : {
            provider: 'github',
            fullName: repository.fullName,
            defaultBranch: remote.defaultBranch,
            branch,
            reference: issue.reference,
            title: issue.title,
            mergeRequiresApproval: !permissions.has('merge_without_approval'),
            mayOpenPullRequest: permissions.has('open_pull_requests'),
         },
      };
   }

   /**
    * The same plan for a GitLab project, through the workspace's GitLab
    * connection. The runtime is handed the same snapshot and returns the same
    * candidate; only the host differs. A branch that conflicts with the
    * default branch is worked as it stands: conflict-resolution runs read
    * GitHub's merge machinery, and GitLab's merge request shows the conflict.
    */
   async #gitlabRepository(
      task: TaskRow,
      dispatch: Dispatch,
      agent: AgentConfig,
      repository: RepositoryContext
   ): Promise<{ repo: RepoPlan | null; delivery: DeliveryPlan | null; empty?: true; checkout?: Checkout; workGone?: boolean }> {
      const permissions = permissionsOf(agent.permissions, agent.name);
      permissions.require('read_repository');
      if (!this.#deps.gitlab) throw new Error('no GitLab connection is configured for this deployment');
      const readOnly = !permissions.has('create_branches');
      const { owner, name } = repositoryParts('gitlab', repository.fullName);
      const gitlab = this.#deps.gitlab;
      const [{ client, remote }, issue] = await Promise.all([
         (async () => {
            const client = await gitlab(task.workspaceId);
            return { client, remote: await client.repository(owner, name) };
         })(),
         loadIssue(this.#deps.sql, dispatch.issueId),
      ]);
      if (!readOnly && !remote.canPush) {
         throw new Error(`the GitLab connection cannot push to ${repository.fullName}`);
      }
      const branch = branchName(agent.name, issue.reference, issue.title);
      const [existingHead, branchHead] = await Promise.all([
         client.branchHead(owner, name, remote.defaultBranch),
         readOnly ? null : client.branchHead(owner, name, branch),
      ]);
      if (!existingHead && readOnly) return { repo: null, delivery: null, empty: true };
      const defaultCommit =
         existingHead ?? (await client.seedEmptyBranch({ owner, name, branch: remote.defaultBranch }));
      const expectedHead = readOnly
         ? null
         : existingHead || branch !== remote.defaultBranch
           ? branchHead
           : await client.branchHead(owner, name, branch);
      const workGone = await this.#earlierWorkGone(task, branchHead, readOnly, { owner, name, defaultCommit, mergeBase: (o, n, b, h) => client.mergeBase(o, n, b, h) });
      await this.#deps.sql`INSERT INTO run_repository_snapshots (run_id, repository, provider, branch, base_commit, default_commit, expected_head, read_only, merge_parent, merge_base)
         VALUES (${task.runId}, ${repository.fullName}, 'gitlab', ${branch}, ${expectedHead ?? defaultCommit}, ${defaultCommit}, ${expectedHead}, ${readOnly},
                 ${null}, ${null})
         ON CONFLICT (run_id) DO NOTHING`;
      // The row is the truth: an envelope built twice for one run keeps the first snapshot.
      const [snapshot] = await this.#deps.sql`SELECT base_commit, expected_head FROM run_repository_snapshots WHERE run_id = ${task.runId}`;
      if (!snapshot) throw new Error('Repository snapshot was not persisted');
      const checkout: Checkout = snapshot.expected_head
         ? { from: 'task_branch', branch, baseBranch: remote.defaultBranch }
         : { from: 'default', baseBranch: remote.defaultBranch };
      return {
         checkout,
         workGone,
         repo: {
            readOnly,
            snapshotCommit: snapshot.base_commit as string,
            fullName: repository.fullName,
            branch,
            baseBranch: remote.defaultBranch,
            // Kept empty for wire compatibility. Repository tokens never enter the runtime.
            credential: { username: '', password: '' },
            verifyCommands: repository.verifyCommands,
            installCommand: repository.installCommand ?? null,
            testServices: repository.testServices,
            testServicesLocation: repository.testServicesLocation,
            issueReference: issue.reference,
            issueTitle: issue.title,
         },
         delivery: readOnly ? null : {
            provider: 'gitlab',
            fullName: repository.fullName,
            defaultBranch: remote.defaultBranch,
            branch,
            reference: issue.reference,
            title: issue.title,
            mergeRequiresApproval: !permissions.has('merge_without_approval'),
            mayOpenPullRequest: permissions.has('open_pull_requests'),
         },
      };
   }
}

/**
 * A repository with no commits has no default branch to check out. New
 * repositories are given that commit when they are created; one that was
 * linked while still empty gets it here, the same empty commit. Only a run
 * that may push does it; a read-only run goes ahead without a checkout.
 */
async function initialiseRepository(
   client: Pick<GitHubClient, 'seedEmptyBranch' | 'branchHead'>,
   input: { owner: string; name: string; fullName: string; branch: string }
): Promise<string> {
   try {
      return await client.seedEmptyBranch({ owner: input.owner, name: input.name, branch: input.branch });
   } catch (error) {
      // A plan starts several tasks at once, and each finds the repository
      // empty: the first run's commit wins, and GitHub answers the others
      // "reference already exists". That is the outcome they were after, so
      // they carry on from it; only a branch that is still missing is a failure.
      const head = await client.branchHead(input.owner, input.name, input.branch);
      if (head) return head;
      throw error;
   }
}

/** The description a skill's SKILL.md frontmatter carries, or nothing. */
function skillDescription(skill: { files: Array<{ path: string; content: string }> }): string {
   const manifest = skill.files.find((file) => file.path === 'SKILL.md')?.content ?? '';
   const match = /^description:\s*(.+)$/m.exec(manifest.split('\n---')[0] ?? '');
   if (!match) return '';
   try {
      return String(JSON.parse(match[1]!.trim()));
   } catch {
      return match[1]!.trim();
   }
}

