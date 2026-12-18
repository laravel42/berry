import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Message, TextBlock, ToolResultBlock, ToolUseBlock, tool, type Agent } from '@strands-agents/sdk';
import { z } from 'zod';
import { buildRunAgent, DeepCutConversationManager, FULL_RESULT_MESSAGES, pinnedUserMessage, stubOldToolResults, unpinAll, WINDOW_SIZE } from './agent.ts';
import { ScriptedModel, call, say } from './scripted-model.ts';

/**
 * The agent every run is built from. What is pinned is the shape a run
 * depends on: the model comes from the factory it was given, and the
 * conversation does not grow without bound.
 */

const echo = tool({
   name: 'echo',
   description: 'echo',
   inputSchema: z.object({ n: z.number() }),
   callback: async ({ n }) => ({ n }),
});

function spec(model: ScriptedModel) {
   return buildRunAgent(
      {
         agentName: 'Bot',
         model: 'm',
         region: 'r',
         credentials: null,
         systemPrompt: 's',
         tools: [echo],
         plugins: [],
         traceAttributes: { 'berry.run_id': 'run' },
      },
      () => model
   );
}

test('a long run is windowed so the context cannot grow without bound', async () => {
   // The SDK compresses proactively from the model's own usage numbers, so
   // the script reports a conversation that grows each call, against a small
   // window — the situation a real run reaches after enough tool calls.
   const turns = Array.from({ length: 150 }, (_, n) =>
      call('echo', { n }, { inputTokens: 40 * (n + 1), outputTokens: 5 })
   );
   const model = new ScriptedModel([...turns, say('done')], { contextWindowLimit: 3_000 });
   await spec(model).invoke('go');
   // The window plus the user turn that carries the latest tool result. The
   // conversation grows freely until the threshold and is clamped from then
   // on, so the guarantee is about where it ends, not every step.
   assert.ok((model.received.at(-1)?.length ?? 0) <= WINDOW_SIZE + 1);
   assert.equal(model.calls, 151);
});

test('windowing keeps toolUse/toolResult pairs intact for Bedrock', async () => {
   // Issue #7: trimming to the recent N must not sever a toolUse from its
   // toolResult, or the next Bedrock invoke fails ("tool_use ids must have
   // corresponding tool_result"). The SDK's sliding window is pair-aware; this
   // pins that by checking the clamped conversation the model was handed.
   const turns = Array.from({ length: 150 }, (_, n) =>
      call('echo', { n }, { inputTokens: 40 * (n + 1), outputTokens: 5 })
   );
   const model = new ScriptedModel([...turns, say('done')], { contextWindowLimit: 3_000 });
   await spec(model).invoke('go');

   // Inspect a batch from after the window clamped down (not the first few,
   // which are below the window and never trimmed).
   const batch = model.received.at(-1) ?? [];
   const blocks = (m: (typeof batch)[number]) => m.content as { type: string; toolUseId?: string }[];

   // Every toolResult resolves to a toolUse that appears earlier in the batch:
   // no leading orphan survived the trim.
   const seenToolUse = new Set<string>();
   for (const message of batch) {
      for (const block of blocks(message)) {
         if (block.type === 'toolUseBlock' && block.toolUseId) seenToolUse.add(block.toolUseId);
         if (block.type === 'toolResultBlock') {
            assert.ok(
               block.toolUseId && seenToolUse.has(block.toolUseId),
               `toolResult ${block.toolUseId} has no preceding toolUse in the window`
            );
         }
      }
   }

   // The batch does not end on a toolUse whose result was trimmed away.
   const last = batch.at(-1);
   const endsOnDanglingToolUse =
      last !== undefined && blocks(last).some((b) => b.type === 'toolUseBlock');
   assert.ok(!endsOnDanglingToolUse, 'window ended on a toolUse with no following toolResult');
});

test('the run is named after the agent, safely', async () => {
   const model = new ScriptedModel([say('hi')]);
   const agent = spec(model);
   assert.equal(agent.name, 'bot');
   assert.equal((await agent.invoke('go')).stopReason, 'endTurn');
});

test('a proactive cut keeps the newest half, so the cached prefix changes once, not every step', () => {
   const conversation = () =>
      Array.from({ length: 40 }, (_, n) => new Message({ role: n % 2 === 0 ? 'user' : 'assistant', content: [new TextBlock(`m${n}`)] }));
   const manager = new DeepCutConversationManager({ windowSize: WINDOW_SIZE });
   const agent = { messages: conversation() } as unknown as Agent;
   assert.equal(manager.reduce({ agent, model: {} as never }), true);
   assert.ok(agent.messages.length <= 20, `kept ${agent.messages.length}`);
   assert.equal((agent.messages.at(-1)!.content[0] as TextBlock).text, 'm39');
   // The SDK's own step, for comparison: two messages at a time.
   const sdk = { messages: conversation() } as unknown as Agent;
   new DeepCutConversationManager({ windowSize: WINDOW_SIZE }).reduce({ agent: sdk, model: {} as never, error: new Error('overflow') as never });
   assert.ok(sdk.messages.length >= 36);
});

/** Every toolResult in a batch follows its toolUse, and the batch opens on a plain user turn. */
function assertPaired(batch: Message[]) {
   const seen = new Set<string>();
   for (const message of batch) {
      for (const block of message.content) {
         if (block.type === 'toolUseBlock') seen.add(block.toolUseId);
         if (block.type === 'toolResultBlock') assert.ok(seen.has(block.toolUseId), `orphan result ${block.toolUseId}`);
      }
   }
   assert.equal(batch[0]?.role, 'user');
   assert.ok(!batch[0]!.content.some((block) => block.type === 'toolResultBlock'), 'the batch opens on a tool result');
}

test('the task message survives every cut, at the head of a conversation whose tool pairs stay intact', async () => {
   const turns = Array.from({ length: 150 }, (_, n) =>
      call('echo', { n }, { inputTokens: 40 * (n + 1), outputTokens: 5 })
   );
   const model = new ScriptedModel([...turns, say('done')], { contextWindowLimit: 3_000 });
   const agent = spec(model);
   await agent.invoke([pinnedUserMessage('THE TASK')]);
   const last = model.received.at(-1)!;
   // The window did cut: the earliest tool calls are gone.
   assert.ok(last.length < 150, `kept ${last.length}`);
   assert.equal((last[0]!.content[0] as TextBlock).text, 'THE TASK');
   assertPaired(last);
});

test('a warm conversation unpins its earlier task, so only the current one is kept', () => {
   const messages = [
      new Message({ role: 'user', content: [new TextBlock('old task')], metadata: { custom: { pinned: true, other: 1 } } }),
      new Message({ role: 'assistant', content: [new TextBlock('done')] }),
   ];
   unpinAll(messages);
   assert.equal(messages[0]!.metadata?.custom?.pinned, undefined);
   assert.equal(messages[0]!.metadata?.custom?.other, 1);
});

test('at a cut, long tool results older than the newest turns become stubs that keep their pairing', () => {
   const long = 'x'.repeat(5_000);
   const messages: Message[] = [new Message({ role: 'user', content: [new TextBlock('task')] })];
   for (let n = 0; n < 30; n += 1) {
      messages.push(new Message({ role: 'assistant', content: [new ToolUseBlock({ name: 'read_file', toolUseId: `t${n}`, input: { n } })] }));
      messages.push(new Message({ role: 'user', content: [new ToolResultBlock({ toolUseId: `t${n}`, status: 'success', content: [new TextBlock(long)] })] }));
   }
   const stubbed = stubOldToolResults(messages);
   assert.ok(stubbed > 0);
   const result = (index: number) => messages[index]!.content[0] as ToolResultBlock;
   assert.match((result(2).content[0] as TextBlock).text, /output of read_file omitted/);
   assert.equal(result(2).toolUseId, 't0');
   assert.equal(result(2).status, 'success');
   // The newest turns are whole.
   assert.equal((result(messages.length - 1).content[0] as TextBlock).text, long);
   assert.equal((result(messages.length - FULL_RESULT_MESSAGES + 1).content[0] as TextBlock).text, long);
   // The task is untouched, and a second pass changes nothing.
   assert.equal((messages[0]!.content[0] as TextBlock).text, 'task');
   assert.equal(stubOldToolResults(messages), 0);
});

test('a proactive cut stubs what it keeps of old tool output; an overflow cut is left to the SDK', () => {
   const long = 'y'.repeat(2_000);
   const conversation = () => {
      const messages: Message[] = [new Message({ role: 'user', content: [new TextBlock('task')], metadata: { custom: { pinned: true } } })];
      for (let n = 0; n < 40; n += 1) {
         messages.push(new Message({ role: 'assistant', content: [new ToolUseBlock({ name: 'run_command', toolUseId: `c${n}`, input: {} })] }));
         messages.push(new Message({ role: 'user', content: [new ToolResultBlock({ toolUseId: `c${n}`, status: 'success', content: [new TextBlock(long)] })] }));
      }
      return messages;
   };
   const agent = { messages: conversation() } as unknown as Agent;
   assert.equal(new DeepCutConversationManager({ windowSize: WINDOW_SIZE }).reduce({ agent, model: {} as never }), true);
   assert.equal((agent.messages[0]!.content[0] as TextBlock).text, 'task');
   assertPaired(agent.messages);
   const stubs = agent.messages.filter((message) => JSON.stringify(message.content).includes('omitted to save room')).length;
   assert.ok(stubs > 0 && stubs <= agent.messages.length - FULL_RESULT_MESSAGES, `stubs ${stubs}`);
});
