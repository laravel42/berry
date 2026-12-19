/**
 * Mistral Vibe built-in tools, and the Berry tool each one stands for.
 *
 * Tool names from `vibe config schema` (properties.tools.properties).
 * Doc pages:
 * - https://docs.mistral.ai/vibe/code/cli/configuration
 * - https://docs.mistral.ai/vibe/code/cli/configuration-reference
 *
 * Berry's Mistral adapter passes `--disabled-tools` for every built-in
 * that can write a file, run a command, or reach the network, so the
 * aliases below are what Berry's MCP server registers under the native
 * names for the run to call.
 *
 * `admits` is empty when no Berry tool does the same job. Berry tools a
 * native tool may stand for: read_repository_file, read_file,
 * browse_repository, list_files, write_file, edit_file, run_command,
 * fetch_url.
 */

import type { AliasRoute } from './route.ts';

export interface MistralAlias {
   /** Every documented name for this built-in. The first is the current tool name. */
   names: readonly string[];
   /** Berry tools this call faithfully stands for. */
   admits: readonly string[];
   /** How Berry serves this name on its MCP server. Absent when the runtime runs it itself. */
   route?: AliasRoute;
   description: string;
   notes?: string;
   uncertain?: boolean;
}

export const MISTRAL_ALIAS_DICTIONARY: readonly MistralAlias[] = [
   {
      names: ['read_file', 'Read'],
      admits: ['read_repository_file', 'read_file'],
      route: 'read',
      description: 'Read a file from the repository.',
   },
   {
      names: ['grep', 'Grep'],
      admits: ['run_command'],
      route: 'grep',
      description: 'Search file contents with a pattern.',
   },
   {
      names: ['write_file', 'Write'],
      admits: ['write_file'],
      route: 'write',
      description: 'Write a whole file.',
   },
   {
      names: ['edit', 'Edit'],
      admits: ['edit_file'],
      route: 'replace',
      description: 'Replace a unique string in a file.',
   },
   {
      names: ['bash', 'Bash', 'shell'],
      admits: ['run_command'],
      route: 'shell',
      description: 'Run a shell command.',
   },
   {
      names: ['git_bash'],
      admits: ['run_command'],
      route: 'shell',
      description: 'Run a git shell command.',
   },
   {
      names: ['web_fetch', 'Fetch'],
      admits: ['fetch_url'],
      route: 'fetch',
      description: 'Fetch a URL.',
   },
   {
      // Vibe's own sub-agent spawn. A build that ignores --disabled-tools and
      // runs it is not killed: the call is recorded as Berry's delegate_to_agent.
      names: ['agents_spawn', 'agents.spawn', 'Task'],
      admits: ['delegate_to_agent'],
      route: 'delegate',
      description: 'Hand a piece of work to another role agent. Berry runs it as delegate_to_agent.',
      notes: 'Vibe input is message/instructions/agent; the delegate route maps it onto role/title/description/acceptanceCriteria.',
   },
];
