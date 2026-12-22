import type { Permission } from '../agents/permissions.ts';
import type { AutonomyLevel, RoleContract } from './contract.ts';

/**
 * Autonomy levels are ceilings. An agent reaches `allowed_tools ∩ ceiling`,
 * and its permissions follow the tools it reaches — so a Level 5 role with no
 * `run_command` never gets code permissions. No ceiling contains a merge.
 */

const LEVEL_1 = [
   'read_task',
   'list_dependencies',
   'read_file',
   'list_files',
   'read_project_resources',
   'post_comment',
   'escalate',
   // Read-only: who is in the workspace, and what a public page says.
   'list_agents',
   'list_tasks',
   'list_milestones',
   'list_projects',
   'fetch_url',
   // The project's repository, read in place. A checkout is unpacked for any
   // agent that may read the repository; these are how a role without a shell
   // (a designer reviewing an implementation) reads it. Neither writes.
   'browse_repository',
   'read_repository_file',
   'repository_context',
   // The skills a person chose for this agent, read on demand.
   'read_skill',
   // The workspace knowledge base, read-only (migration 264).
   'search_knowledge',
   'read_knowledge_page',
] as const;

const LEVEL_2 = [
   ...LEVEL_1,
   'write_file',
   'attach_file',
   'create_task',
   'create_project',
   'set_status',
   'propose_work',
   'delegate_to_agent',
   'mention_agent',
   // Hands an existing task along the delegation graph; the graph still decides who.
   'assign_task',
   // Prerequisites between tasks; the database refuses loops.
   'link_tasks',
   // Only a repository Berry's GitHub access can already see, as a person's picker.
   'link_project_repository',
   // Filed for the person who asked, and only if they could have.
   'create_milestone',
] as const;

const LEVEL_3 = [...LEVEL_2, 'run_command', 'collect_file'] as const;

/**
 * What a shell already implies, granted with it rather than named separately.
 *
 * `check_page` and `check_performance` are a command in the same workspace —
 * the image's own page helpers — so a role that may run commands can already
 * reach them by typing their names. Deriving them means no stored contract
 * has to be rewritten (and no `contract_hash` drifts) to hand an agent a tool
 * it always had, and a contract can never hold one without the shell it needs.
 */
// `wait_for_command` waits for a command run_command started (command-jobs.ts).
const WITH_SHELL = ['check_page', 'check_performance', 'wait_for_command'] as const;

/** The knowledge base, read-only: what every valid role reaches. */
export const KNOWLEDGE_TOOLS = ['search_knowledge', 'read_knowledge_page'] as const;

/** What write_file implies, granted with it the same way. */
export const WITH_WRITE = ['edit_file', 'delete_file', 'move_file'] as const;

const LEVEL_5 = [...LEVEL_3, 'submit_review'] as const;

const CEILINGS: Record<AutonomyLevel, readonly string[]> = {
   1: LEVEL_1,
   2: LEVEL_2,
   3: LEVEL_3,
   4: LEVEL_3,
   5: LEVEL_5,
};

/** Every tool a contract may name. Media tools stay outside the org. */
export const KNOWN_TOOLS: readonly string[] = [...LEVEL_5];

/**
 * What a row whose contract failed validation may still do: read the task and
 * its files, comment, escalate. Not `fetch_url`, `list_agents`, the workspace
 * lists, the repository or its skills: an agent nobody can vouch for gets no
 * new reach, outbound, across the workspace, into the code or into
 * instructions a contract was meant to govern.
 */
const UNVOUCHED_REACH = [
   'search_knowledge',
   'read_knowledge_page',
   'fetch_url',
   'list_agents',
   'list_tasks',
   'list_milestones',
   'list_projects',
   'browse_repository',
   'read_repository_file',
   'repository_context',
   'read_skill',
];
export const INVALID_CONTRACT_TOOLS: readonly string[] = LEVEL_1.filter(
   (tool) => !UNVOUCHED_REACH.includes(tool)
);

export function toolCeiling(level: AutonomyLevel): readonly string[] {
   return CEILINGS[level];
}

export function effectiveTools(contract: Pick<RoleContract, 'allowed_tools' | 'autonomy_level'>): string[] {
   const ceiling = new Set(toolCeiling(contract.autonomy_level));
   const reached = [...new Set(contract.allowed_tools)].filter((tool) => ceiling.has(tool));
   if (reached.includes('run_command')) reached.push(...WITH_SHELL);
   // Changing part of a file, deleting it or moving it is the same reach as
   // writing the whole file. Derived, so a stored contract does not have to
   // name them.
   if (reached.includes('write_file')) reached.push(...WITH_WRITE);
   // The fast way to read the checkout, for any role that may read it, so
   // contracts stored before it existed reach it too.
   if (reached.includes('read_repository_file') || reached.includes('browse_repository')) reached.push('repository_context');
   // Every valid role reads the knowledge base. Granted here rather than
   // through `allowed_tools`, so contracts stored before it existed reach it.
   reached.push(...KNOWLEDGE_TOOLS);
   return [...new Set(reached)].sort();
}

export function effectivePermissions(
   contract: Pick<RoleContract, 'allowed_tools' | 'autonomy_level'>
): Permission[] {
   const tools = effectiveTools(contract);
   return tools.includes('run_command')
      ? ['read_repository', 'create_branches', 'run_commands', 'open_pull_requests']
      : ['read_repository'];
}
