import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tool } from '@strands-agents/sdk';
import { z } from 'zod';
import { sampleEnvelope } from '../../../runtime/envelope.test.ts';
import { TOOL_PERMISSIONS } from '../plugins/permissions.ts';
import { authorizedAgentTools } from './handler.ts';

const named = (name: string) => tool({ name, description: name, inputSchema: z.object({}), callback: async () => 'ok' });

test('wait_for_command comes with run_command, even from an envelope that does not name it', () => {
   // A server built before wait_for_command existed lists only run_command,
   // while the run's own code hands out job ids (2026-12-19).
   const sample = sampleEnvelope();
   const envelope = sampleEnvelope({
      agent: { ...sample.agent, tools: ['run_command'], permissions: ['run_commands'] },
   });
   const tools = authorizedAgentTools([named('run_command'), named('wait_for_command')], envelope, { ...TOOL_PERMISSIONS }, new Set());
   assert.deepEqual(tools.map((entry) => entry.name).sort(), ['run_command', 'wait_for_command']);
});

test('without run_command there is no wait_for_command', () => {
   const sample = sampleEnvelope();
   const envelope = sampleEnvelope({ agent: { ...sample.agent, tools: ['read_task'], permissions: ['run_commands'] } });
   const tools = authorizedAgentTools([named('wait_for_command')], envelope, { ...TOOL_PERMISSIONS }, new Set());
   assert.deepEqual(tools, []);
});
