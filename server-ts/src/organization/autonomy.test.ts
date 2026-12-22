import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
   effectivePermissions,
   effectiveTools,
   INVALID_CONTRACT_TOOLS,
   KNOWLEDGE_TOOLS,
   KNOWN_TOOLS,
   toolCeiling,
} from './autonomy.ts';
import { hashContract, parseContract, type RoleContract } from './contract.ts';

const base: RoleContract = {
   id: 'backend-engineer',
   name: 'Backend Engineer',
   role: 'Senior Backend Engineer',
   department: 'engineering',
   mission: 'Implement reliable backend systems.',
   responsibilities: ['Implement APIs.'],
   capabilities: ['backend'],
   allowed_tools: ['read_task', 'run_command', 'create_task', 'submit_review'],
   preferred_model: 'us.anthropic.claude-sonnet-5',
   inputs: ['Approved architecture'],
   outputs: ['Production code'],
   can_delegate_to: ['qa-engineer'],
   receives_work_from: ['engineering-manager'],
   escalation_rules: [{ when: 'Architecture unclear', to: 'software-architect', decision: 'technical' }],
   review_requirements: [{ reviewer: 'qa-engineer', authority: 'blocking', when: { always: true } }],
   autonomy_level: 4,
   review_domains: [],
   discovery: null,
   run_limits: { max_turns: 40, max_output_tokens: 8000 },
   never: ['Merge your own work.'],
   system_prompt: 'You are the Senior Backend Engineer.',
};

describe('autonomy ceilings', () => {
   test('each level includes the level below it', () => {
      for (const level of [2, 3, 4, 5] as const) {
         const lower = toolCeiling((level - 1) as 1 | 2 | 3 | 4);
         for (const tool of lower) assert.ok(toolCeiling(level).includes(tool), `${tool} missing at ${level}`);
      }
   });

   test('the repository is readable from level 1, and only level 3+ can change it', () => {
      for (const tool of ['browse_repository', 'read_repository_file', 'repository_context']) {
         assert.equal(toolCeiling(1).includes(tool), true, tool);
      }
      assert.equal(toolCeiling(2).includes('collect_file'), false);
   });

   test('a role that reads the repository gets repository_context, even from a contract stored before it existed', () => {
      assert.equal(effectiveTools({ allowed_tools: ['read_repository_file'], autonomy_level: 1 }).includes('repository_context'), true);
      assert.equal(effectiveTools({ allowed_tools: ['browse_repository'], autonomy_level: 1 }).includes('repository_context'), true);
      assert.equal(effectiveTools({ allowed_tools: ['post_comment'], autonomy_level: 1 }).includes('repository_context'), false);
   });

   test('only Level 5 may submit reviews, only Level 3+ may run commands', () => {
      assert.equal(toolCeiling(4).includes('submit_review'), false);
      assert.equal(toolCeiling(5).includes('submit_review'), true);
      assert.equal(toolCeiling(2).includes('run_command'), false);
      assert.equal(toolCeiling(3).includes('run_command'), true);
   });

   test('editing, deleting and moving a file come with writing one', () => {
      const writer = { ...base, autonomy_level: 2 as const, allowed_tools: ['write_file', 'read_file'] };
      assert.deepEqual(effectiveTools(writer), ['delete_file', 'edit_file', 'move_file', 'read_file', 'read_knowledge_page', 'search_knowledge', 'write_file']);
      const reader = effectiveTools({ ...base, allowed_tools: ['read_file'] });
      for (const tool of ['edit_file', 'delete_file', 'move_file']) assert.equal(reader.includes(tool), false, tool);
      // A ceiling without write_file has none of them, whatever the contract lists.
      const capped = effectiveTools({ ...base, autonomy_level: 1, allowed_tools: ['write_file', 'delete_file', 'move_file'] });
      assert.deepEqual(capped, ['read_knowledge_page', 'search_knowledge']);
   });

   test('effective tools are the allowed tools inside the ceiling', () => {
      // Level 4 cannot review even when the contract lists the tool. The page
      // checks come with the shell: they are a command in the same workspace.
      // So does waiting for a command the shell started.
      assert.deepEqual(effectiveTools(base), [
         'check_page',
         'check_performance',
         'create_task',
         'read_knowledge_page',
         'read_task',
         'run_command',
         'search_knowledge',
         'wait_for_command',
      ]);
   });

   test('the page checks come with the shell and never without it', () => {
      const noShell = { ...base, allowed_tools: ['read_task', 'create_task'] };
      assert.deepEqual(effectiveTools(noShell), ['create_task', 'read_knowledge_page', 'read_task', 'search_knowledge']);
      // Below Level 3 the shell is out of reach, so the checks are too, even
      // when a contract names them.
      const low = { ...base, autonomy_level: 2 as const, allowed_tools: ['read_task', 'run_command'] };
      assert.deepEqual(effectiveTools(low), ['read_knowledge_page', 'read_task', 'search_knowledge']);
   });

   test('every valid role reads the knowledge base, stored contracts included', () => {
      // A contract stored before the knowledge base existed names neither
      // tool; both are still reached. An unvouched contract gets neither.
      const old = effectiveTools({ ...base, autonomy_level: 1, allowed_tools: ['read_task'] });
      for (const tool of KNOWLEDGE_TOOLS) assert.ok(old.includes(tool), tool);
      for (const tool of KNOWLEDGE_TOOLS) assert.equal(INVALID_CONTRACT_TOOLS.includes(tool), false, tool);
   });

   test('code permissions follow run_command, never merge', () => {
      assert.deepEqual(effectivePermissions(base), [
         'read_repository',
         'create_branches',
         'run_commands',
         'open_pull_requests',
      ]);
      const leader = { ...base, autonomy_level: 5 as const, allowed_tools: ['read_task', 'submit_review'] };
      assert.deepEqual(effectivePermissions(leader), ['read_repository']);
   });

   test('every ceiling tool is a known tool', () => {
      for (const tool of toolCeiling(5)) assert.ok(KNOWN_TOOLS.includes(tool), tool);
      for (const tool of INVALID_CONTRACT_TOOLS) assert.ok(toolCeiling(1).includes(tool), tool);
   });
});

describe('contract parsing', () => {
   test('a valid contract parses and hashes stably regardless of key order', () => {
      const parsed = parseContract(base);
      assert.ok(parsed);
      const reordered = Object.fromEntries(Object.entries(base).reverse()) as RoleContract;
      assert.equal(hashContract(base), hashContract(reordered));
      assert.match(hashContract(base), /^[0-9a-f]{64}$/);
   });

   test('an invalid contract is null, not a throw', () => {
      assert.equal(parseContract({ ...base, autonomy_level: 7 }), null);
      assert.equal(parseContract('nope'), null);
   });

   test('oversized contract (exceeds 65536 bytes) is null', () => {
      // 40 strings of 2000 'x' characters each (valid per item, but over total size)
      const tooLarge = {
         ...base,
         responsibilities: Array.from({ length: 40 }, () => 'x'.repeat(2000)),
      };
      assert.equal(parseContract(tooLarge), null);
   });

   test('allowed_tools item exceeding 64 characters is null', () => {
      // One tool name with 65 characters (exceeds per-item max)
      const tooLongTool = {
         ...base,
         allowed_tools: ['x'.repeat(65)],
      };
      assert.equal(parseContract(tooLongTool), null);
   });
});
