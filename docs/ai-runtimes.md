# AI runtimes

Berry distinguishes four facts that are often collapsed into one label:

1. **Execution host** — the AgentCore Runtime or HTTP runtime image that receives a Berry task envelope.
2. **AI runtime** — the model client or provider-owned agent process inside that host.
3. **Model provider** — the service that serves the selected model.
4. **Authentication and billing** — the account, credential, entitlement, and quota charged for the call.

Installing an agent framework does not grant model access. A consumer subscription is used only where the provider documents that path. Berry never extracts browser cookies, reads another CLI's credential store, impersonates a first-party client, or falls back to API billing or another account.

The desktop VS Code companion bridge under review can run Kiro, Claude Code and Codex on the
person's machine while hosted Berry remains the control plane. Use **Berry:
Start workstation CLI bridge** in a trusted local folder after signing in with
the official CLI. It pulls one run at a time over outbound `/api/v1`, matches
the project's GitHub remote (or requires a single open folder), and posts
lifecycle events to Berry's ledger with leased ownership and cancellation.
It copies no login stores, creates no second checkout, and never falls back
to API billing. An existing Settings CLI connection prevents connecting the same runtime from a different host; the existing connection is preserved. See [companion setup](../apps/vscode/README.md).

## What works in this release

**Kiro, Claude Code, Codex, Cursor, Kimi, Grok, Qoder, Mistral Vibe, and Gemini CLI are the connectable subscription runtimes.** Kiro uses the Kiro CLI already signed in on this workstation: Berry starts `kiro-cli acp --agent-engine=v3 --auth-method cli` and does not read or store its credential files. An API key is not collected. Claude uses the Claude Code CLI already signed in on this workstation: Berry starts `claude` and does not read or store its credential files. An API-key login is refused, so a connection cannot switch the account onto Console billing. Codex uses the Codex CLI already signed in with ChatGPT on this workstation: Berry starts `codex exec` and does not read or store its credential files. An API-key login is refused. Cursor uses the Cursor Agent CLI already signed in with a Cursor account on this workstation: Berry starts `cursor-agent --print --output-format stream-json` and does not read or store its credential files. `CURSOR_API_KEY` and `CURSOR_AUTH_TOKEN` are stripped from the child environment, so a connection cannot switch the account onto API billing. Kimi uses the Kimi Code CLI already signed in on this workstation: Berry starts `kimi acp` and does not read or store its credential files. The CLI owns its own `kimi` / `/login` account login, so Berry forwards no API key and answers no auth-token callback; a Moonshot platform API key is a separate path and is not used. Grok uses the Grok Build CLI already signed in on this workstation: Berry starts `grok` headlessly with the prompt in a file and does not read or store its credential files (`~/.grok/auth.json`). Berry writes its MCP server into a private per-run `GROK_HOME` under the run’s state directory, never into the checkout, and links the user’s own login files in. An `XAI_API_KEY` login is refused, so a connection cannot switch the account onto API billing. Kiro runs on the user workstation, as a process Berry starts beside the server. v3 rejects `--agent`. It does not run inside the runtime container, and Kiro does not give Berry a container to start for a model. `kiro-cli chat --cloud` asks Kiro to host that whole session in its own sandbox; Berry does not set that execution target. The process uses the workstation home so the CLI login is the one that runs. Native shell and file tools are denied. Berry tools are exposed as the `berry` MCP server. The workstation process streams text, tool events, execution status, and cancellation into Berry’s existing run ledger. Model discovery for Kiro runs in that workstation process. The product server still does not call a model. GitHub sign-in and the GitHub App stay for identity and repository access. GitHub Copilot is not a Berry runtime. Qoder uses the Qoder CLI already signed in on this workstation: Berry starts `qoder --acp`, drives it over the Agent Client Protocol, and does not read its credential store or pass a Qoder PAT or API key. The first-run browser sign-in keeps the account token in the CLI's own store, so the login never enters Berry.

When Kiro is connected, Settings → Model tiers places Kiro's models on BerryMax, BerryXHigh, BerryHigh, BerryMid and BerryLow. The same model may be on more than one tier, and only once inside a tier. A task or project can pin a model. Otherwise the run uses the first model on the Berry agent's tier that Kiro offers. Token counts come from Kiro's context breakdown and are stored unpriced; a credit total is not a dollar cost.

Settings → AI Runtimes lists these runtimes, plus OpenAI, Grok, Claude, and Gemini API-token connections, and LM Studio. A pasted token is sealed, used to list models, and used for agent runs and completions on the AgentCore or HTTP compute host. The product server still does not call a model provider.

**LM Studio** connects by server address, not by account. Berry lists models from LM Studio's native `/api/v1/models` (context length, vision, tool use, and reasoning) and runs them through the OpenAI-compatible `/v1/chat/completions` with `tools`. An older server that has no native list falls back to `/v1/models`. The product server fetches the list; the runtime image calls the chat endpoint. Context length is a load-time setting on LM Studio (chat cannot raise it), so before a turn the runtime loads the model via `POST /api/v1/models/load` with Berry's agent context (16 384 tokens, capped by the model's maximum) when no instance already has that much. The default address is `http://localhost:1234/v1`. Authentication is off in LM Studio by default; when it is on (LM Studio 0.4.0 or later, Developer → Server Settings → Manage Tokens), paste a token and Berry seals it and sends it as `Authorization: Bearer`. Local models are not billed, so the run records token counts with no price. This covers the open models LM Studio Bionic uses, since Bionic runs local models on the LM Studio runtime. Bionic itself, the agent app, has no CLI, headless mode, or API Berry could drive, so it is not a runtime.

The address must be reachable from the compute host, not only from the person's browser. With `BERRY_AGENT_RUNTIME_URL` on the same machine as LM Studio, `localhost` works when the runtime is not inside a container. A runtime in a container or on AgentCore needs LM Studio served on the network (Serve on Local Network, or `lms server start --bind 0.0.0.0`) at an address that host can reach, with authentication on. Berry refuses link-local and cloud-metadata addresses such as `169.254.169.254`, because the product server fetches the address to list models. Loopback and private LAN addresses stay allowed. Settings → AI runtimes re-lists models from the server each time, so a newly downloaded model appears without reconnecting. Tool calling works best on models LM Studio marks for native tool use (Qwen, Llama 3.1/3.2, Ministral); other models use LM Studio's default tool format and may answer in text instead of calling a tool. A local model gets ten minutes per turn instead of two. A product without a shippable workstation login and child contract (OpenCode, OpenClaw, Hermes, Pi, Antigravity, Trae, Qwen) is omitted until its adapter is live. A documented local CLI is not listed when Berry cannot start it on a CLI-owned login.

## Provider matrix

Evidence was reviewed on 2026-10-08, with Qoder re-reviewed on 2026-10-10. “Subscription” means an officially documented account or plan path, not an assumption that a web subscription includes API access. The matrix covers connectable runtimes only.

| Runtime | Identity and platforms | Subscription support and auth | Machine interface and capabilities | Execution boundary | Berry status and limitation | Official evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Claude | Anthropic Claude Code CLI; macOS, Linux, Windows | Yes: `claude auth login` for an eligible Pro, Max, Team, or Enterprise plan. Console/API billing is a separate login and is refused. | Headless CLI stream; model aliases, streamed output, Berry tools over MCP, resumable sessions, cancellation, and usage. Built-in shell and file tools stay off. | `claude` on the user workstation. The CLI keeps its own login. | **Available.** Requires `claude` on the workstation PATH and a Claude subscription login. Berry does not read the credential store and does not start the CLI inside the runtime container. | [Authentication](https://docs.anthropic.com/en/docs/claude-code/team), [Headless](https://docs.anthropic.com/en/docs/claude-code/sdk/sdk-headless) |
| Codex | OpenAI Codex CLI; macOS, Linux, Windows | Yes: ChatGPT login already on the workstation. API-key login is separate and is refused. | Headless `codex exec` JSONL stream; model catalog, threads, tools over MCP, resume, cancellation, and usage. Its own shell and apply_patch are off (`--disable shell_tool`, and a `model_catalog_json` in which no model has an apply_patch tool); Berry serves both names over MCP, and a patch is checked whole, then applied through Berry's file tools. | `codex` on the user workstation. The CLI keeps its own login. | **Available.** Requires `codex` on the workstation PATH and a ChatGPT login. Berry does not read the credential store and does not start the CLI inside the runtime container. | [CLI](https://developers.openai.com/codex/cli), [App-server](https://developers.openai.com/codex/app-server) |
| Cursor | Cursor Agent CLI; macOS, Linux, Windows | Yes: `cursor-agent login` with a Cursor account already on the workstation. API-key automation (`CURSOR_API_KEY`) is a separate billing path and is not forwarded. | Headless `cursor-agent --print --output-format stream-json`; model listing, Berry tools over MCP, resumable sessions, streaming and cancellation. Built-in shell, write and delete tools stay off; its own reads stay allowed. | `cursor-agent` on the user workstation. The CLI keeps its own login. | **Available.** Requires `cursor-agent` on the workstation PATH and a Cursor account login. Berry does not read the credential store and does not start the CLI inside the runtime container. | [Overview](https://cursor.com/docs/cli/overview), [Authentication](https://cursor.com/docs/cli/reference/authentication), [CLI parameters](https://cursor.com/docs/cli/reference/parameters) |
| Kimi | Moonshot Kimi Code CLI (binary `kimi`), successor to the archived Kimi CLI; macOS, Linux, Windows | Yes: `kimi` then `/login` with a Kimi Code account. The login stays in the CLI; a Moonshot platform API key is a separate path and is not forwarded. | ACP stdio server (`kimi acp`); model listing, streamed output, Berry tools over MCP, sessions/resume, cancellation, and usage. Built-in shell and file tools stay off. | `kimi` on the user workstation. The CLI keeps its own login. | **Available.** Requires `kimi` on the workstation PATH and a Kimi Code login. Berry does not read the credential store, forwards no API key, and does not start the CLI inside the runtime container. | [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code), [Getting started](https://www.kimi.com/code/docs/en/kimi-cli/guides/getting-started.html) |
| Kiro | AWS Kiro CLI V3 ACP server; macOS, Linux, Windows 11 | Yes: `kiro login` already on the workstation. The CLI credential store stays in the CLI. | ACP JSON-RPC: negotiated models, streamed text/thought/tool events, permissions, sessions, and cancellation. Models are ids, not containers. | `kiro-cli` on the user workstation. `--auth-method cli` uses that login. `--cloud` is a Kiro-hosted session sandbox Berry does not use. | **Available and implemented.** Requires `kiro-cli` on the workstation PATH and `kiro login`. Berry starts `acp --agent-engine=v3 --auth-method cli` and does not start it inside the runtime container. | [V3 ACP migration](https://kiro.dev/docs/cli/v3/acp-migration/), [Authentication](https://kiro.dev/docs/getting-started/authentication/), [ACP](https://kiro.dev/docs/cli/acp/) |
| Qoder | Qoder CLI; macOS, Linux, Windows | Yes: first-run browser sign-in keeps the account token in the CLI's own store. A Qoder PAT is a separate CI path and is not used. | `qoder --acp` is a stdio ACP child; `qoder --list-models` lists models; streamed tools/output, sessions, permissions, cancellation, and quota status. | Local child process. | **Available.** Requires `qoder` on the workstation PATH and a signed-in account. Berry starts `qoder --acp`, does not read the credential store, and forwards no PAT or API key. | [ACP](https://docs.qoder.com/cli/acp), [Authentication](https://docs.qoder.com/cli/authentication), [CLI reference](https://docs.qoder.com/cli/cli-reference) |
| Grok | xAI Grok Build CLI; macOS, Linux, Windows | Yes: `grok login` for an eligible SuperGrok or X Premium Plus account. `XAI_API_KEY` is a separate API path and is refused. | Headless `grok --prompt-file` with `--output-format streaming-json`; model list, streamed text/tool events, Berry tools over MCP (standard newline-delimited stdio, same bridge as Kiro/Kimi), resumable sessions, cancellation, and usage. Runs under the `workspace` sandbox so the checkout is writable, but every built-in tool that writes a file, runs a command, or reaches the network is removed and `--permission-mode dontAsk` denies anything unapproved — so repository changes go only through Berry's MCP tools, the one thing allowed. | `grok` on the user workstation. The CLI keeps its own login (`~/.grok/auth.json`). | **Available.** Requires `grok` on the workstation PATH and a Grok subscription login. Berry does not read the credential store and does not start the CLI inside the runtime container. | [Overview](https://docs.x.ai/build/overview), [CLI reference](https://docs.x.ai/build/cli/reference), [Authentication](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/02-authentication.md), [Headless](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/14-headless-mode.md), [MCP servers](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/07-mcp-servers.md) |

Content was rephrased for compliance with licensing restrictions.

## User setup: Kiro

Prerequisites:

- The workstation that runs Berry has the official `kiro-cli` binary on `PATH`. Berry does not ship that binary and does not start it inside the runtime container.
- The person has signed in with `kiro login` on that workstation.

Steps:

1. Open **Settings → AI runtimes**.
2. On **Kiro**, **Claude**, **Codex**, **Cursor**, or **Kimi**, select **Connect**. Berry wires that CLI on this computer (`localhost`), verifies the login, and lists models. Connect does not collect a key.
3. Connecting is enough. Agent runs and completions in this workspace use the subscription. Place models on the tiers under Settings → Model tiers, or pin one on the task or project. When nothing is placed and the task names no model, the run keeps the CLI's own default. Without a connected runtime, the run is refused.
4. Start work. The run record stores `aiRuntimeId` and `aiModelId`. Usage stays on that Kiro subscription.
5. Disconnecting clears the connection and cancels active runs that used it. The CLI login stays on the workstation.

## User setup: Gemini CLI and Gemini API

These are separate runtime IDs and billing paths: `gemini-cli` uses the official
workstation CLI over ACP; `gemini` uses the Google AI Studio API key on the compute
host. Neither path switches to the other automatically.

Google is replacing Gemini CLI with Antigravity. The legacy CLI integration
requires an eligible Enterprise Code Assist account that retains access during
the transition; a personal Google AI subscription is not a guarantee of CLI
access. See [Google's transition notice](https://geminicli.com/) and its
[ACP integration documentation](https://geminicli.com/docs/cli/acp-mode/).

On macOS or Linux, Berry automatically discovers an installed Gemini CLI when
the runtime catalog is opened. It checks the workstation PATH first, then
common Homebrew, npm, pnpm, NVM, fnm, Volta, asdf, mise, and user-bin
locations; broken candidates are skipped. The detected binary and its Node
environment are used for availability, model discovery, and task execution.
For an unusual installation, set the absolute `BERRY_GEMINI_CLI_PATH` on the
Berry workstation process. Discovery never installs or downloads the CLI.

If Gemini CLI is not installed, install it. Sign in using the dedicated home:

```sh
npm install -g @google/gemini-cli
GEMINI_CLI_HOME="$HOME/.berry/gemini-cli" gemini
```

Choose Google account authentication and, if your organization requires it,
configure `GOOGLE_CLOUD_PROJECT` for the Berry server's workstation process.
Select **Gemini CLI** in **Settings → AI Runtimes**, then **Connect**. Berry
does not read or store the Google credential. It queries the CLI's ACP session
for models and uses the existing Berry MCP bridge, role permissions, ledger,
cancellation, and transcript restoration. Native tool access, hooks, skills
and extensions are disabled; the CLI starts in a private empty directory,
not the repository. Berry refuses to replace administrator-managed CLI
settings. Token usage is not reported by this adapter.

For API access instead, create an API key in Google AI Studio and select
**Gemini API**. The key is sealed and model discovery uses the Gemini Models
endpoint; work is executed on the configured compute host. API calls use
separate Google billing and quotas. The API adapter preserves Gemini tool-call
thought signatures when continuing a tool conversation.

## Failure behavior

| Condition | Berry behavior | Action |
| --- | --- | --- |
| `kiro-cli` missing | `RUNTIME_NOT_INSTALLED`; no fallback | Install `kiro-cli` on the workstation PATH. |
| Kiro CLI is not signed in | `AI_RUNTIME_AUTH_REQUIRED`; no fallback | Run `kiro login` on the workstation, then connect again. |
| Model not entitled or removed | `MODEL_UNAVAILABLE`; no replacement model | Select another model returned by live discovery. |
| Subscription quota exhausted | `QUOTA_EXHAUSTED`; no API-key switch | Wait for the Kiro quota to reset, then retry. |
| Runtime network failure | `NETWORK_ERROR`, retryable | Restore egress from the runtime host and retry. |
| Person cancels login/run | No connection is recorded, or the run becomes cancelled | Start the flow again only when wanted. |
| Connection is removed mid-run | Berry cancels every active run carrying that connection id | Reconnect and explicitly restart if the work should continue. |

## Manual validation with a real account

Automated tests never call Kiro or a model. For a release candidate, use a non-production workspace and account:

1. Install `kiro-cli` on the workstation and migrate a disposable Berry database through migration 227.
2. Connect Kiro after `kiro login`. Verify Settings shows the account and a live model list.
3. Place models into BerryMax, BerryXHigh, BerryHigh, BerryMid, and BerryLow. Start a repository task and verify text, tool events, usage, and the final result appear in order.
4. Cancel while a command is running. Verify the run becomes cancelled and the `kiro-cli` child exits.
5. Start the same task as another member and verify Berry uses that member's own connection, or the workspace connection when the product allows it.
6. Select a model the account cannot use and verify Berry reports `MODEL_UNAVAILABLE` without inventing a native fallback.
7. Disconnect during a run. Verify cancellation and that the sealed key is gone.
8. Inspect product-server logs. Verify no API key, task token, repository credential, or provider body appears.

## Adding a future adapter

1. **Verify the product first.** Keep it out of `server-ts/src/runtime/ai-runtime-catalog.ts` until Berry can start its official child on a CLI-owned login. When it ships, add official links and evidence: product identity, platforms, subscription eligibility, billing owner, auth method, machine interface, local/remote boundary, models, streaming, tools, sessions, cancellation, usage, and restrictions. Set `availability: "available"` only when the full path works.
2. **Choose the correct interface.** Implement `DirectInferenceAdapter` only for a model interface driven by Berry's loop. Implement `AgentProcessAdapter` when the provider owns planning, tools, permissions, sessions, or execution semantics.
3. **Keep SDK imports in the runtime image.** Provider/agent SDK imports belong under `server-ts/src/agents/runtime/` and must pass `bun run check:models`. Pin the dependency exactly and confirm an MIT, Apache-2.0, or Elastic License 2.0 license and runtime artifact license. Elastic License 2.0 code may not be offered as a managed service, may not have its notices or license-key checks stripped, and is not relicensed to AGPL.
4. **Define credential ownership.** Prefer the runtime's official login when one persistent principal owns that host. Berry may seal a token only when the provider explicitly supports third-party/server delegation. Never read another CLI's files, browser cookies, keychain, or undocumented endpoint.
5. **Enforce the user boundary.** Resolve the connection by `(workspace_id, user_id, runtime_key)`, snapshot its id onto the run, include the connection in the runtime session key, and refuse unattended work unless the provider documents a suitable service entitlement.
6. **Normalize, do not flatten.** Map text, thought summaries, tool start/output/completion, status, usage, cancellation, and provider errors into Berry lifecycle events. Preserve the provider session id for resume. Do not represent an agent process as a text completion.
7. **Fail closed on tools.** For a shared process use the provider's empty/safe mode, remove ambient tools and credentials, register only the intersection of the role contract and Berry permissions, and keep the human release gate unchanged. Point the runtime at the berry MCP server. The task prompt names the sandbox commands, the same set on every runtime. On every subscription runtime, the berry MCP server also serves that runtime's native shell and file tool names (Kiro `execute_bash` and `fs_write`, Claude `Bash` and `Edit`, Codex `exec_command` and `apply_patch`, and the rest of each runtime's alias dictionary under `server-ts/src/agents/runtime/alias-dictionaries/`). Each one is an alias that runs the Berry tool its route names (`run_command`, `read_repository_file`, `write_file`, `edit_file`, `delete_file`, `move_file`, `browse_repository` or `fetch_url`), only when the role already has that tool, and the ledger records the Berry tool. The runtime's own tool of that name stays off or refused, and a permission prompt for a bare native name is refused. `list_run_tools` lists the aliases the session can call.
8. **Add control operations.** Implement availability, auth status, disconnect, and live model discovery through the authenticated runtime-control seam. Return only account labels and model metadata; credentials never come back.
9. **Cover transitions.** Test missing/connected/expired auth, model discovery, event ordering, cancellation/process cleanup, timeout, normalized quota/network/model errors, user isolation, and absence of fallback.
10. **Document live validation.** Automated tests mock the provider. Add real-account steps and any preview, organization-policy, geography, or plan restrictions before changing the catalog to available.
