/**
 * How long a runtime lets one Berry tool call run before it cancels it, where
 * that limit is the runtime's own and Berry cannot raise it.
 *
 * Mistral Vibe 3.2 calls Berry's tools from programs it stops after 60
 * seconds (`max_elapsed_ms=60_000`, hard-coded; `tool_timeout_sec` does not
 * reach it). The other CLIs take a per-call timeout Berry sets past its own
 * longest tool (adapters/kiro-mcp.ts, BERRY_TOOL_TIMEOUT_SECONDS), so they
 * are not listed. A runtime listed here gets background commands
 * (command-jobs.ts), answered this long before its cap.
 */
const BUDGETS: Readonly<Record<string, number>> = {
   mistral: 60_000,
};

/** Room left for the answer to reach the runtime and the program to read it. */
const MARGIN_MS = 15_000;

/** When run_command should answer on this runtime, or null to wait for the command. */
export function commandReplyWindowMs(runtimeId: string | null | undefined): number | null {
   const budget = runtimeId ? BUDGETS[runtimeId] : undefined;
   return budget === undefined ? null : budget - MARGIN_MS;
}
