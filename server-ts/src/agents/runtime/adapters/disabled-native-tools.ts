import type { DisabledNativeTool } from './types.ts';

/**
 * Every agent-process runtime's native built-in tools that Berry switches off,
 * declared once per runtime id. Each entry names the Berry tool that replaces
 * the built-in and whether the CLI can remove the tool (a flag or config) or
 * only refuse the call. The agent-facing tool note, the refusal messages and the
 * learning loop are all generated from these declarations, so a runtime added
 * later only has to add its entry here and to its adapter.
 */

export const CLAUDE_DISABLED_NATIVE_TOOLS: readonly DisabledNativeTool[] = [
   { native: 'Bash', replaces: 'run_command', removal: 'removed', mechanism: "--tools '' removes every built-in tool" },
   { native: 'Edit', replaces: 'edit_file', removal: 'removed', mechanism: "--tools '' removes every built-in tool" },
   { native: 'Write', replaces: 'write_file', removal: 'removed', mechanism: "--tools '' removes every built-in tool" },
   { native: 'Read', replaces: 'read_repository_file', removal: 'removed', mechanism: "--tools '' removes every built-in tool" },
];

export const CODEX_DISABLED_NATIVE_TOOLS: readonly DisabledNativeTool[] = [
   { native: 'shell', replaces: 'run_command', removal: 'removed', mechanism: '--disable shell_tool' },
   { native: 'apply_patch', replaces: 'write_file', removal: 'removed', mechanism: 'bundled model catalog has no apply_patch tool' },
];

export const CURSOR_DISABLED_NATIVE_TOOLS: readonly DisabledNativeTool[] = [
   { native: 'Shell(*)', replaces: 'run_command', removal: 'refused', mechanism: "deny rule 'Shell(*)'" },
   { native: 'Write(**)', replaces: 'write_file', removal: 'refused', mechanism: "deny rule 'Write(**)'" },
   { native: 'Delete(**)', replaces: 'delete_file', removal: 'refused', mechanism: "deny rule 'Delete(**)'" },
];

export const GROK_DISABLED_NATIVE_TOOLS: readonly DisabledNativeTool[] = [
   { native: 'run_terminal_cmd', replaces: 'run_command', removal: 'removed', mechanism: '--disallowed-tools (internal tool id)' },
   { native: 'search_replace', replaces: 'edit_file', removal: 'removed', mechanism: '--disallowed-tools (internal tool id)' },
   { native: 'write_file', replaces: 'write_file', removal: 'removed', mechanism: '--disallowed-tools (internal tool id)' },
   { native: 'apply_patch', replaces: 'edit_file', removal: 'removed', mechanism: '--disallowed-tools (internal tool id)' },
   { native: 'delete_file', replaces: 'delete_file', removal: 'removed', mechanism: '--disallowed-tools (internal tool id)' },
];

export const KIMI_DISABLED_NATIVE_TOOLS: readonly DisabledNativeTool[] = [
   { native: 'shell', replaces: 'run_command', removal: 'refused', mechanism: 'native shell and file tools are denied at the permission layer' },
   { native: 'write_file', replaces: 'write_file', removal: 'refused', mechanism: 'native file tools are denied at the permission layer' },
   { native: 'edit', replaces: 'edit_file', removal: 'refused', mechanism: 'native file tools are denied at the permission layer' },
];

export const KIRO_DISABLED_NATIVE_TOOLS: readonly DisabledNativeTool[] = [
   { native: 'execute_bash', replaces: 'run_command', removal: 'refused', mechanism: 'refused at the permission prompt (selectKiroPermission)' },
   { native: 'write_file', replaces: 'write_file', removal: 'refused', mechanism: 'refused at the permission prompt (selectKiroPermission)' },
   { native: 'edit_file', replaces: 'edit_file', removal: 'refused', mechanism: 'refused at the permission prompt (selectKiroPermission)' },
];

// Vibe reports its grouped built-ins to the ledger without the `tools.` harness
// prefix (`file_system.bash`, `process.start`), so the declaration names them
// as the ledger records them; `process.*` covers the whole namespace.
export const MISTRAL_DISABLED_NATIVE_TOOLS: readonly DisabledNativeTool[] = [
   { native: 'file_system.bash', replaces: 'run_command', removal: 'refused', mechanism: 'no supported option removes the run_typescript harness namespace; calls are refused by approval policy' },
   { native: 'file_system.edit', replaces: 'edit_file', removal: 'refused', mechanism: 'no supported option removes the run_typescript harness namespace; calls are refused by approval policy' },
   { native: 'file_system.write_file', replaces: 'write_file', removal: 'refused', mechanism: 'no supported option removes the run_typescript harness namespace; calls are refused by approval policy' },
   { native: 'file_system.read_file', replaces: 'read_repository_file', removal: 'refused', mechanism: 'no supported option removes the run_typescript harness namespace; calls are refused by approval policy' },
   { native: 'process.*', replaces: 'run_command', removal: 'refused', mechanism: 'no supported option removes the run_typescript harness namespace; calls are refused by approval policy' },
   { native: 'bash', replaces: 'run_command', removal: 'removed', mechanism: '--disabled-tools / disabled_tools' },
   { native: 'edit', replaces: 'edit_file', removal: 'removed', mechanism: '--disabled-tools / disabled_tools' },
   { native: 'write_file', replaces: 'write_file', removal: 'removed', mechanism: '--disabled-tools / disabled_tools' },
   { native: 'read_file', replaces: 'read_repository_file', removal: 'removed', mechanism: '--disabled-tools / disabled_tools' },
   { native: 'web_fetch', replaces: 'fetch_url', removal: 'removed', mechanism: '--disabled-tools / disabled_tools' },
];

export const QODER_DISABLED_NATIVE_TOOLS: readonly DisabledNativeTool[] = [
   { native: 'shell', replaces: 'run_command', removal: 'refused', mechanism: 'native tools are denied at the ACP permission request' },
   { native: 'write', replaces: 'write_file', removal: 'refused', mechanism: 'native tools are denied at the ACP permission request' },
   { native: 'edit', replaces: 'edit_file', removal: 'refused', mechanism: 'native tools are denied at the ACP permission request' },
];

export const GEMINI_DISABLED_NATIVE_TOOLS: readonly DisabledNativeTool[] = [
   { native: 'run_shell_command', replaces: 'run_command', removal: 'removed', mechanism: 'system tools.core allowlist' },
   { native: 'read_file', replaces: 'read_repository_file', removal: 'removed', mechanism: 'system tools.core allowlist' },
   { native: 'write_file', replaces: 'write_file', removal: 'removed', mechanism: 'system tools.core allowlist' },
   { native: 'replace', replaces: 'edit_file', removal: 'removed', mechanism: 'system tools.core allowlist' },
   { native: 'list_directory', replaces: 'browse_repository', removal: 'removed', mechanism: 'system tools.core allowlist' },
];

const DISABLED_NATIVE_TOOLS_BY_RUNTIME: Record<string, readonly DisabledNativeTool[]> = {
   claude: CLAUDE_DISABLED_NATIVE_TOOLS,
   codex: CODEX_DISABLED_NATIVE_TOOLS,
   cursor: CURSOR_DISABLED_NATIVE_TOOLS,
   grok: GROK_DISABLED_NATIVE_TOOLS,
   kimi: KIMI_DISABLED_NATIVE_TOOLS,
   kiro: KIRO_DISABLED_NATIVE_TOOLS,
   mistral: MISTRAL_DISABLED_NATIVE_TOOLS,
   qoder: QODER_DISABLED_NATIVE_TOOLS,
   'gemini-cli': GEMINI_DISABLED_NATIVE_TOOLS,
};

/** The declared disabled built-ins for a runtime id; empty when the runtime is unknown. */
export function disabledNativeToolsFor(runtimeId: string): readonly DisabledNativeTool[] {
   return DISABLED_NATIVE_TOOLS_BY_RUNTIME[runtimeId] ?? [];
}

/**
 * How the running runtime writes a call to a Berry tool: Vibe's harness names
 * them `tools.mcp_berry.<name>` inside run_typescript, the other runtimes take
 * the bare name (Claude and Codex run with every built-in removed, so a bare
 * name is always Berry's).
 */
export function berryToolPath(runtimeId: string, name: string): string {
   return runtimeId === 'mistral' ? `tools.mcp_berry.${name}` : runtimeId === 'gemini-cli' ? `mcp_berry_${name}` : name;
}

/**
 * The refused native names the learning loop may match against ledger tool
 * names. Only `refused` entries (a `removed` tool cannot be called), and only
 * namespaced or wildcarded names: a bare name such as `write_file` is also a
 * Berry tool name, and `stripBerryQualifier` records Berry's own calls by that
 * bare name, so matching it would count real Berry tool failures. In practice
 * this yields the Vibe namespaced names: Cursor's `Shell(*)` entries are deny-rule
 * patterns rather than ledger names, and the bare Kimi/Kiro/Qoder names are left out
 * on purpose for the reason above.
 */
export function refusedNativeLedgerNames(runtimeId: string): readonly string[] {
   return disabledNativeToolsFor(runtimeId)
      .filter((tool) => tool.removal === 'refused' && /[.(*]/.test(tool.native))
      .map((tool) => tool.native);
}
