import type { RuntimeModel } from './types.ts';

export function record(value: unknown): Record<string, unknown> {
   return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
}

/** Use the ACP server's machine-readable MCP identity, never its display title. */
export function geminiBerryTool(call: unknown): string | null {
   const meta = record(record(record(call)._meta)['gemini-cli']);
   const mcp = record(meta.mcp);
   return mcp.server_name === 'berry' && typeof mcp.tool_name === 'string' ? mcp.tool_name : null;
}

export function geminiPermission(params: unknown, admitted: ReadonlySet<string>): unknown {
   const request = record(params);
   const name = geminiBerryTool(request.toolCall);
   const choices = Array.isArray(request.options) ? request.options.map(record) : [];
   const allow = name !== null && admitted.has(name);
   const option = choices.find((choice) => choice.kind === (allow ? 'allow_once' : 'reject_once') && typeof choice.optionId === 'string');
   return option
      ? { outcome: { outcome: 'selected', optionId: option.optionId } }
      : { outcome: { outcome: 'cancelled' } };
}

/** ACP exposes the account's available models on session/new. Never invent model IDs. */
export function geminiModels(session: unknown): RuntimeModel[] {
   const models = record(record(session).models);
   const entries = Array.isArray(models.availableModels) ? models.availableModels.map(record) : [];
   const result: RuntimeModel[] = [];
   for (const entry of entries) {
      if (typeof entry.modelId !== 'string' || !entry.modelId.trim() || result.some((model) => model.id === entry.modelId)) continue;
      result.push({
         id: entry.modelId,
         name: typeof entry.name === 'string' ? entry.name : entry.modelId,
         reasoning: null, tools: true, policy: null,
      });
   }
   // No fixed model list: older ACP releases only support their current selection.
   return result.length ? result : [{ id: 'default', name: 'Gemini CLI (account default)', reasoning: null, tools: true, policy: null }];
}

/** System settings are deliberately more restrictive than the ordinary interactive CLI. */
export function geminiSettings(): Record<string, unknown> {
   return {
      general: { plan: { enabled: false }, defaultApprovalMode: 'default', enableAutoUpdate: false, enableAutoUpdateNotification: false },
      advanced: { ignoreLocalEnv: true },
      security: { auth: { enforcedType: 'oauth-personal' }, disableYoloMode: true, disableAlwaysAllow: true },
      tools: { core: ['__berry_no_native_tools__'] },
      mcp: { allowed: ['berry'] },
      admin: { extensions: { enabled: false }, skills: { enabled: false } },
      skills: { enabled: false },
      hooksConfig: { enabled: false },
   };
}
