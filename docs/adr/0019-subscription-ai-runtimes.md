# ADR-0019: User-scoped subscription AI runtimes

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** Berry platform
- **Related:** [ADR-0014](0014-agentcore-runtime-control-plane.md), [ADR-0017](0017-kilo-gateway-model-tiers.md)

## Context

Berry currently uses the word runtime for the compute host that receives a task envelope: an AgentCore Runtime or the same image over HTTP. Products people call an AI runtime are a different layer. Some are model providers, some are coding-agent processes, and some are frameworks that need credentials for another provider. Their account, model, authentication method, billing owner, and execution semantics cannot be inferred from one another.

A consumer subscription also is not an API entitlement. Several official CLIs can use a subscription only while the CLI owns its login on the same machine. Copying that credential into Berry, reading a browser cookie, or presenting an undocumented OAuth client would cross the provider's supported boundary. Berry is self-hosted and can run remotely from the person's laptop, so a local login is not reachable unless the provider offers a documented delegated token or server protocol.

## Decision

1. **Keep compute hosts separate.** Existing `agent_runtimes`, runtime profiles, and `/api/v1/runtimes/{id}` continue to describe where task envelopes run. The AI runtime catalog describes which agent or inference implementation works inside that host.
2. **Keep four identities explicit.** Every catalog item names its runtime product, execution mode (`direct_inference` or `agent_process`), underlying model-provider behavior, and billing/authentication method. Framework installation never implies model access.
3. **Connections belong to one person, and connected ones take agent work.** A connection is keyed by `(workspace, user, runtime)`. Once any subscription runtime is connected in the workspace, agent runs use one: the task override, then the project's runtime, then the authorizing person's preference, then that person's newest connection, then the workspace's newest connection. The run snapshots that connection. Completion calls stay on Bedrock or Kilo. An explicit Berry-managed override on one task stays there too.
4. **Snapshot selection at admission.** Runtime key, model selection, and connection id are copied onto the run when it is queued. Later changes to preferences or task settings do not retarget queued work.
5. **No silent fallback.** A missing, expired, unsupported, or exhausted subscription fails with a normalized actionable error. Berry never falls back to Bedrock, Kilo, a paid API key, another runtime, another model, or another person's account.
6. **Official credential ownership only.** Runtime-managed login remains in the provider process and its supported credential store. Berry stores a credential only for an official integration flow intended for third-party/server use, sealed with `INTEGRATION_ENCRYPTION_KEY`. Disconnect clears Berry-managed credentials and cancels runs using that connection.
7. **The product server does not call a model.** Model and agent SDK imports remain under `server-ts/src/agents/runtime/`. The product server stores catalog facts and selections, creates envelopes, and records normalized lifecycle events. Kiro is started on the workstation by that server; the runtime image's adapter registry stays empty.
8. **Preserve agent semantics.** A direct-inference adapter and an agent-process adapter implement different interfaces. Agent-process adapters stream tool and execution events and retain their own session/cancellation semantics instead of being flattened into text generation.
9. **Executable adapter: Kiro.** Kiro's official headless credential is a paid-plan API key. Berry seals that key, gives each run an empty CLI home, and passes the key only into that process. Kiro's own shell and file tools are denied. Berry tools are the only MCP server it may call. `kiro-cli` runs on the user workstation, started by the Berry server as its own process, with `acp --agent-engine=v3`. It is not bundled and it is not started inside the runtime container. GitHub Copilot is not a Berry runtime. GitHub sign-in and the GitHub App stay for identity and repository access.
10. **Catalog lists only connectable runtimes.** Settings shows a product when Berry can start its official child on a CLI-owned login. A known protocol with no safe credential path is omitted until that adapter is live, not shown as a blocked placeholder.

## Current state (2026-10-14)

- Updated 2026-11-10: Berry provides one model of its own. With `BERRY_BEDROCK_MODEL` (and `BERRY_BEDROCK_REGION`) set, chat replies and the product's own single calls (chat titles and follow-ups, the editors' AI help, project drafts, milestones and tasks generated from a brief, Loop drafts, the agent builder) run on that light Bedrock model in every workspace, whatever the workspace has connected. They are queued with no AI-runtime selection and the envelope names the model (`platformModel`); the runtime image calls Bedrock with its host's AWS credentials, so the product server still calls no model and no key travels on the envelope. Agent work on tasks, and the calls where an agent decides about it (triage, plan generation, the review gate), stay on the workspace's own providers, with no fallback to Bedrock. The list is `PLATFORM_MODEL_PURPOSES` in `server-ts/src/runtime/platform-model.ts`. Updated the same day: the Orchestrator runs on it too, for everything it does (triage and routing, a task assigned to it, a completion that falls back to running as it), since it is Berry's own router rather than a workspace's agent.
- Updated 2026-12-02: Berry no longer has a model of its own; the 2026-11-10 entry above is withdrawn. Amazon Bedrock is an AI provider like the others (`bedrock` in `server-ts/src/runtime/ai-runtime-catalog.ts`): a person pastes a Bedrock API key and its AWS Region, Berry seals the key in `ai_runtime_connections`, lists the inference profiles and on-demand text models the key may call, and the runtime image calls Bedrock's Converse API with the key as a bearer token (`api-token-model.ts`). Chat replies, the product's single calls and everything the Orchestrator does now pick a provider the way other agents do (the agent's tier, a chat's chosen model), and are refused when nothing is connected. `BERRY_BEDROCK_MODEL`, `src/runtime/platform-model.ts` and the envelope's `platformModel` are gone; migration 267 drops the short-lived `workspace_platform_models` table (266). `BERRY_BEDROCK_*` remain only as AWS credentials for AgentCore and media calls.

- The desktop VS Code companion at `apps/vscode` (`@berry/vscode`) connects as a person and lists open tasks. The bridge implementation under review lets a person explicitly start its workstation CLI bridge for Kiro, Claude Code or Codex after using the CLI's official login. It runs one task at a time in an existing open folder, using the existing ACP/stream-json adapters and Berry MCP tools with native shell/write/delete tools denied. It copies no credential stores and starts no Berry, Next or Postgres server. vscode.dev, Remote SSH and WSL are outside this desktop slice.
- The human-approved transport decision for the implementation under review is outbound HTTP(S) pull to the saved origin's `/api/v1/companion` routes. Berry queues and snapshots the personal connection as before. Hosted dispatch excludes companion-bound connections: those runs never invoke AgentCore, `BERRY_AGENT_RUNTIME_URL`, or a CLI beside the hosted server. The companion announces folder paths and GitHub remotes, exclusively claims with `SKIP LOCKED`, heartbeats a 60-second lease, and posts the existing `LifecycleEvent` shapes. The run ledger remains the only run-state writer; ownership, usage and event cursors use existing dispatch metadata, without migrations.
- The person's PAT authorizes control only (connection/folder announcement, claim, heartbeat and cancel acknowledgement). It never enters the task envelope. The existing task-scoped agent-tools token authorizes the run. Current membership and the snapshotted connection owner are checked per operation.
- Cancellation is recorded on the ledger first, then seen by the companion's heartbeat; the companion aborts the child and acknowledges it, retaining adapter termination semantics. Heartbeat silence stops the local child and expires the server lease. A second companion never steals leased work. Work unclaimed for two minutes or abandoned after lease expiry fails with a prompt to connect the VS Code companion on the machine with the folder and CLI login; there is no API/native fallback.
- `cwd` is the unique open folder whose remote matches the task project's `githubRepo`, case-insensitively. Without a repository, exactly one open folder is required. Ambiguity fails with instructions to open the project folder. The companion never clones, zips or creates another checkout; changes stay in the person's folder for review. See [the transport contract](../api/gateway-v1.md#desktop-companion-pull-transport).

- Distinct simultaneous Settings and companion connections remain unsupported by migration 220's unique active-connection index. Cross-host connection attempts fail without replacing the existing connection. Changing that index requires a forward migration outside the current no-migration scope.
- Native Bedrock and Kilo are gone. Agent runs and completions require a connected subscription. `berry-native` is refused.
- Completions use the first connected model on the agent's selected tier. With none placed, they fail.
- The catalog is Kiro, Claude, Codex, Cursor, Kimi, Grok, and Qoder. OpenCode, OpenClaw, Hermes, Pi, Antigravity, Trae, and Qwen are omitted until their adapters ship.

## Historical current state (2026-10-08)

- Kiro, Claude Code, and Codex are connectable. Each runs its CLI on the workstation and leaves the login in the CLI. Berry does not read or store those credential files. GitHub Copilot is not in the catalog. GitHub sign-in and the GitHub App stay for identity and repository access.
- The product server starts `kiro-cli acp --agent-engine=v3 --auth-method cli` on the workstation. v3 rejects `--agent`. `--auth-method cli` uses the `kiro login` already on the machine. The CLI is not in the runtime image, and that image's adapter registry is empty. Kiro does not give Berry a container per model. `kiro-cli chat --cloud` is a Kiro-hosted sandbox for a whole session; Berry does not set `_meta.kiro.executionTarget`.
- With a subscription connected, Settings → Model tiers places that runtime's models on BerryMax, BerryXHigh, BerryHigh, BerryMid and BerryLow (`workspace_tier_models`, keys `runtime/model`). The same model may sit on more than one tier. A tier holds at most three, and a model only once inside one tier. A run with no explicit model uses the first model on the Berry agent's tier that this runtime offers. A completion runs as the Orchestrator, except a plan, which runs as the Planner. Either way it uses the first connected model on that agent's selected tier. With no model placed there, the call stays on Bedrock or Kilo.
- Subscription usage is recorded from Kiro's context breakdown and stored unpriced. Credits and a usage percentage are not token counts.

## Selection precedence

For an agent run:

1. task or conversation override (`berry-native` is refused);
2. the task's project runtime, when the task itself has none;
3. the authorizing person's workspace preference;
4. the first connected model on the agent's tier;
5. that person's newest connected subscription runtime;
6. the workspace's newest connected subscription runtime.

An explicit selection must have a connected runtime in the workspace. There is no native fallback.

## Adapter contract

All adapters report identity, capabilities, installation availability, authentication state, models, usage when exposed, and normalized errors. Direct inference adapters start or resume model conversations and stream model/tool-request events. Agent-process adapters start or resume the provider's agent session, stream text/tool/execution/status events, accept cancellation and deadlines, and expose only tools admitted by Berry's organization and permission rules.

## Consequences

- Existing compute-host registrations and already-issued task envelopes remain valid; AI-runtime fields are additive and optional.
- Personal subscription work is snapshotted to one connection. Agent runs, including delegated and unattended ones, use a connected subscription so they are not billed to Kilo. Completion calls stay on the deployment model.
- Runtime products whose login is local-only require a future companion or a provider-supported remote boundary. Berry will not tunnel credential stores as a substitute.
- Provider catalog facts can age. The matrix records an evidence date and links official sources so availability can be reviewed without changing the wire contract.
