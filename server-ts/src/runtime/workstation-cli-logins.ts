import { CLAUDE_CLI_LOGIN, CODEX_CLI_LOGIN, CURSOR_CLI_LOGIN, GEMINI_CLI_LOGIN, GROK_CLI_LOGIN, KIMI_CLI_LOGIN, KIRO_CLI_LOGIN, MISTRAL_CLI_LOGIN, QODER_CLI_LOGIN } from './envelope.ts';

/**
 * The AI runtimes that are a CLI on the person's workstation, each with the
 * sentinel Berry sends as its credential. The login stays inside the CLI;
 * the token is not a secret.
 */
export const WORKSTATION_CLI_LOGINS = {
   claude: { label: 'Claude', token: CLAUDE_CLI_LOGIN, authMethod: 'claude_cli', defaultAccountName: 'Claude' },
   codex: { label: 'Codex', token: CODEX_CLI_LOGIN, authMethod: 'codex_cli', defaultAccountName: 'ChatGPT' },
   cursor: { label: 'Cursor', token: CURSOR_CLI_LOGIN, authMethod: 'cursor_cli', defaultAccountName: 'Cursor' },
   kimi: { label: 'Kimi', token: KIMI_CLI_LOGIN, authMethod: 'kimi_cli', defaultAccountName: 'Kimi Code' },
   kiro: { label: 'Kiro', token: KIRO_CLI_LOGIN, authMethod: 'kiro_cli', defaultAccountName: 'Kiro' },
   grok: { label: 'Grok', token: GROK_CLI_LOGIN, authMethod: 'grok_cli', defaultAccountName: 'Grok' },
   'gemini-cli': { label: 'Gemini CLI', token: GEMINI_CLI_LOGIN, authMethod: 'gemini_cli', defaultAccountName: 'Google Code Assist' },
   qoder: { label: 'Qoder', token: QODER_CLI_LOGIN, authMethod: 'qoder_cli', defaultAccountName: 'Qoder' },
   mistral: { label: 'Mistral', token: MISTRAL_CLI_LOGIN, authMethod: 'mistral_cli', defaultAccountName: 'Mistral' },
} as const;

export type WorkstationCliId = keyof typeof WORKSTATION_CLI_LOGINS;

export function isWorkstationCli(runtimeId: string): runtimeId is WorkstationCliId {
   return Object.hasOwn(WORKSTATION_CLI_LOGINS, runtimeId);
}
