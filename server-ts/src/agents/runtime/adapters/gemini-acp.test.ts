import assert from 'node:assert/strict';
import { test } from 'node:test';
import { geminiBerryTool, geminiModels, geminiPermission, geminiSettings } from './gemini-acp.ts';

const options = [
   { kind: 'allow_once', optionId: 'allow' },
   { kind: 'allow_always', optionId: 'always' },
   { kind: 'reject_once', optionId: 'reject' },
];
const admitted = new Set(['run_command']);
const call = (server: string, name: string) => ({
   title: 'berry/run_command',
   _meta: { 'gemini-cli': { mcp: { server_name: server, tool_name: name } } },
});

test('only the admitted Berry MCP identity may receive one-time approval', () => {
   assert.equal(geminiBerryTool(call('berry', 'run_command')), 'run_command');
   assert.deepEqual(geminiPermission({ toolCall: call('berry', 'run_command'), options }, admitted), {
      outcome: { outcome: 'selected', optionId: 'allow' },
   });
   for (const toolCall of [call('other', 'run_command'), call('berry', 'delete_file'), { title: 'berry/run_command' }]) {
      assert.deepEqual(geminiPermission({ toolCall, options }, admitted), {
         outcome: { outcome: 'selected', optionId: 'reject' },
      });
   }
   assert.deepEqual(geminiPermission({ toolCall: call('berry', 'run_command'), options: [{ kind: 'allow_always', optionId: 'always' }] }, admitted), {
      outcome: { outcome: 'cancelled' },
   });
});

test('Gemini models are account-discovered, deduplicated, with an explicit CLI default fallback', () => {
   assert.deepEqual(geminiModels({ models: { availableModels: [
      { modelId: 'auto', name: 'Auto' }, { modelId: 'gemini-3.8-flash', name: 'Flash' }, { modelId: 'auto' }, {}, null,
   ] } }).map((model) => model.id), ['auto', 'gemini-3.8-flash']);
   assert.equal(geminiModels({})[0]?.id, 'default');
});

test('Gemini settings enforce Google login and remove unmanaged tools, hooks and extensions', () => {
   assert.deepEqual(geminiSettings().security, { auth: { enforcedType: 'oauth-personal' }, disableYoloMode: true, disableAlwaysAllow: true });
   assert.deepEqual(geminiSettings().tools, { core: ['__berry_no_native_tools__'] });
   assert.deepEqual(geminiSettings().mcp, { allowed: ['berry'] });
   assert.deepEqual(geminiSettings().hooksConfig, { enabled: false });
   assert.deepEqual(geminiSettings().admin, { extensions: { enabled: false }, skills: { enabled: false } });
});
