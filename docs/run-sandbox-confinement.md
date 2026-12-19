# Containing workstation run commands in a sandbox

Design proposal only — not implemented. Written before any implementation, per
the plan for making agent runs safer on any repository.

## Problem

A run on a connected workstation executes `run_command` as the workstation's
own user in a checkout under the runtime's workspace root. Today the only
confinement is that the checkout is a fresh copy (the user's real checkout is
never touched) and process groups are killed at run end. The command itself
can still read the user's SSH keys, `~/.aws`, browser profiles, the Docker
socket, and the local network — and write anywhere the user can write. The
checkout-is-a-copy mitigation does not cover the rest of the machine.

The same commands run unconfined-but-isolated on the cloud runtime
(AgentCore microVM), where the VM is the boundary. This proposal is only about
the workstation path; the container path already has a VM boundary.

## Proposal

Wrap every `run_command` execution in an OS sandbox, chosen per platform:

- **Linux:** `bubblewrap` (`bwrap`) when present, else user+mount namespaces via
  `unshare -rm` as a fallback. Confine to the run's workspace: bind the
  workspace read-write at the same path, `/tmp` private, read-only `/usr`,
  `/bin`, `/lib*`, no network namespace change by default (tests may need
  loopback services, which are per-run anyway), and drop to the session's
  unprivileged uid (the existing session identity) so root-owned files are
  out of reach even if a namespace escape were possible.
- **macOS:** `sandbox-exec` with a generated profile: deny file-write outside
  the workspace and `/tmp`, deny network except loopback, deny process
  execution outside system paths.
- **No sandbox available:** run unconfined but log a run event
  (`setup` channel) saying so, and keep the current guarantees (fresh
  checkout, process-group kill). Never claim confinement that is not there —
  a capability reported true that the host cannot deliver is worse than one
  reported false.

## What the sandbox must still allow

- The dependency install and test services from the run plan (loopback
  ports on 127.0.0.1, docker only if the operator opted in — by default
  services run as containers started by the host, not inside the sandbox).
- Toolchains the runtime installs for the session (nvm under the workspace
  root), `git`, and the sandbox command allowlist from the task prompt.
- Concurrent connections to the run's test services (test runners open
  files and sockets in parallel).

## Where it hooks in

`runInWorkspace` in `server-ts/src/agents/runtime/command-tool.ts` is the
single place every agent command goes through (shared by `run_command`,
`wait_for_command`, the page checks, the container runtime and the
workstation host). The sandbox wrap happens there — the executed command
already carries the `set -o pipefail` prefix from that same function — so
the ledger keeps the command as the agent wrote it. `bwrap`/`sandbox-exec` availability is probed once per
session and cached; the probe result is reported in the run's `setup` output.

## Rollout

1. Probe + log only (report which sandbox would apply, run unconfined).
2. Enforce when the probe found a sandbox; refuse the run with a clear fault
   when the operator requires confinement (`BERRY_REQUIRE_SANDBOX=true`) and
   none is available.
3. Desktop companion: same, since it shares `LocalSession`.

## Open questions

- Docker socket access for test services: default deny; an explicit project
  setting may allow it, because a sandboxed agent that can talk to the Docker
  socket can escape via mounting `/`.
- Performance of `bwrap` with large `node_modules` trees (bind mounts are
  cheap; the cost is namespace setup per command, measured in ms).
- Windows workstations: no equivalent today; proposal is to keep the current
  behavior and report it, not to claim confinement.
