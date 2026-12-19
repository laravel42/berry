import { Companion } from './runtime/companion.ts';
import { companionMount } from './mounts/companion.ts';
import { join } from 'node:path';
import { serve } from '@hono/node-server';

/**
 * The build, for `berry_build_info` and nothing else.
 *
 * Read from the environment rather than from `package.json`: a container built
 * from a commit knows which commit it was, and the manifest's version only
 * changes when someone remembers to change it.
 */
const VERSION = (process.env.BERRY_VERSION ?? '').trim() || '0.1.0-dev';
/**
 * How long a plugin MCP token minted into an envelope lives: no run outlives
 * its AgentCore session, and no session outlives eight hours (runtime-control.ts).
 */
const PLUGIN_MCP_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;

import {
   agentExecutionAvailable,
   configureTaskExecution,
   requestedExecutionWorkspaceId,
   workspaceHasExecutableSubscription,
   WORKSTATION_RUNTIME_KEYS,
} from './runs/execution-policy.ts';
import { loadConfig } from './config/config.ts';
import { isEmbeddedDatabase, openFromUrl } from './db/embedded.ts';
import { checkDatabase, databaseOptionsFromConfig, openPgPool } from './db/pool.ts';
import { pending as pendingMigrations } from './migrate/migrations.ts';
import { createApp } from './http/app.ts';
import { Registry } from './http/registry.ts';
import { platformMounts } from './mounts/platform.ts';
import { authMounts } from './mounts/auth.ts';
import { meMounts } from './mounts/me.ts';
import { workspaceMounts } from './mounts/workspaces.ts';
import { secretsMounts } from './mounts/secrets.ts';
import { boardMounts } from './mounts/boards.ts';
import { issueMounts } from './mounts/issues.ts';
import { commentMounts, issueCommentRoutes } from './mounts/comments.ts';
import { issueRelationRoutes } from './mounts/issue-relations.ts';
import { issueAttachmentRoutes } from './mounts/issue-attachments.ts';
import { artifactMounts, issueArtifactRoutes } from './mounts/artifacts.ts';
import { artifactPreviewMounts, issueArtifactPreviewRoutes, PreviewTokens } from './mounts/artifact-preview.ts';
import { SiteBuilds } from './previews/site-builds.ts';
import { PreviewEnvironments } from './previews/environments.ts';
import { previewOrigin, previewProxy } from './previews/proxy.ts';
import { sitePreviewProxy } from './previews/site-host.ts';
import { pullRequestSource } from './previews/source.ts';
import { releaseTaskResources } from './runs/session-teardown.ts';
import { issuePreviewEnvironmentRoutes } from './mounts/preview-environments.ts';
import { PreviewEnvStore } from './previews/env-store.ts';
import { RunArtifactRepository } from './core/run-artifacts.ts';
import { milestoneMounts } from './mounts/milestones.ts';
import { cycleMounts } from './mounts/cycles.ts';
import { attachmentMounts } from './mounts/attachments.ts';
import { projectMounts, resolveGitLabRepository, resolveRepository } from './mounts/projects.ts';
import { boardRunRoutes, issueRunRoutes, runMounts } from './mounts/runs.ts';
import { integrationMounts } from './mounts/integrations.ts';
import { createScm } from './scm/provider-factory.ts';
import { ScmInbound } from './scm/inbound.ts';
import { WebhookDeliveries } from './scm/webhook.ts';
import { webhookMounts } from './mounts/webhooks.ts';
import { githubMounts } from './mounts/github.ts';
import { gitlabMounts } from './mounts/gitlab.ts';
import { GitHubEvents } from './scm/github-events.ts';
import { GitHubSettingsRepository, writeWorkspaceEvent } from './scm/github-settings.ts';
import { GitLabSettingsRepository } from './scm/gitlab-settings.ts';
import { PullRequestStore } from './scm/pull-requests.ts';
import { approvalMounts } from './mounts/approvals.ts';
import { inboxMounts } from './mounts/inbox.ts';
import { knowledgeMounts } from './mounts/knowledge.ts';
import { KnowledgeRepository } from './knowledge/repository.ts';
import { workspaceReadMounts } from './mounts/workspace-reads.ts';
import { issueTrackingRoutes } from './mounts/issue-tracking.ts';
import { commentTrackingRoutes } from './mounts/comment-tracking.ts';
import { workCatalogRoutes } from './mounts/work-catalogs.ts';
import { savedViewRoutes } from './mounts/view-routes.ts';
import { pinMounts } from './mounts/pins.ts';
import { joinLinkMounts } from './mounts/join-links.ts';
import { workTrackingHooks } from './work/hooks.ts';
import { stageGate } from './work/hierarchy.ts';
import { accountRoutes } from './mounts/account.ts';
import { conversationMounts } from './mounts/conversations.ts';
import { voiceMounts } from './mounts/voice.ts';
import { editorMounts } from './mounts/editor.ts';
import { EditorAssist } from './editor/assist.ts';
import { ProjectDraftAssist } from './editor/project-draft.ts';
import { ProjectMilestoneGenerator } from './projects/generate-milestones.ts';
import {
   listAssignableAgents,
   ProjectMilestoneTaskGenerator,
} from './projects/generate-tasks.ts';
import { RuntimeCompletion } from './runtime/completion.ts';
import { ConversationRepository } from './conversations/repository.ts';
import { InboxRepository } from './inbox/repository.ts';
import { ApprovalRepository } from './approvals/repository.ts';
import { OAuthStateStore } from './integrations/oauth.ts';
import { RunRepository } from './runs/repository.ts';
import { RunLedger, RunTerminal } from './runs/ledger.ts';
import { Dispatcher } from './runs/dispatcher.ts';
import { FollowupWorker } from './runs/followups.ts';
import { listenForRunEvents } from './runs/event-stream.ts';
import { RunObserver } from './runs/observer.ts';
import { snapshotCache } from './runtime/agent-tools/snapshot-cache.ts';
import { publishRunArtifacts } from './runs/publish-artifacts.ts';
import {
   agentCompletion,
   agentEnqueue,
   autopilotEnqueue,
   quickActionEnqueue,
   registerOrganizationToolsFor,
} from './runtime/wiring.ts';
import { AutopilotRepository } from './autopilots/repository.ts';
import { fireAutopilot, retryAutopilotRun, retryPendingAutopilot, type FireInput } from './autopilots/fire.ts';
import { LoopDrafter } from './autopilots/draft.ts';
import { LoopWorker } from './autopilots/worker.ts';
import { registerLoopRunUpdates } from './autopilots/events.ts';
import { autopilotMounts } from './mounts/autopilots.ts';
import { autopilotWebhookMounts } from './mounts/autopilot-webhooks.ts';
import { AutopilotScheduler } from './runs/scheduler.ts';
import { commentTriggers } from './agents/triggers.ts';
import { registerChatReplies } from './conversations/chat-tasks.ts';
import { AgentCoreIdentity } from './agentcore/identity.ts';
import { agentMounts } from './mounts/agents.ts';
import { logsMounts } from './mounts/logs.ts';
import { learningMounts } from './mounts/learning.ts';
import { usageMounts } from './mounts/usage.ts';
import { configureUsagePricing, recordTaskUsage } from './usage/record.ts';
import { eventMounts } from './mounts/events.ts';
import { resolveWorkspaceContext } from './identity/workspace-context.ts';
import { IdentityRepository } from './identity/repository.ts';
import { WorkspaceRepository } from './identity/workspaces.ts';
import { SecretsRepository } from './identity/secrets.ts';
import { BoardRepository } from './core/boards.ts';
import { IssueRepository } from './core/issues.ts';
import { CommentRepository } from './core/comments.ts';
import { DependencyRepository } from './core/dependencies.ts';
import { ReviewRepository } from './core/reviews.ts';
import { MilestoneRepository } from './core/milestones.ts';
import { CycleRepository } from './core/cycles.ts';
import { createMilestoneLinker } from './core/milestone-linker.ts';
import { AttachmentRepository } from './core/attachments.ts';
import { ProjectRepository } from './core/projects.ts';
import { Hub } from './realtime/hub.ts';
import { Distributed } from './realtime/distributed.ts';
import { ReplayRepository } from './realtime/replay.ts';
import { IdempotencyStore } from './http/idempotency.ts';
import { SessionService } from './auth/sessions.ts';
import { personalTokenResolver } from './auth/credentials.ts';
import { bundledPluginsRoot } from './plugins/catalog.ts';
import { pluginContainers } from './plugins/containers.ts';
import { PluginRuntimeStore } from './plugins/runtime-store.ts';
import { publicApiMounts } from './mounts/public-api.ts';
import { PluginRepository } from './plugins/repository.ts';
import { createPluginNetwork } from './plugins/net.ts';
import { pluginMounts } from './mounts/plugins.ts';
import { PluginOAuthStateStore } from './plugins/oauth-states.ts';
import { PluginCaller, PluginHookRunner } from './plugins/hooks.ts';
import { createBerryAuth, devSessionCookies } from './auth/better-auth.ts';
import { drain } from './http/drain.ts';
import { FirstRunSetup, databaseWorld } from './auth/first-run-setup.ts';
import { betterAuthMounts } from './mounts/better-auth.ts';
import { DirectoryStorage } from './storage/directory.ts';
import { Storage, type ObjectStore } from './storage/storage.ts';
import { ReviewGate } from './agents/review-gate.ts';
import { afterDelivery, type ConflictDeps } from './agents/conflicts.ts';
import { ReviewQueue } from './core/review-queue.ts';
import { reviewMounts } from './mounts/reviews.ts';
import { GitLabClient } from './integrations/gitlab.ts';
import { GitHubClient } from './integrations/github.ts';
import { AgentRepository } from './agents/repository.ts';
import type { ModelSource } from './agents/catalog.ts';
import { createLogger } from './observability/log.ts';
import { linkDeliveredPullRequests } from './scm/delivered-pull-requests.ts';
import { learnFromFinishedRuns } from './runs/learning.ts';
import { startRuntimeDoctorMonitor } from './runtime/runtime-doctor.ts';
import { AgentCoreRunMemory, nullRunMemory } from './agentcore/memory.ts';
import { registerMilestoneTool } from './runtime/agent-tools/milestone-tool.ts';
import { agentToolMounts } from './runtime/agent-tools/mount.ts';
import { agentCoreTransport } from './runtime/agentcore-transport.ts';
import { EnvelopeBuilder } from './runtime/envelope-builder.ts';
import { AI_RUNTIME_IDS, awsRegion, isApiTokenRuntime, takesBaseUrl, takesRegion } from './runtime/ai-runtime-catalog.ts';
import { lmStudioBaseUrl } from './runtime/lmstudio-endpoint.ts';
import { CLAUDE_CLI_LOGIN, CODEX_CLI_LOGIN, CURSOR_CLI_LOGIN, GROK_CLI_LOGIN, KIMI_CLI_LOGIN, KIRO_CLI_LOGIN, LMSTUDIO_NO_TOKEN, MISTRAL_CLI_LOGIN, QODER_CLI_LOGIN, type RuntimeControlRequest, type RuntimeControlResponse } from './runtime/envelope.ts';
import { httpTransport } from './runtime/http-transport.ts';
import { awsMicrovmApi, microvmHealth, microvmTransport, postgresMicrovmSessions } from './runtime/microvm-transport.ts';
import { RuntimeTaskExecutor, type UsageRecorder, resolveTarget } from './runtime/task-executor.ts';
import { routingTransport, type RuntimeTarget } from './runtime/transport.ts';
import { workstationKiro } from './runtime/workstation-kiro.ts';
import { runtimeMounts } from './mounts/runtimes.ts';
import { organizationMounts } from './mounts/organization.ts';
import { syncPlatformRuntime, type RuntimeHosts } from './runtime/runtimes.ts';
import { ensureDiscovery } from './organization/discovery.ts';
import { ensureOrganizationEverywhere } from './organization/provision.ts';
import { autoseedWorkspace, loadDeploySkills, seedDefaultsEverywhere } from './seed/deploy.ts';
import { applyLifecycle } from './runtime/runtime-control.ts';
import { agentCoreRuntimeDriver } from './execution/agentcore-runtime.ts';
import { BedrockAgentCoreControlClient } from '@aws-sdk/client-bedrock-agentcore-control';
import { ConnectionRepository } from './integrations/connections.ts';
import { GitHubAppRepository } from './integrations/github-app.ts';
import { githubConnectionToken } from './integrations/github-oauth.ts';
import { listRepositoriesAcrossAccounts } from './integrations/github-repositories.ts';
import { GitHubUserAccess } from './integrations/github-user.ts';
import { sealerFromKey, unavailableSealer } from './integrations/sealing.ts';
import { agentAccessGuard } from './agents/access.ts';
import { AgentBuilder } from './agents/builder.ts';
import { AgentProfileRepository } from './agents/profile.ts';
import { McpServerRepository } from './mcp/repository.ts';
import { agentBuilderMounts } from './mounts/agent-builder.ts';
import { mcpServerMounts } from './mounts/mcp-servers.ts';
import { skillMounts } from './mounts/skills.ts';
import { importFromGitHub } from './skills/github-import.ts';
import { SkillRepository } from './skills/repository.ts';

/**
 * The composition root.
 *
 * Domain modules contribute mounts and this file is the only place that knows
 * about all of them, which is why no module imports every handler.
 */

const config = loadConfig();
const logger = createLogger(config.serviceName);
const dbOptions = databaseOptionsFromConfig(config);
const database = await openFromUrl(dbOptions);
const sql = database.sql;

// The server does not migrate by itself. On a database that is behind, say so
// once and stop, rather than serve a schema the code does not match.
const unapplied = await pendingMigrations(sql);
if (unapplied > 0) {
   logger.error('the database schema is behind; run the migrations, then start again', {
      pending: unapplied,
      command: 'pnpm db:migrate',
   });
   await database.close();
   process.exit(1);
}

/**
 * Sign-in, when this deployment has a secret to sign cookies with and an
 * origin to send the browser back to. Without them the server still serves
 * API clients on personal access tokens; the browser just cannot sign in.
 */
const authPool =
   config.auth.secret && config.auth.baseUrl
      ? openPgPool({
           url: database.url,
           max: isEmbeddedDatabase(config.databaseUrl) ? 1 : 5,
           ...(dbOptions.iam ? { iam: dbOptions.iam } : {}),
        })
      : null;

/**
 * The App this deployment created for itself.
 *
 * Declared here, before sign-in, because sign-in reads its credentials: the
 * App is for repository work only — sign-in is a separate GitHub OAuth App
 * configured from BERRY_AUTH_GITHUB_*. Its secrets are sealed
 * with the same key a connection's token is — a deployment that cannot seal
 * cannot hold a private key either.
 */
const githubApp = config.integrationKey
   ? new GitHubAppRepository({ sql, sealer: sealerFromKey(config.integrationKey) })
   : null;

/**
 * What a signed-in person granted Berry on GitHub, read with their own token.
 *
 * Independent of the App's own credentials on purpose: this deployment has no
 * App private key, so it cannot mint an installation token, and a user-to-server
 * token is the only credential that can say which repositories were granted. It
 * needs nothing but the auth secret the token was sealed with — so a deployment
 * that signs people in can list repositories even when it can hold no App.
 */
const githubUserAccess = config.auth.secret
   ? new GitHubUserAccess({ sql, authSecret: config.auth.secret })
   : null;

/**
 * Sign-in: Better Auth sessions, built once at boot.
 *
 * GitHub is Better Auth's GitHub provider on `BERRY_AUTH_GITHUB_CLIENT_ID` /
 * `_SECRET`. The OAuth App is separate from the repository GitHub App. It
 * asks for the `repo` scope and `workflow` on top of the profile scopes, and
 * its callback is Better Auth's own,
 * `<BERRY_APP_URL>/api/auth/callback/github`. Changing the credentials takes
 * a restart.
 */
const auth =
   authPool && config.auth.secret && config.auth.baseUrl
      ? createBerryAuth({
           pool: authPool,
           secret: config.auth.secret,
           baseUrl: config.auth.baseUrl,
           trustedOrigins: config.auth.trustedOrigins,
           trustedProxies: config.auth.trustedProxies,
           github: config.auth.github,
           sessionTtlMs: config.sessionTtlMs,
           testUtils: config.auth.devLogin,
           mail: config.auth.mail,
        })
      : null;

/**
 * How the first person ever to open this deployment creates the App.
 *
 * Only where an App can be stored at all, and only while there is neither an App
 * nor a user — the token below is printed at boot and stops working the moment
 * either exists.
 */
const firstRunSetup = githubApp ? new FirstRunSetup({ world: databaseWorld(sql) }) : null;

const sessions = new SessionService({
   sql,
   auth: auth ? { getSession: ({ headers }) => auth.api.getSession({ headers }) } : null,
   bearer: [personalTokenResolver(sql)],
   trustedOrigins: config.auth.trustedOrigins,
});

const identity = new IdentityRepository(sql);
const workspaces = new WorkspaceRepository(sql);
const secrets = new SecretsRepository(sql);
const boards = new BoardRepository(sql);
const issues = new IssueRepository(sql);
const runArtifacts = new RunArtifactRepository(sql);
// Signed, short-lived bases for opening an agent's output as a site.
const previewTokens = new PreviewTokens({ secret: config.auth.secret });
const comments = new CommentRepository(sql);
const dependencies = new DependencyRepository(sql);
const reviews = new ReviewRepository(sql);
const milestones = new MilestoneRepository(sql);
const cycles = new CycleRepository(sql);
const attachments = new AttachmentRepository(sql);
const projects = new ProjectRepository(sql);
const agents = new AgentRepository(sql);
// Plugin tokens, storage and the invocation log. Needs no key: nothing it
// holds is a secret in the clear (tokens are digests).
const pluginRuntime = new PluginRuntimeStore({ sql });

// A hub with no relay for now: this process delivers to its own subscribers.
// The Valkey relay is wired when the SSE endpoints land, so a subscriber
// exists to receive what other nodes publish.
const broadcaster = new Distributed(new Hub(config.realtimeBuffer), null);
const idempotency = new IdempotencyStore(sql);

/**
 * Object storage, where an agent's files land. A directory when this process
 * asked for one (the desktop app); otherwise S3. Null when neither is
 * configured: the tool API then refuses file writes rather than dropping them.
 */
const storage: ObjectStore | null = !config.storage
   ? null
   : config.storage.directory
     ? new DirectoryStorage({ directory: config.storage.directory, maxBytes: config.storage.maxBytes })
     : new Storage({
          bucket: config.storage.bucket,
          region: config.storage.region,
          ...(config.storage.endpoint ? { endpoint: config.storage.endpoint } : {}),
          forcePathStyle: config.storage.forcePathStyle,
          ...(config.storage.accessKeyId ? { accessKeyId: config.storage.accessKeyId } : {}),
          ...(config.storage.secretAccessKey
             ? { secretAccessKey: config.storage.secretAccessKey }
             : {}),
          ...(config.storage.sessionToken ? { sessionToken: config.storage.sessionToken } : {}),
          maxBytes: config.storage.maxBytes,
       });
// Builds an agent's web project in a container so its preview shows the site.
// Needs Docker on this host; without it the preview says so.
/**
 * Running previews of a task's pull request: its apps and services in
 * containers, each app at a host name of its own. In memory, so whatever an
 * earlier process left behind is removed before the first one starts.
 */
const previewEnvironments = new PreviewEnvironments({
   origin: (id, appName) => previewOrigin(config.previews, id, appName),
   // Its listen address: a second server on this machine (a test instance on another port) keeps its own previews.
   owner: `${config.apiAddr.host}:${config.apiAddr.port}`,
   ...(config.previews.root ? { root: config.previews.root } : {}),
   publishAddr: config.docker.publishAddr,
   hostAddr: config.docker.hostAddr,
});
void previewEnvironments.removeOrphans().catch((error: unknown) =>
   logger.warn('previews left by an earlier process were not removed', { error: error instanceof Error ? error.message : String(error) })
);
setInterval(() => void previewEnvironments.reap().catch(() => undefined), 60_000).unref();

const siteBuilds = storage
   ? new SiteBuilds({
        artifacts: runArtifacts,
        read: (artifact) => storage.open(artifact.storageKey),
        // The build container is started through the host's Docker, so its -v
        // path is a host path. The preview root is mounted at the same path in
        // this container and on the host; a cache under $HOME is not, and the
        // build would run against an empty directory.
        ...(config.previews.root ? { root: join(config.previews.root, 'site-builds') } : {}),
        address: config.previews,
        publishAddr: config.docker.publishAddr,
        hostAddr: config.docker.hostAddr,
     })
   : null;

/**
 * Run recall, when a Memory store is configured.
 *
 * Null rather than a disabled instance so the executor's own default decides
 * what "no memory" means; `nullRunMemory` is that decision, in one place.
 * Errors are logged and never raised: a store that is unreachable costs an
 * agent its recall, and the run ledger still holds what actually happened.
 */
const runMemory =
   config.agentCore?.memoryId
      ? new AgentCoreRunMemory({
           region: config.agentCore.region,
           memoryId: config.agentCore.memoryId,
           ...(config.agentCore.credentials
              ? { credentials: config.agentCore.credentials }
              : {}),
           onError: (operation, error) =>
              console.error(
                 `[memory] ${operation} failed:`,
                 error instanceof Error ? error.message : error
              ),
        })
      : null;

/**
 * Provider connections, when a key exists to open them with.
 *
 * Null rather than a repository that cannot decrypt: a run then simply never
 * gets a repository, which is a working deployment, instead of one that fails
 * at the clone with a decryption error.
 */
// The issue mount's narrow view of milestones: clear an issue's goal, or link it to
// one that belongs to the same workspace. Adapted here (see core/milestone-linker)
// so `milestoneId` on an issue is honoured rather than silently discarded.
const goalLinker = createMilestoneLinker(sql, milestones);

const connections = config.integrationKey
   ? new ConnectionRepository({ sql, sealer: sealerFromKey(config.integrationKey) })
   : null;

// One sealer for agent-layer secrets (MCP headers, agent env). Without the key
// it refuses every seal, so nothing can be stored in the clear by accident.
const agentSealer = config.integrationKey
   ? sealerFromKey(config.integrationKey)
   : unavailableSealer('INTEGRATION_ENCRYPTION_KEY is not set');
const skillRepository = new SkillRepository(sql);
const mcpRepository = new McpServerRepository({ sql, sealer: agentSealer });
const agentProfiles = new AgentProfileRepository({ sql, sealer: agentSealer });

// The App's own credentials are sealed with the same key, for the same reason:
// a deployment that cannot seal cannot hold a private key either.
// Plugins hold sealed secrets and a sealed signing key, so they need the same
// key integrations do. Without it the mount answers PLUGINS_NOT_CONFIGURED.
const pluginRepository = config.integrationKey
   ? new PluginRepository({ sql, sealer: sealerFromKey(config.integrationKey) })
   : null;
const pluginOAuthStates = config.integrationKey
   ? new PluginOAuthStateStore({ sql, sealer: sealerFromKey(config.integrationKey) })
   : null;
const pluginNetwork = createPluginNetwork({ allowPrivate: config.pluginsAllowPrivateNetwork });

/**
 * The git host, which is GitHub.
 *
 * The provider is chosen and the SCM services assembled by `createScm` (see
 * scm/provider-factory): `agentcore` reaches GitHub through the gateway's
 * tools, the connection path uses Berry's own client and the workspace GitHub
 * token, and both satisfy `ScmProvider` so nothing in the domain can tell. All
 * pieces are null when nothing is configured — a working deployment that just
 * cannot reach a git host. Awaited because gateway tool discovery runs at boot.
 */
const githubToken =
   connections || githubUserAccess
      ? (workspaceId: string) =>
           githubConnectionToken(workspaceId, {
              connections,
              userAccess: githubUserAccess,
           })
      : null;
const gitlabToken = connections
   ? (workspaceId: string) => connections.token(workspaceId, 'gitlab')
   : null;
/** A task on a GitLab project is checked out and delivered through the workspace's GitLab connection. */
const gitlabClient = gitlabToken
   ? async (workspaceId: string) => new GitLabClient({ token: await gitlabToken(workspaceId) })
   : null;
const scm = await createScm({ sql, config, logger, githubToken });
const scmWorkspaces = scm.workspaces;
const scmSync = scm.sync;
/**
 * GitHub parity (workstream K): the workspace's switches, the pull requests
 * linked to its issues, and the webhook handler that feeds them. A webhook is
 * routed to the workspace that claimed its installation, and to no other.
 */
const githubSettings = new GitHubSettingsRepository(sql);
const gitlabSettings = new GitLabSettingsRepository(sql);
const pullRequests = new PullRequestStore({ sql, issues });
let githubEvents: GitHubEvents;
const workspaceForInstallation = async (installationId: number): Promise<string | null> =>
   githubApp ? githubApp.claimedBy(installationId) : null;
const scmInbound = new ScmInbound({
   sql,
   links: scm.links,
   logger,
   // Reviews and runs are matched by branch, which only one workspace's
   // installation may reach.
   workspaceForInstallation,
   github: (githubEvents = new GitHubEvents({
      workspaceForInstallation,
      settings: githubSettings,
      pullRequests,
      removeInstallation: async (installationId) =>
         githubApp ? githubApp.removeInstallationById(installationId) : null,
      publishConnection: (workspaceId) =>
         writeWorkspaceEvent(sql, {
            workspaceId,
            type: 'github.connection.updated',
            aggregateType: 'github_installation',
            aggregateId: workspaceId,
            payload: { installed: false },
         }),
   })),
});
// The pull request a run delivered is linked to its task from the delivery,
// not only from GitHub's webhook, which a server GitHub cannot reach never
// gets (scm/delivered-pull-requests.ts).
linkDeliveredPullRequests({
   sql,
   github: async (workspaceId, owner) => new GitHubClient({ token: (await scm.gitCredential(workspaceId, owner)).password }),
   events: githubEvents,
   log: logger,
});
// What each finished agent run teaches (its shape, waste patterns, the
// lessons its repository's next runs start with), after the run's terminal
// commit so it can never fail the run (runs/learning.ts).
learnFromFinishedRuns({ sql, onError: (runId, error) => logger.error('could not record what a run taught', { runId, error: error instanceof Error ? error.message : String(error) }) });

/**
 * The one completion client the single-call callers share. Each call is a
 * `kind: 'completion'` task on the runtime (ADR-0014): the server holds no
 * model client, so there is no credential to plumb here.
 */
const completion = new RuntimeCompletion({
   sql,
   // Declared further down; called only at request time, after boot.
   nudge: () => dispatcher?.nudge(),
   defaultModel: config.runtime.defaultModel,
});

/** The agent layer's single model calls, as completion tasks on the runtime. */
const complete = agentCompletion({
   sql,
   nudge: () => dispatcher?.nudge(),
   defaultModel: config.runtime.defaultModel,
});

/**
 * Where an agent's gateway-routed MCP servers go: the AgentCore Gateway, with
 * the workload identity's headers. Null without a gateway, and such servers
 * are then left out of the task rather than sent direct.
 */
const gatewayRoute = config.agentCoreGateway
   ? (() => {
        const gateway = config.agentCoreGateway;
        const identity = new AgentCoreIdentity({
           region: gateway.region,
           providerName: gateway.githubProviderName,
           workloadName: gateway.workloadName,
        });
        return { url: gateway.gatewayUrl, headers: () => identity.gatewayHeaders() };
     })()
   : null;

/**
 * AutoGate: a peer agent reviews what a run delivered, for tasks whose plan
 * opted in — and on request for any task with a pull request. Needs the same
 * credential runs do (to read the diff) and the same completion the planner
 * uses (to decide).
 */
/**
 * Where tasks run (ADR-0014). The configured AgentCore Runtime by ARN when
 * there is one, else a Lambda MicroVM per session when an image is named,
 * else the same image on a URL (the local agent-runtime service). A
 * workspace's registered runtimes override it per agent.
 */
const defaultTarget: RuntimeTarget | null = config.agentCore?.runtimeArn
   ? {
        id: null,
        driver: 'agentcore',
        arn: config.agentCore.runtimeArn,
        qualifier: 'DEFAULT',
        region: config.agentCore.region,
        endpointUrl: null,
     }
   : config.microvm
     ? {
          id: null,
          driver: 'microvm',
          arn: config.microvm.imageArn,
          qualifier: config.microvm.imageVersion ?? 'ACTIVE',
          region: config.microvm.region,
          endpointUrl: null,
       }
   : config.runtime.agentRuntimeUrl && (config.runtime.authToken?.length ?? 0) >= 32
     ? {
          id: null,
          driver: 'http',
          arn: null,
          qualifier: 'DEFAULT',
          region: null,
          endpointUrl: config.runtime.agentRuntimeUrl,
       }
     : null;

/**
 * Every host this deployment can run a task on, so an agent can be bound to
 * one of them. The default is the first: AgentCore, then MicroVMs, then the
 * local session router.
 */
const runtimeHosts: RuntimeHosts = {
   default: defaultTarget,
   all: [
      ...(config.agentCore?.runtimeArn
         ? [
              {
                 id: null,
                 driver: 'agentcore' as const,
                 arn: config.agentCore.runtimeArn,
                 qualifier: 'DEFAULT',
                 region: config.agentCore.region,
                 endpointUrl: null,
              },
           ]
         : []),
      ...(config.microvm
         ? [
              {
                 id: null,
                 driver: 'microvm' as const,
                 arn: config.microvm.imageArn,
                 qualifier: config.microvm.imageVersion ?? 'ACTIVE',
                 region: config.microvm.region,
                 endpointUrl: null,
              },
           ]
         : []),
      ...(config.runtime.agentRuntimeUrl && (config.runtime.authToken?.length ?? 0) >= 32
         ? [
              {
                 id: null,
                 driver: 'http' as const,
                 arn: null,
                 qualifier: 'DEFAULT',
                 region: null,
                 endpointUrl: config.runtime.agentRuntimeUrl,
              },
           ]
         : []),
   ],
};

configureTaskExecution({ nativeExecution: defaultTarget !== null, workstationKeys: WORKSTATION_RUNTIME_KEYS });
const hasAgentExecution = (workspaceId: string): Promise<boolean> =>
   agentExecutionAvailable(sql, {
      nativeExecution: defaultTarget !== null,
      workspaceId,
      runtimeKeys: WORKSTATION_RUNTIME_KEYS,
   });
/**
 * Config is read without a path workspace. Scope it to the requested
 * workspace, or the signed-in person's selected one. Another workspace's
 * subscription does not make execution true here, and an anonymous read
 * with no native host stays false.
 */
/** The workspace a config read is about, when the reader may read it. */
const configWorkspace = async (request: Request): Promise<string | null> => {
   let fallback: string | null = null;
   let userId: string | null = null;
   try {
      const user = await sessions.resolveRequest(request);
      userId = user.id;
      fallback = user.currentWorkspaceId;
   } catch {
      userId = null;
   }
   const workspaceId = requestedExecutionWorkspaceId(request, userId ? fallback : null);
   if (!workspaceId || !userId) return null;
   try {
      await resolveWorkspaceContext(sql, userId, workspaceId, 'workspace.read');
   } catch {
      return null;
   }
   return workspaceId;
};
const executionForRequest = async (request: Request): Promise<boolean> => {
   if (defaultTarget) return true;
   const workspaceId = await configWorkspace(request);
   return workspaceId ? hasAgentExecution(workspaceId) : false;
};
/**
 * Whether the workspace has an AI provider connected that can run here: a
 * workstation CLI anywhere, an API-key provider only with a runtime target
 * (`taskExecutionAllowed`). Berry has no model of its own, so this is what
 * decides whether chat and the AI helpers are offered at all.
 */
const aiProvidersForRequest = async (request: Request): Promise<boolean> => {
   const workspaceId = await configWorkspace(request);
   if (!workspaceId) return false;
   return workspaceHasExecutableSubscription(sql, workspaceId, defaultTarget ? AI_RUNTIME_IDS : WORKSTATION_RUNTIME_KEYS);
};

/**
 * AutoGate: a peer agent reviews what a run delivered, for tasks whose plan
 * opted in — and on request for any task with a pull request. Its decision is
 * a completion task, so it exists wherever tasks can run.
 */
/**
 * A finished task gives back what it held: every runtime session an agent ran
 * on it and its preview environment. `transport` is declared further down and
 * read only when a task closes, long after start-up.
 */
const releaseTask = (issueId: string) =>
   releaseTaskResources(
      {
         sql,
         transport: { stop: (input) => transport.stop(input) },
         target: (workspaceId, runtimeId) => resolveTarget(sql, workspaceId, runtimeId, runtimeHosts),
         previews: previewEnvironments,
         report: (message, fields) => logger.info(message, fields),
      },
      issueId
   );

const reviewGate = new ReviewGate({
        release: releaseTask,
        sql,
        issues,
        runs: new RunRepository(sql),
        completion,
        defaultModel: config.runtime.defaultModel,
        maxAttempts: config.agents?.autoGateMaxAttempts ?? 2,
        github: async (workspaceId: string, owner?: string | null) =>
           new GitHubClient({ token: (await scm.gitCredential(workspaceId, owner)).password }),
        // `write_file` saves against the run rather than the repository, so for
        // most tasks the saved files *are* the work under review.
        ...(storage ? { openArtifact: (key: string) => storage.open(key) } : {}),
        onError: (message, error) =>
           logger.error(message, { error: error instanceof Error ? error.message : String(error) }),
     });

/**
 * Token usage the runtime reports on `task.usage`, stored and priced by
 * workstream C's `recordTaskUsage`. The assignment is the compile-time proof
 * that the runtime's report and C's input agree.
 */
const recordUsage: UsageRecorder = recordTaskUsage;

const microvmApi = config.microvm
   ? awsMicrovmApi({ region: config.microvm.region, credentials: config.microvm.credentials })
   : null;

const transport = routingTransport({
   agentcore: config.agentCore
      ? agentCoreTransport({
           region: config.agentCore.region,
           ...(config.agentCore.credentials ? { credentials: config.agentCore.credentials } : {}),
        })
      : null,
   microvm:
      config.microvm && microvmApi
         ? microvmTransport({
              settings: config.microvm,
              api: microvmApi,
              sessions: postgresMicrovmSessions(sql),
              callbackUrl: config.microvm.callbackUrl,
           })
         : null,
   http: httpTransport({ token: config.runtime.authToken, endpointUrl: config.runtime.agentRuntimeUrl }),
});

// The container reaches Berry through BERRY_RUNTIME_CALLBACK_URL. Kiro is a
// child of this process, so it uses the port this server is listening on.
const kiroOnWorkstation = workstationKiro({
   callbackUrl: `http://127.0.0.1:${config.apiAddr.port}`,
});

// Built even when no AgentCore or HTTP host is configured. Kiro, Claude,
// Codex, and Cursor run in a process beside this server; native tasks still need `defaultTarget`.
const executor = new RuntimeTaskExecutor({
        logger,
        workstation: kiroOnWorkstation,
        sql,
        transport,
        defaultTarget,
        hosts: runtimeHosts,
        recordUsage,
        builder: new EnvelopeBuilder({
           sql,
           publicUrl:
              config.runtime.callbackUrl ??
              config.integrations.publicUrl ??
              `http://${config.apiAddr.host}:${config.apiAddr.port}`,
           runtimeCredential: async ({ workspaceId, runtimeId, connectionId, userId, accountId }) => {
              const [connection] = await sql<Array<{
                 external_account_id: string | null;
                 external_account_name: string | null;
                 credential_sealed: Buffer | null;
                 metadata: Record<string, unknown> | null;
              }>>`
                 SELECT connection.external_account_id, connection.external_account_name, connection.credential_sealed,
                        connection.metadata
                   FROM ai_runtime_connections AS connection
                   JOIN workspace_memberships AS membership
                     ON membership.workspace_id = connection.workspace_id
                    AND membership.user_id = connection.user_id
                  WHERE connection.id = ${connectionId}
                    AND connection.workspace_id = ${workspaceId}
                    AND connection.user_id = ${userId}
                    AND connection.runtime_key = ${runtimeId}
                    AND connection.status = 'connected'
                    AND connection.external_account_id IS NOT DISTINCT FROM ${accountId}`;
              if (!connection) {
                 throw new Error('the personal AI runtime connection is no longer usable');
              }
              if (takesBaseUrl(runtimeId)) {
                 const stored = connection.metadata?.baseUrl;
                 const baseUrl = typeof stored === 'string' ? lmStudioBaseUrl(stored) : null;
                 if (baseUrl === null) {
                    throw new Error('the personal AI runtime connection is no longer usable');
                 }
                 const sealed = connection.credential_sealed ? Buffer.from(connection.credential_sealed) : null;
                 const sealer = sealed && config.integrationKey ? sealerFromKey(config.integrationKey) : null;
                 if (sealed && !sealer) {
                    throw new Error('the personal AI runtime connection is no longer usable');
                 }
                 return {
                    type: 'api_key',
                    token: sealed && sealer ? sealer.open(sealed) : LMSTUDIO_NO_TOKEN,
                    accountId: connection.external_account_id,
                    accountName: connection.external_account_name,
                    baseUrl,
                 };
              }
              if (isApiTokenRuntime(runtimeId)) {
                 const sealer = config.integrationKey ? sealerFromKey(config.integrationKey) : null;
                 const sealed = connection.credential_sealed ? Buffer.from(connection.credential_sealed) : null;
                 if (!sealer || !sealed) {
                    throw new Error('the personal AI runtime connection is no longer usable');
                 }
                 // Amazon Bedrock is called in the Region its key was made for.
                 const stored = connection.metadata?.region;
                 const region = takesRegion(runtimeId) && typeof stored === 'string' ? awsRegion(stored) : null;
                 if (takesRegion(runtimeId) && region === null) {
                    throw new Error('the personal AI runtime connection is no longer usable');
                 }
                 return {
                    type: 'api_key',
                    token: sealer.open(sealed),
                    accountId: connection.external_account_id,
                    accountName: connection.external_account_name,
                    ...(region ? { region } : {}),
                 };
              }
              if (
                 runtimeId === 'claude' ||
                 runtimeId === 'codex' ||
                 runtimeId === 'cursor' ||
                 runtimeId === 'kimi' ||
                 runtimeId === 'kiro' ||
                 runtimeId === 'grok' ||
                 runtimeId === 'qoder' ||
                 runtimeId === 'mistral'
              ) {
                 return {
                    type: 'oauth',
                    token:
                       runtimeId === 'codex'
                          ? CODEX_CLI_LOGIN
                          : runtimeId === 'cursor'
                            ? CURSOR_CLI_LOGIN
                            : runtimeId === 'kimi'
                              ? KIMI_CLI_LOGIN
                              : runtimeId === 'kiro'
                                ? KIRO_CLI_LOGIN
                                : runtimeId === 'grok'
                                  ? GROK_CLI_LOGIN
                                  : runtimeId === 'qoder'
                                    ? QODER_CLI_LOGIN
                                    : runtimeId === 'mistral'
                                      ? MISTRAL_CLI_LOGIN
                                      : CLAUDE_CLI_LOGIN,
                    accountId: connection.external_account_id,
                    accountName: connection.external_account_name,
                 };
              }
              throw new Error('the personal AI runtime connection is no longer usable');
           },
           defaultModel: config.runtime.defaultModel,
           maxTokens: config.runtime.maxTokens,
           memory: runMemory ?? nullRunMemory(),
           sealer: config.integrationKey ? sealerFromKey(config.integrationKey) : null,
           ...(scm.provisioning ? { gitCredential: scm.gitCredential } : {}),
           github: (token) => new GitHubClient({ token }),
           ...(gitlabClient ? { gitlab: gitlabClient } : {}),
           extensions: { skills: skillRepository, mcp: mcpRepository, profile: agentProfiles, gateway: gatewayRoute },
           // Plugin tools need the sealing key: without it no plugin is installed.
           ...(pluginRepository
              ? {
                   plugins: {
                      plugins: pluginRepository,
                      runtime: pluginRuntime,
                      ttlMs: PLUGIN_MCP_TOKEN_TTL_MS,
                      containers: pluginContainers({
                         root: bundledPluginsRoot(),
                         publishAddr: config.docker.publishAddr,
                         hostAddr: config.docker.hostAddr,
                      }),
                   },
                }
              : {}),
           onSkipped: (names) => logger.warn('mcp server skipped: no gateway', { names }),
           onError: (message, error) =>
              logger.warn(message, { error: error instanceof Error ? error.message : String(error) }),
        }),
        memory: runMemory ?? nullRunMemory(),
        ...(scm.provisioning ? { gitCredential: scm.gitCredential } : {}),
        github: (token) => new GitHubClient({ token }),
        ...(gitlabClient ? { gitlab: gitlabClient } : {}),
        ...(reviewGate ? { reviewGate } : {}),
        onGateError: (error) =>
           logger.error('peer review failed', {
              error: error instanceof Error ? error.message : String(error),
           }),
        onCancelError: (error) =>
           logger.error('the runtime session could not be stopped; the run is still cancelled', {
              error: error instanceof Error ? error.message : String(error),
           }),
        onUsageError: (error) =>
           logger.error('usage was not recorded', {
              error: error instanceof Error ? error.message : String(error),
           }),
        onExchangeLogError: (error) =>
           logger.warn('a prompt log was not kept', {
              error: error instanceof Error ? error.message : String(error),
           }),
        tokenTtlSeconds: config.runtime.tokenTtlSeconds,
        maxContinuations: config.runtime.maxContinuations,
        onContinuationError: (error) =>
           logger.error('a run stopped at its limit could not be continued', {
              error: error instanceof Error ? error.message : String(error),
           }),
     });

// Every workspace sees the deployment's own runtime as a row it can bind
// agents to and probe. A failure here costs the listing, never the boot.
await syncPlatformRuntime(sql, runtimeHosts).catch((error: unknown) =>
   logger.error('could not sync the platform runtime', {
      error: error instanceof Error ? error.message : String(error),
   })
);

// Every workspace carries the default organization. A failure costs that
// workspace its missing roles until the next boot, never the boot itself.
await ensureOrganizationEverywhere(sql, (workspaceId, error) =>
   logger.error('could not provision the organization', {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
   })
);

// Every workspace also carries the skills pack, and its agents run on the
// deployment's own runtime unless a person bound them elsewhere. After the
// organization, so the agents it just provisioned are bound too.
const deploySkills = loadDeploySkills((error) =>
   logger.error('could not read the skills pack', {
      error: error instanceof Error ? error.message : String(error),
   })
);
await seedDefaultsEverywhere(sql, deploySkills, (workspaceId, error) =>
   logger.error('could not seed workspace defaults', {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
   })
);

// Native Bedrock and Kilo catalogues are gone. Subscription runtimes list
// their own models; the picker 503s rather than offering ids that cannot run.
const modelCatalog: ModelSource | null = null;

// Usage stays unpriced: there is no native price book, and a subscription
// reports cost only when its runtime sends one.
configureUsagePricing(null);

// Reading the ledger, and admitting a run. The executor builds its own ledger
// per run because it writes as the run happens; this one is for the request
// path, which only reads and cancels.
const runOptions = {
   sessions,
   runs: new RunRepository(sql),
   ledger: new RunLedger({ sql }),
   issues,
   boards,
   idempotency,
   sql,
};

const cancelPersonalRuntimeRun = async (runId: string): Promise<void> => {
   const [run] = await sql<Array<{
      workspace_id: string;
      runtime_id: string | null;
      runtime_session_id: string | null;
   }>>`
      SELECT workspace_id, runtime_id, runtime_session_id FROM runs WHERE id = ${runId}`;
   if (!run) return;
   await runOptions.ledger.markCancelled(runId).catch((error: unknown) => {
      // A run that ended after revocation selected it still owns a warm
      // personal session, so only the ledger transition is unnecessary.
      if (!(error instanceof RunTerminal)) throw error;
   });
   if (!run.runtime_session_id) return;
   const target = await resolveTarget(sql, run.workspace_id, run.runtime_id, runtimeHosts);
   const stop = transport.stopStrict;
   if (!target || !stop) throw new Error('the runtime session stop cannot be confirmed');
   await stop({ target, runtimeSessionId: run.runtime_session_id });
};

const cancelPersonalRuntimeRuns = async (runIds: string[]): Promise<void> => {
   const results = await Promise.allSettled(runIds.map(cancelPersonalRuntimeRun));
   const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason as unknown] : []
   );
   if (failures.length > 0) {
      throw new AggregateError(failures, 'one or more personal runtime sessions could not be stopped');
   }
};

const registry = new Registry();
registry.registerAll(meMounts({ sessions, identity, nested: accountRoutes({ boards, sql }) }));
registry.registerAll(
   workspaceMounts({
      sessions,
      workspaces,
      secrets,
      cancelRuntimeRuns: cancelPersonalRuntimeRuns,
      autoseed: async (workspaceId) =>
         autoseedWorkspace(sql, workspaceId, {
            skills: deploySkills,
            syncRuntime: () => syncPlatformRuntime(sql, runtimeHosts, { workspaceId }),
            onError: (step, error) =>
               logger.error('could not autoseed workspace', {
                  workspaceId,
                  step,
                  error: error instanceof Error ? error.message : String(error),
               }),
         }),
      onAutoseedError: (workspaceId, error) =>
         logger.error('could not autoseed workspace', {
            workspaceId,
            error: error instanceof Error ? error.message : String(error),
         }),
   })
);
registry.registerAll(secretsMounts({ sessions, secrets }));
registry.registerAll(
   boardMounts({ sessions, boards, idempotency, nested: boardRunRoutes(runOptions) })
);
// Work tracking: subscriptions and inbox rows after writes, and the stage
// barrier on sub-issues. Dispatch only where runs can execute, as below.
const workDispatch = runOptions.runs;
const workHooks = workTrackingHooks({ sql, issues, dispatch: workDispatch, release: releaseTask });
const commentOptions = {
   sessions,
   comments,
   issues,
   idempotency,
   broadcaster,
   attachments,
   storage,
   hooks: workHooks,
   extensions: commentTrackingRoutes({ sql, comments, broadcaster }),
   // A person's comment that mentions an agent (or replies to the assignee)
   // queues a task for it.
   triggers: commentTriggers({
      sql,
      issues,
      enqueue: agentEnqueue,
      report: (error: unknown) =>
         logger.error('comment trigger failed', { error: error instanceof Error ? error.message : String(error) }),
   }),
};
registry.registerAll(
   issueMounts({
      scm: scmSync,
      // Without this, `milestoneId` on a create or patch is accepted and silently
      // does nothing — and a task then reaches the git host with no milestone.
      milestones: goalLinker,
      sessions,
      issues,
      boards,
      idempotency,
      broadcaster,
      // Who may hand work to which agent (an agent's assign scope).
      agentAccess: agentAccessGuard(sql),
      nested: issueCommentRoutes(commentOptions),
      relations: issueRelationRoutes({ issues, dependencies, reviews, gate: reviewGate }),
      gate: reviewGate,
      // A task's own repository (migration 262), resolved like a project's.
      resolveRepository: async (workspaceId, repository) => {
         if (repository.provider === 'gitlab') {
            const resolved = await resolveGitLabRepository({ gitlabToken }, workspaceId, repository.fullName);
            return { provider: 'gitlab', id: resolved.gitlabProjectId, fullName: resolved.gitlabProjectPath };
         }
         const resolved = await resolveRepository({ githubToken }, workspaceId, repository.fullName, null);
         return { provider: 'github', id: resolved.githubRepoId, fullName: resolved.githubRepoFullName };
      },
      runs: issueRunRoutes(runOptions),
      // A task handed to an agent starts on its own. Only where runs can
      // execute: without an executor a queued run would sit forever.
      dispatch: runOptions.runs,
      stages: stageGate(sql),
      hooks: workHooks,
      // Quick actions queue through the runtime's task queue.
      tracking: issueTrackingRoutes({
         sql,
         issues,
         boards,
         comments,
         broadcaster,
         dispatch: workDispatch,
         hooks: workHooks,
         enqueue: quickActionEnqueue,
         ...(reviewGate ? { gate: reviewGate } : {}),
      }),
      artifacts: issueArtifactRoutes({ artifacts: runArtifacts, issues })
         .route('/', issueArtifactPreviewRoutes({ issues, tokens: previewTokens, builds: siteBuilds }))
         .route(
            '/',
            issuePreviewEnvironmentRoutes({
               issues,
               environments: previewEnvironments,
               env: config.integrationKey ? new PreviewEnvStore({ sql, sealer: sealerFromKey(config.integrationKey) }) : null,
               // The agent the task is assigned to, else the last one that worked it:
               // a task in review is often a person's by then. Queued like any other
               // task, so it is the dispatcher that starts it.
               ...(defaultTarget
                  ? {
                       fix: async (issue, instructions, userId) => {
                          const [last] = issue.assigneeAgentId
                             ? []
                             : await sql`SELECT agent_id FROM runs WHERE issue_id = ${issue.id} AND kind = 'agent' ORDER BY created_at DESC LIMIT 1`;
                          const agentId = issue.assigneeAgentId ?? (last?.agent_id as string | undefined) ?? null;
                          if (!agentId) return null;
                          return quickActionEnqueue(sql, { workspaceId: issue.workspaceId, issueId: issue.id, agentId, kind: 'agent', source: 'quick_action', prompt: instructions, requestedBy: userId });
                       },
                    }
                  : {}),
               source: (issue) =>
                  scm.provisioning
                     ? pullRequestSource(
                          { sql, github: async (workspaceId: string, owner?: string | null) => new GitHubClient({ token: (await scm.gitCredential(workspaceId, owner)).password }) },
                          issue
                       )
                     : Promise.resolve(null),
            })
         ),
      attachments: issueAttachmentRoutes({
         attachments,
         issues,
         storage,
         // Without storage there is no cap to enforce, because there is
         // nowhere to put a file; the route answers 503 before it reads one.
         maxBytes: config.storage?.maxBytes ?? 0,
      }),
   })
);
registry.registerAll(commentMounts(commentOptions));
registry.registerAll(
   publicApiMounts({
      personalTokens: personalTokenResolver(sql),
      sql,
      issues,
      comments,
      boards,
      projects,
      workspaces,
      plugins: pluginRuntime,
      installations: pluginRepository,
      broadcaster,
   })
);
registry.registerAll(
   pluginMounts({
      sessions,
      sql,
      plugins: pluginRepository,
      runtime: pluginRuntime,
      network: pluginNetwork,
      publicUrl: config.integrations.publicUrl,
      appUrl: config.integrations.appUrl ?? config.auth.baseUrl,
      workspaceSlug: async (workspaceId: string) => {
         const [row] = await sql`SELECT slug FROM workspaces WHERE id = ${workspaceId}`;
         return (row?.slug as string | undefined) ?? null;
      },
      oauthStates: pluginOAuthStates,
      // Each provider gets only its own client: Google's for Google's
      // authorization server, the GitHub App's for GitHub's.
      oauthClients: async (provider) => {
         if (provider === 'google') return config.integrations.googleOAuth;
         if (provider === 'github') return githubApp ? githubApp.oauthClient() : null;
         return null;
      },
   })
);
// Plugin hooks run in every server process; the cursor and schedule rows are
// claimed with SKIP LOCKED, so two processes never deliver the same thing.
const pluginHooks = pluginRepository
   ? new PluginHookRunner({
        sql,
        plugins: pluginRepository,
        caller: new PluginCaller({
           plugins: pluginRepository,
           runtime: pluginRuntime,
           network: pluginNetwork,
           publicUrl: config.integrations.publicUrl,
        }),
        onError: (message, error) =>
           logger.error(message, { error: error instanceof Error ? error.message : String(error) }),
     })
   : null;
pluginHooks?.start();

/**
 * Autopilots. Always served: reading and editing them needs no model
 * credential. A webhook trigger needs the encryption key for its signing
 * secret, and without one the create answers 412 rather than storing a
 * secret in the clear.
 */
const autopilots = new AutopilotRepository({
   sql,
   sealer: config.integrationKey
      ? sealerFromKey(config.integrationKey)
      : unavailableSealer('INTEGRATION_ENCRYPTION_KEY is not set'),
});
const fireAutopilotNow = (input: FireInput) =>
   fireAutopilot({ sql, issues, enqueue: autopilotEnqueue }, input);

// Loops are autopilots (ADR-0020): the same mount, with the run controls,
// templates and drafting a Loop adds. Cancel goes through the ledger, the
// way the runs mount's does; a draft uses a model only where the workspace
// can run one.
const loopLedger = new RunLedger({ sql });
const fireDeps = { sql, issues, enqueue: autopilotEnqueue };
registry.registerAll(
   autopilotMounts({
      sessions,
      sql,
      autopilots,
      fire: fireAutopilotNow,
      idempotency,
      retry: (input) => retryAutopilotRun(fireDeps, input),
      cancelRun: (runId) => loopLedger.markCancelled(runId),
      drafter: new LoopDrafter({ completion, defaultModel: config.runtime.defaultModel }),
      canUseModel: hasAgentExecution,
   })
);
registry.registerAll(autopilotWebhookMounts({ autopilots, fire: fireAutopilotNow, logger }));
registry.registerAll(
   webhookMounts({
      inbound: scmInbound,
      deliveries: new WebhookDeliveries(sql),
      secret: config.git?.webhookSecret ?? null,
      // The secret GitHub issued with the App, so a manifest-created App's
      // deliveries verify without an operator copying it into the environment.
      secrets: async () => [githubApp ? await githubApp.webhookSecret() : null],
      logger,
   })
);
registry.registerAll(
   milestoneMounts({ sessions, milestones, issues, idempotency, broadcaster, scm: scmSync })
);
registry.registerAll(
   cycleMounts({ sessions, cycles, issues, idempotency, broadcaster })
);
registry.registerAll(attachmentMounts({ sessions, attachments, storage }));
registry.registerAll(artifactMounts({ sessions, artifacts: runArtifacts, issues, storage }));
registry.registerAll(artifactPreviewMounts({ artifacts: runArtifacts, tokens: previewTokens, storage, builds: siteBuilds }));
registry.registerAll(
   projectMounts({
      sessions,
      projects,
      idempotency,
      scm: scm.provisioning,
      scmWorkspaces,
      connections,
      githubToken,
      gitlabToken,
      logger,
      sql,
      milestones,
      issues,
      milestoneGenerator: new ProjectMilestoneGenerator({
         completion,
         skills: skillRepository,
         defaultModel: config.runtime.defaultModel,
      }),
      taskGenerator: new ProjectMilestoneTaskGenerator({
         completion,
         skills: skillRepository,
         defaultModel: config.runtime.defaultModel,
         loadAgents: (workspaceId) => listAssignableAgents(sql, workspaceId),
      }),
   })
);
registry.registerAll(runMounts(runOptions));
const companion = new Companion(sql, executor);
registry.register(companionMount({ sql, sessions, companion, idempotency }));
const companionSweep = setInterval(() => { void companion.sweep().catch(error => logger.error('companion sweep failed', { error: String(error) })); }, 15_000);
companionSweep.unref();
// `create_milestone`: an agent files a milestone for the person who asked.
registerMilestoneTool({ sql, milestones, boards, scm: scmSync });
// Berry's tools for a running task, behind its task token (not a session).
registry.registerAll(agentToolMounts({ sql, storage, issues, projects,
   snapshotCache: config.runtime.snapshotCache ? snapshotCache(config.runtime.snapshotCache) : null,
   ...(scm.provisioning ? { github: async (workspaceId: string, owner?: string | null) => new GitHubClient({ token: (await scm.gitCredential(workspaceId, owner)).password }) } : {}),
   ...(gitlabClient ? { gitlab: gitlabClient } : {}),
   // `link_project_repository`: the same resolution a person's repository
   // picker goes through, so an agent can link exactly what a person could.
   repositories: connections
      ? {
           resolve: (workspaceId, fullName, requesterId) =>
              resolveRepository({ githubToken }, workspaceId, fullName, requesterId),
           link: async (workspaceId, projectId, repository) => {
              await projects.update(workspaceId, projectId, {
                 descriptionSet: false,
                 startDateSet: false,
                 targetDateSet: false,
                 leadSet: false,
                 githubRepoSet: true,
                 githubRepoId: repository.githubRepoId,
                 githubRepoFullName: repository.githubRepoFullName,
                 gitlabRepoSet: true,
                 gitlabProjectId: null,
                 gitlabProjectPath: null,
              });
           },
        }
      : null,
}));
/**
 * Adapter control operations (availability, login, models, doctor): the
 * workstation CLIs on this machine, anything else in the runtime image.
 */
const runtimeControl = (request: RuntimeControlRequest, signal?: AbortSignal): Promise<RuntimeControlResponse> => {
   if (
      request.runtimeId === 'kiro' ||
      request.runtimeId === 'claude' ||
      request.runtimeId === 'codex' ||
      request.runtimeId === 'cursor' ||
      request.runtimeId === 'kimi' ||
      request.runtimeId === 'grok' ||
      request.runtimeId === 'qoder' ||
      request.runtimeId === 'mistral'
   ) {
      return kiroOnWorkstation.control(request, signal ?? AbortSignal.timeout(120_000));
   }
   const control = transport.control;
   if (!defaultTarget || !control) throw new Error('runtime control is unavailable');
   return control({
      target: defaultTarget,
      request,
      signal: signal ?? AbortSignal.timeout(30_000),
   });
};
const agentCore = config.agentCore;
registry.registerAll(
   runtimeMounts({
      sessions,
      sql,
      sealer: config.integrationKey ? sealerFromKey(config.integrationKey) : null,
      cancelRun: cancelPersonalRuntimeRun,
      runtimeControl,
      defaultTarget,
      hosts: runtimeHosts,
      health: async (target) => {
         if (target.driver === 'http') {
            const response = await fetch(`${(target.endpointUrl ?? '').replace(/\/+$/, '')}/ping`, {
               signal: AbortSignal.timeout(10_000),
            });
            if (!response.ok) throw new Error(`the runtime answered ${response.status}`);
            return;
         }
         if (target.driver === 'microvm') {
            if (!config.microvm || !microvmApi) throw new Error('Lambda MicroVMs are not configured');
            await microvmHealth(microvmApi, config.microvm);
            return;
         }
         if (!target.arn || !agentCore) throw new Error('AgentCore is not configured');
         await agentCoreRuntimeDriver({
            region: target.region ?? agentCore.region,
            runtimeArn: target.arn,
            qualifier: target.qualifier,
            ...(agentCore.credentials ? { credentials: agentCore.credentials } : {}),
         }).health();
      },
      // Only with AgentCore: a profile's idle timeout is a runtime setting.
      ...(agentCore
         ? {
              applyLifecycle: (arn: string, lifecycle: { idleRuntimeSessionTimeout: number; maxLifetime: number }) =>
                 applyLifecycle(
                    new BedrockAgentCoreControlClient({
                       region: agentCore.region,
                       ...(agentCore.credentials ? { credentials: agentCore.credentials } : {}),
                    }),
                    arn,
                    lifecycle
                 ),
           }
         : {}),
   })
);
registry.registerAll(
   organizationMounts({
      sessions,
      sql,
      ensureDiscovery: (workspaceId) => ensureDiscovery(sql, workspaceId, { autopilots, issues }),
   })
);
/** What resolves conflicts before review (`agents/conflicts.ts`): the repository read with the workspace's installation token. */
const conflictDeps: ConflictDeps = {
   sql,
   github: async (workspaceId, owner) => new GitHubClient({ token: (await scm.gitCredential(workspaceId, owner)).password }),
   onError: (message, error) => logger.warn(message, { error: error instanceof Error ? error.message : String(error) }),
};

registry.registerAll(
   reviewMounts({
      sessions,
      boards,
      queue: new ReviewQueue(sql),
      // The same credential runs clone with; null when no git host is
      // configured, in which case the list still serves and the diff says so.
      gitCredential: scm.provisioning ? scm.gitCredential : null,
      // An Approve that meets a conflict returns the task to its agent, the
      // way the AutoGate does.
      sendBack: { issues, runs: new RunRepository(sql) },
      // And after a merge, a task whose pull request now conflicts goes back
      // before anyone reviews it.
      conflicts: scm.provisioning ? conflictDeps : null,
      sql,
      onError: (message, error) =>
         logger.warn(message, { error: error instanceof Error ? error.message : String(error) }),
   })
);
registry.registerAll(inboxMounts({ sessions, inbox: new InboxRepository(sql), boards, sql }));
registry.registerAll(knowledgeMounts({ sessions, boards, knowledge: new KnowledgeRepository(sql), storage }));
registry.registerAll(
   workspaceReadMounts({
      sessions,
      sql,
      boards,
      catalogExtensions: workCatalogRoutes(),
      viewExtensions: savedViewRoutes({ sql }),
   })
);
registry.registerAll(pinMounts({ sessions, sql }));
registry.registerAll(joinLinkMounts({ sessions, sql }));
const conversationRepository = new ConversationRepository(sql);
// Once per process: a finished chat task posts its reply into the session.
// It hooks the ledger's terminal notification.
registerChatReplies({ sql, conversations: conversationRepository });
// A Loop's history and the Loops list follow its runs ending (ADR-0020).
registerLoopRunUpdates({ sql });
registerOrganizationToolsFor({ sql, issues, gate: reviewGate, limits: config.organization });
registry.registerAll(
   voiceMounts({
      sessions,
      sql,
      agents,
      conversations: conversationRepository,
      livekit: config.livekit,
   })
);
registry.registerAll(
   conversationMounts({
      sessions,
      conversations: conversationRepository,
      boards,
      sql,
      // Chat runs as agent tasks through the runtime's queue, and the
      // dispatcher is asked to look now rather than on its next beat: someone
      // is watching this one arrive, and a poll interval of dead air before the
      // agent even starts is the most visible latency chat has. Completions
      // already do this; chat was left waiting.
      enqueue: async (sql, input) => {
         const queued = await agentEnqueue(sql, input);
         dispatcher?.nudge();
         return queued;
      },
      // No compute host: a reply is admitted only when it will run on the
      // workstation. Anything else would sit queued with nobody to claim it.
      ...(defaultTarget ? {} : { workstationRuntimes: WORKSTATION_RUNTIME_KEYS }),
      // Titles use the same subscription completion path as the planner;
      // unexecutable selections are refused before queue admission.
      complete,
      ledger: runOptions.ledger,
      runs: runOptions.runs,
      logger,
      listRepositories: (workspaceId) =>
         listRepositoriesAcrossAccounts(workspaceId, {
            token: (id) =>
               githubToken
                  ? githubToken(id)
                  : Promise.reject(new Error('GitHub is not connected to this workspace')),
         }).then(
            (listing) => listing.repositories
         ),
   })
);
registry.registerAll(
   editorMounts({
      sessions,
      assist:
         new EditorAssist({
              completion,
              defaultModel: config.runtime.defaultModel,
           }),
      // The new-project assistant is a completion too, so it is offered
      // exactly where the editor's rewrite is.
      projectDraft:
         new ProjectDraftAssist({
              completion,
              defaultModel: config.runtime.defaultModel,
           }),
   })
);
registry.registerAll(
   approvalMounts({
      sessions,
      approvals: new ApprovalRepository(sql),
      boards,
      issues,
      idempotency,
      // An accepted proposal or an answered escalation starts its task, the
      // same auto-dispatch an assignment gets. Only where runs can execute.
      ...(workDispatch ? { dispatch: workDispatch } : {}),
      stages: stageGate(sql),
      onDispatchError: (issueId, error) =>
         logger.error('could not start a task an approval released', {
            issueId,
            error: error instanceof Error ? error.message : String(error),
         }),
   })
);
registry.registerAll(
   integrationMounts({
      sessions,
      boards,
      connections,
      // The state store needs no key of its own — it holds a hash, not a
      // secret — but a deployment that cannot seal a token cannot finish a
      // handshake either, so the two travel together.
      states: connections ? new OAuthStateStore({ sql }) : null,
      github: config.integrations.github,
      githubApp,
      githubToken,
      // Not a secret, and not stored: the App's public name, so an install can
      // be offered on a deployment that signs people in with an App it did not
      // create. A stored App's slug wins.
      appSlug: config.auth.githubAppSlug,
      userAccess: githubUserAccess,
      // Disconnect for a sign-in-only GitHub link turns this off rather than
      // wiping the person's login token, which other workspaces still need.
      githubSettings,
      sql,
      completeAgentCoreAuthorization: scm.completeAgentCoreAuthorization,
      agentCoreAttention: scm.agentCoreAttention,
      publicUrl: config.integrations.publicUrl,
      appUrl: config.integrations.appUrl ?? config.auth.baseUrl,
      returnOrigins: config.auth.trustedOrigins,
      // Settings pages live under the workspace, so a callback needs its slug
      // to send the browser back to a page that exists.
      workspaceSlug: async (workspaceId: string) => {
         const [row] = await sql`SELECT slug FROM workspaces WHERE id = ${workspaceId}`;
         return (row?.slug as string | undefined) ?? null;
      },
      firstRunSetup,
   })
);
registry.registerAll(
   agentMounts({
      sessions,
      agents,
      idempotency,
      catalog: modelCatalog,
      logger,
      runs: runOptions.runs,
      ledger: runOptions.ledger,
      profile: agentProfiles,
   })
);
registry.registerAll(
   skillMounts({
      sessions,
      sql,
      skills: skillRepository,
      idempotency,
      importer: { fromGitHub: (url) => importFromGitHub(url) },
   })
);
registry.registerAll(mcpServerMounts({ sessions, sql, servers: mcpRepository }));
registry.registerAll(
   agentBuilderMounts({
      sessions,
      sql,
      builder: new AgentBuilder({ sql, complete, skills: skillRepository, agents, mcp: mcpRepository }),
   })
);
registry.registerAll(
   githubMounts({
      sessions,
      sql,
      settings: githubSettings,
      pullRequests,
      githubApp,
      connections,
      githubToken,
      userAccess: githubUserAccess,
   })
);
registry.registerAll(gitlabMounts({ sessions, sql, settings: gitlabSettings }));
registry.registerAll(usageMounts({ sessions, sql }));
registry.registerAll(logsMounts({ sessions, sql }));
registry.registerAll(learningMounts({ sessions, sql }));
registry.registerAll(
   eventMounts({ sessions, replay: new ReplayRepository(sql), boards, broadcaster })
);
registry.registerAll(
   authMounts({
      sessions,
      sql,
      devSession:
         auth && config.auth.devLogin ? (userId) => devSessionCookies(auth, userId) : null,
   })
);
if (auth) {
   registry.registerAll(betterAuthMounts({ handler: (request) => auth.handler(request) }));
}
registry.registerAll(
   platformMounts({
      database: () => checkDatabase(sql),
      version: VERSION,
      metrics: {
         sql,
         // Null rather than zero on a server that does not dispatch: "this
         // process runs no runs" and "this process is running none right now"
         // are different facts, and a zero would read as the second.
         inflight: () => dispatcher?.inflight ?? null,
         version: VERSION,
      },
      capabilities: {
         // Reported by whichever server answers, so they have to agree. Only
         // what this process can actually do is true; the rest arrive with the
         // mounts that provide them.
         // Native compute, or a live subscription in the workspace this read
         // is about. Refreshed per read so connecting a runtime takes effect.
         // Another workspace's connection does not count.
         agentExecution: executionForRequest,
         aiProviders: aiProvidersForRequest,
         metrics: true,
         // The event streams are served here now. The relay is not wired, so
         // a fact published by another process arrives on the next poll
         // rather than instantly — later, never lost, because the stream
         // replays from PostgreSQL and Valkey only ever wakes it.
         realtime: true,
         storage: storage !== null,
         valkey: false,
         // Planning is a completion task, including subscription-backed ones,
         // for the same workspace this read is about.
         planner: executionForRequest,
         modelGateway: false,
         // LiveKit credentials are present: the browser can open a voice room.
         voiceAgents: config.livekit !== null,
         // What the sign-in page believes: true when the GitHub OAuth App
         // can complete a round trip and Better Auth can hold the session.
         githubSignIn: auth !== null && config.auth.github !== null,
         passwordlessLogin: config.auth.devLogin,
         emailRegistration: auth !== null,
         magicLink: auth !== null && config.auth.mail !== null,
         passwordReset: auth !== null && config.auth.mail !== null,
         twoFactor: auth !== null,
      },
      signInOrigin: config.auth.baseUrl,
   })
);

/**
 * What turns a queued run into a running one.
 *
 * Only where there is an executor: a server with no model credential can serve
 * the ledger and admit runs, and a dispatcher there would claim work it cannot
 * do and fail every run it touched.
 */
const dispatcher = new Dispatcher({
   sql,
   executor,
   logger,
   concurrency: config.runtime.concurrency,
   interactiveConcurrency: config.runtime.interactiveConcurrency,
   // Without a compute host this process can only run the workstation CLIs.
   ...(defaultTarget ? {} : { onlyAiRuntimeKeys: [...WORKSTATION_RUNTIME_KEYS] }),
});
dispatcher.start();

// The auto-improve observer: watches every running run (companion ones too,
// which the dispatcher's sweep skips) and restarts the silent ones, logging
// each action to learning_actions.
const runObserver = new RunObserver({ sql, markCancelled: (runId) => loopLedger.markCancelled(runId), logger });
runObserver.start();

// The canary: doctors each connected AI runtime daily and when its CLI version
// changes, so a CLI release that breaks Berry pauses the runtime before tasks
// reach it (runtime/runtime-doctor.ts).
const stopRuntimeDoctor = startRuntimeDoctorMonitor({
   sql,
   runtimeControl,
   sealer: config.integrationKey ? sealerFromKey(config.integrationKey) : null,
   log: logger,
});

// Run streams read the moment their run's events commit, through one shared
// LISTEN, instead of each polling the database eight times a second.
const stopRunEventListener = listenForRunEvents(sql, {
   onError: (error) =>
      logger.error('run streams could not listen for events; polling only', {
         error: error instanceof Error ? error.message : String(error),
      }),
});

/**
 * Publish, then review.
 *
 * The files a writable run saved on the task (`collect_file`, `attach_file`, or
 * `write_file` without a workspace) are put on a branch and into a pull request
 * before the reviewer is asked anything, because that is what makes the work
 * reviewable: without this step the reviewer sees a summary and no diff,
 * nothing merges, and the next task checks out a repository missing everything
 * before it. A read-only run's files stay on the task. Publishing never
 * throws — a run whose files could not be committed is still reviewed on the
 * files themselves.
 */
const followupWorker = reviewGate
   ? new FollowupWorker({
        sql,
        review: async (runId) => {
           await publishRunArtifacts(
              {
                 sql,
                 github: async (workspaceId: string, owner?: string | null) =>
                    new GitHubClient({
                       token: (await scm.gitCredential(workspaceId, owner)).password,
                    }),
                 ...(storage ? { openArtifact: (key: string) => storage.open(key) } : {}),
                 onError: (message, error) =>
                    logger.error(message, {
                       error: error instanceof Error ? error.message : String(error),
                    }),
              },
              runId
           );
           // A pull request that conflicts with work merged while its run was
           // going goes back to its author now, not at Approve; the gate then
           // finds the task out of review and leaves it.
           await afterDelivery(conflictDeps, { runId });
           return reviewGate.review(runId);
        },
        logger,
        // Review completions use dispatcher slots too. Cap them at half the
        // configured local throughput, never above eight, so publication and
        // review cannot crowd all implementation work out of the queue. Never
        // below two, so one slow review does not hold up every other one.
        concurrency: Math.max(2, Math.min(8, Math.ceil(config.runtime.concurrency / 2))),
     })
   : null;
followupWorker?.start();

// Schedules use the shared admission policy, including subscriptions.
// A workspace with no execution connection keeps its slot due: the firing
// is skipped, not recorded as a failure, so a later reconnect can still run it.
// Several servers may run this;
// sys_cron_executions lets exactly one fire each slot.
const autopilotScheduler = new AutopilotScheduler({
   sql,
   fire: fireAutopilotNow,
   retryPending: (input) =>
      retryPendingAutopilot({ sql, issues, enqueue: autopilotEnqueue }, input.autopilotRunId),
   logger,
   canFire: hasAgentExecution,
});
autopilotScheduler?.start();

// Event triggers and run time limits. Safe with any number of servers: one
// cursor row read under SKIP LOCKED, and a unique key per (trigger, event).
const loopWorker = new LoopWorker({
   sql,
   fire: fireAutopilotNow,
   retryPending: (input) => retryPendingAutopilot(fireDeps, input.autopilotRunId),
   cancelRun: (runId) => loopLedger.markCancelled(runId),
   logger,
});
loopWorker.start();

const app = createApp(registry);

// A request addressed to a preview's host name is that preview's; every other
// request is Berry's and never sees the proxy.
const toPreview = previewEnvironments ? previewProxy(previewEnvironments, config.previews.domain, fetch, config.docker.hostAddr) : null;
const toSite = siteBuilds ? sitePreviewProxy(siteBuilds, config.previews.domain, fetch, config.docker.hostAddr) : null;
const server = serve({
   fetch: async (request, env) => (await toPreview?.(request)) ?? (await toSite?.(request)) ?? app.fetch(request, env),
   hostname: config.apiAddr.host,
   port: config.apiAddr.port,
});
logger.info('Berry server listening', {
   apiAddr: `${config.apiAddr.host}:${config.apiAddr.port}`,
   environment: config.appEnv,
   // Named at boot so an operator can see where tasks are sent, without
   // reading the environment back.
   agentRuntime: defaultTarget
      ? defaultTarget.driver === 'http'
         ? defaultTarget.endpointUrl
         : defaultTarget.driver === 'microvm'
           ? `microvm ${defaultTarget.arn}`
           : defaultTarget.arn
      : 'none',
   // Named at boot because a server that admits runs but does not execute them
   // looks identical from outside until the first one sits queued forever.
   runDispatch: dispatcher ? `${config.runtime.concurrency} at a time` : 'off',
   // Schedules fire beside the dispatcher and nowhere else.
   autopilotSchedules: autopilotScheduler ? 'on' : 'off',
   loopEvents: 'on',
   // Named at boot because recall is invisible from outside: an agent with no
   // memory and an agent whose store is misconfigured both just start fresh.
   runMemory: runMemory ? 'agentcore' : 'off',
   // Named at boot so an operator can see whether a run can reach a
   // repository, without reading the environment back.
   integrations: connections
      ? config.integrations.github && config.integrations.publicUrl
         ? 'github'
         : 'no provider credentials'
      : 'no encryption key',
   // Named at boot so a missing BERRY_AUTH_GITHUB_* is visible before anyone
   // meets a disabled button.
   signIn: auth
      ? config.auth.github
         ? 'github'
         : 'no GitHub sign-in credentials'
      : 'off',
   mounts: registry.prefixes,
});

/**
 * The one-time token that lets the first person set this deployment up.
 *
 * Printed only while there is no GitHub App and nobody with an account: until
 * the App exists there is no way to sign in, and until someone is signed in
 * there is no way to create the App. The token stands in for a session on the
 * App manifest route and on nothing else, it is good once, and it stops working
 * the moment either an App or a user exists. Restarting the server prints a new
 * one, which is what to do if the App is never created.
 */
if (firstRunSetup && (await firstRunSetup.available())) {
   logger.info(
      'nobody has set this deployment up yet. Create the GitHub App from the browser with this one-time setup token, or send it as the x-berry-setup-token header on POST /api/v1/integrations/github/app/manifest. It works once, and only until an App or a user exists.',
      { setupToken: firstRunSetup.token }
   );
}

// Drain on SIGTERM before closing the pool, so a request in flight finishes
// rather than failing at the socket — but only for a few seconds: event streams
// never end on their own, and a close that waited on them would never exit.
const SHUTDOWN_GRACE_MS = 5_000;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
   process.once(signal, () => {
      logger.info('shutting down', { signal });
      // The dispatcher stops at once, before the HTTP drain: it aborts what it
      // is running, and a run left mid-flight is reclaimed from its lease
      // rather than recorded from a process on its way out. Stopped after the
      // drain, it went on claiming queued runs for those seconds, and each one
      // it claimed died with this process (2026-12-19).
      const dispatcherStopped = dispatcher ? dispatcher.stop() : Promise.resolve();
      void drain(server, { graceMs: SHUTDOWN_GRACE_MS }).then(() => {
         void Promise.all([
            Promise.resolve(stopRuntimeDoctor()),
            dispatcherStopped,
            stopRunEventListener.then((stop) => stop()).catch(() => undefined),
            followupWorker ? followupWorker.stop() : Promise.resolve(),
            autopilotScheduler ? autopilotScheduler.stop() : Promise.resolve(),
            loopWorker.stop(),
            pluginHooks ? pluginHooks.stop() : Promise.resolve(),
            previewEnvironments ? previewEnvironments.stopAll() : Promise.resolve(),
         ])
            .then(() => authPool?.end())
            .then(() => database.close())
            .then(() => process.exit(0));
      });
   });
}
