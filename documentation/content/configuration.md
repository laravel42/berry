## Configuration sources
The parser in `server-ts/src/config/config.ts` and the composition in `server-ts/src/index.ts` determine runtime behavior. `.env.example` is a starting template. Configure only the services you need and preserve existing installation values.

## Product server
| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Product state: `pglite:<directory>` locally, or a `postgres://` URL for host/Aurora Postgres. |
| `API_ADDR` | API listening address. |
| `APP_ENV` | Deployment environment. |
| `BERRY_AUTH_SECRET` | Authentication secret. |
| `BERRY_AUTH_GITHUB_CLIENT_ID` / `BERRY_AUTH_GITHUB_CLIENT_SECRET` | GitHub OAuth for sign-in. |
| `BERRY_APP_URL` | Browser-facing app address. |
| `BERRY_PUBLIC_URL` | Public server address used by integrations and runtime fallback. |
| `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` | Google Cloud OAuth client for MCP servers that use Google's authorization server and do not advertise dynamic client registration. One per deployment. |
| `LIVEKIT_URL` / `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | LiveKit Cloud or a self-hosted LiveKit server. All three or none. `POST /api/v1/voice/token` mints a room token; the browser never sees the secret. |
| `LIVEKIT_AGENT_NAME` | LiveKit worker to dispatch (default `berry-voice`). Run `bun run dev:voice` so it is registered. |
| `INTEGRATION_ENCRYPTION_KEY` | Sealing key for stored provider and integration secrets. |
| `S3_BUCKET` / `S3_REGION` | Artifact and attachment storage. |
| `S3_ENDPOINT` / `S3_USE_PATH_STYLE` | S3-compatible storage configuration. |

## Agent execution
| Variable | Purpose |
| --- | --- |
| `BERRY_AGENTCORE_RUNTIME_ARN` | Managed execution target; takes precedence over HTTP. |
| `BERRY_AGENTCORE_REGION` | Region for AgentCore. |
| `BERRY_AGENT_RUNTIME_URL` | HTTP endpoint for the current agent image. |
| `BERRY_RUNTIME_AUTH_TOKEN` | Shared HTTP runtime authentication token, at least 32 characters. |
| `BERRY_RUNTIME_CALLBACK_URL` | Address the runtime uses to call Berry. |
| `BERRY_MAX_CONCURRENCY` | How many task runs the dispatcher executes at once; default 4. |
| `BERRY_INTERACTIVE_CONCURRENCY` | Slots for chat replies and single model calls, on top of the task runs; default 4. |
| `BERRY_REPOSITORY_SNAPSHOT_CACHE_DIR` | Where repository archives are kept by repository and commit; default the system temporary directory, `off` turns the cache off. |
| `BERRY_REPOSITORY_SNAPSHOT_CACHE_MAX_MB` | The most that cache may use, in MiB; default 1024. Least recently used archives are dropped first. |
| `BERRY_DEPENDENCY_CACHE_DIR` | Runtime image only. A directory that outlives sessions, where installed `node_modules` are kept by repository and lockfile so the next session of that repository starts with them. Unset turns it off; set it only where the agents sharing that runtime may share installs. |
| `BERRY_AGENT_DEFAULT_MODEL` | Last-resort label on a native envelope. Leave empty; runs use subscription models. |
| `BERRY_AGENT_MAX_TOKENS` | Optional per-reply output ceiling. |
| `BERRY_TASK_TOKEN_TTL_SECONDS` | Task token lifetime, capped at 28,800 seconds. |

Existing role and agent limits can further restrict execution. Output limits are not a guaranteed dollar budget.

## Models
Agent runs and completions use a connected subscription AI runtime. Place its models on BerryMax, BerryXHigh, BerryHigh, BerryMid and BerryLow in Settings → Model tiers. There is no native Bedrock or Kilo path. `/api/v1/config` reports `modelGateway: false`.

## Frontend
`NEXT_PUBLIC_BERRY_API_URL` can be empty for same-origin API rewrites. Never place a secret in a `NEXT_PUBLIC_*` setting: those values can reach the browser bundle.

## Runtime container
`BERRY_RUNTIME_AUTH_TOKEN` must match the product server for standalone HTTP execution. `BERRY_RUNTIME_AUTH_MODE=agentcore` is for the managed SigV4 boundary. The image has no native model factory.

## Changes and restarts
Environment variables are read by the running process. Restart the affected service after changing its configuration, then verify `/api/v1/config`. Do not infer success from the presence of an environment key alone.
