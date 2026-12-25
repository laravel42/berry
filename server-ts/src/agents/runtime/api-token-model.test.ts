import assert from 'node:assert/strict';
import { Message } from '@strands-agents/sdk';
import { test } from 'node:test';
import { LMSTUDIO_NO_TOKEN } from '../../runtime/envelope.ts';
import { ApiTokenCallError, ApiTokenModel, buildRequest, readReply } from './api-token-model.ts';

const TOKEN = 'secret-token-value';

function user(text: string): Message {
   return Message.fromMessageData({ role: 'user', content: [{ text }] });
}

function assistantTools(name: string, id: string, input: { status: string }): Message {
   return Message.fromMessageData({
      role: 'assistant',
      content: [{ toolUse: { name, toolUseId: id, input } }],
   });
}

function toolResult(id: string, text: string): Message {
   return Message.fromMessageData({
      role: 'user',
      content: [{ toolResult: { toolUseId: id, status: 'success', content: [{ text }] } }],
   });
}

test('Gemini generateContent puts the token in a header, not the URL', () => {
   const request = buildRequest(
      { runtimeId: 'gemini', model: 'gemini-2.5-flash', token: TOKEN },
      [user('hello')],
      { systemPrompt: 'Be brief.', toolSpecs: [{ name: 'probe', description: 'probe', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }] }
   );
   assert.equal(
      request.url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent'
   );
   assert.doesNotMatch(request.url, /secret/);
   assert.equal(request.headers['x-goog-api-key'], TOKEN);
   assert.deepEqual(request.body.systemInstruction, { parts: [{ text: 'Be brief.' }] });
   const tools = request.body.tools as Array<{ functionDeclarations: Array<{ name: string }> }>;
   assert.equal(tools[0]?.functionDeclarations[0]?.name, 'probe');
});

test('Gemini function results keep the tool name from the earlier call', () => {
   const request = buildRequest(
      { runtimeId: 'gemini', model: 'gemini-2.5-flash', token: TOKEN },
      [user('list'), assistantTools('list_tasks', 'call_1', { status: 'todo' }), toolResult('call_1', 'none')]
   );
   const contents = request.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
   const response = contents.at(-1)?.parts[0]?.functionResponse as { name?: string; id?: string } | undefined;
   assert.equal(response?.name, 'list_tasks');
   assert.equal(response?.id, 'call_1');
});

test('Gemini reads a function call and usage', () => {
   const reply = readReply('gemini', {
      candidates: [
         {
            finishReason: 'STOP',
            content: {
               role: 'model',
               parts: [{ functionCall: { name: 'probe', args: { q: 'x' }, id: 'c1' } }],
            },
         },
      ],
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4, cachedContentTokenCount: 3 },
   });
   assert.equal(reply.text, '');
   assert.deepEqual(reply.tools, [{ id: 'c1', name: 'probe', input: { q: 'x' } }]);
   assert.equal(reply.usage.inputTokens, 11);
   assert.equal(reply.usage.cacheReadInputTokens, 3);
   assert.equal(reply.blocked, false);
});

test('Gemini preserves function-call thought signatures across the tool turn', () => {
   const reply = readReply('gemini', {
      candidates: [{ finishReason: 'STOP', content: { parts: [
         { thought: true, text: 'reasoning summary' },
         { functionCall: { name: 'probe', args: { status: 'todo' }, id: 'call_1' }, thoughtSignature: 'opaque-signature' },
      ] } }],
      usageMetadata: { candidatesTokenCount: 3, thoughtsTokenCount: 4 },
   });
   assert.equal(reply.text, '');
   assert.equal(reply.usage.outputTokens, 7);
   assert.equal(reply.tools[0]?.reasoningSignature, 'opaque-signature');
   const request = buildRequest({ runtimeId: 'gemini', model: 'gemini', token: TOKEN }, [
      user('list'),
      Message.fromMessageData({ role: 'assistant', content: [{ toolUse: {
         name: 'probe', toolUseId: 'call_1', input: { status: 'todo' }, reasoningSignature: 'opaque-signature',
      } }] }),
      toolResult('call_1', 'ok'),
   ]);
   const contents = request.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
   assert.deepEqual(contents[1]?.parts[0], {
      functionCall: { name: 'probe', id: 'call_1', args: { status: 'todo' } }, thoughtSignature: 'opaque-signature',
   });
});

test('Gemini SAFETY is a content block, not a successful empty reply', () => {
   const reply = readReply('gemini', {
      candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }],
   });
   assert.equal(reply.blocked, true);
});

test('OpenAI uses the Responses API, maps tools, and keeps the token off the URL', () => {
   const request = buildRequest(
      { runtimeId: 'openai', model: 'gpt-5.6-sol', token: TOKEN },
      [user('hi'), assistantTools('probe', 'call_1', { status: 'x' }), toolResult('call_1', 'ok')],
      { systemPrompt: 'Be brief.', toolSpecs: [{ name: 'probe', description: 'probe' }] }
   );
   assert.equal(request.url, 'https://api.openai.com/v1/responses');
   assert.doesNotMatch(request.url, /secret/);
   assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
   assert.equal(request.body.instructions, 'Be brief.');
   assert.equal(request.body.store, false);
   // No reasoning effort is sent: the model keeps its default, which tools accept here.
   assert.equal('reasoning_effort' in request.body, false);
   assert.deepEqual(request.body.tools, [
      { type: 'function', name: 'probe', description: 'probe', parameters: { type: 'object', properties: {} } },
   ]);
   assert.deepEqual(request.body.input, [
      { role: 'user', content: 'hi' },
      { type: 'function_call', call_id: 'call_1', name: 'probe', arguments: '{"status":"x"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
   ]);
   const reply = readReply('openai', {
      output: [
         { type: 'reasoning', summary: [] },
         { type: 'message', content: [{ type: 'output_text', text: 'done' }] },
         { type: 'function_call', call_id: 'call_2', name: 'probe', arguments: '{"a":1}' },
      ],
      usage: { input_tokens: 2, output_tokens: 3, input_tokens_details: { cached_tokens: 1 } },
   });
   assert.equal(reply.text, 'done');
   assert.deepEqual(reply.tools, [{ id: 'call_2', name: 'probe', input: { a: 1 } }]);
   assert.deepEqual(reply.usage, { inputTokens: 2, outputTokens: 3, cacheReadInputTokens: 1 });
   assert.equal(reply.blocked, false);
});

test('xAI stays on chat completions', () => {
   const request = buildRequest({ runtimeId: 'xai', model: 'grok-4', token: TOKEN }, [user('hi')]);
   assert.equal(request.url, 'https://api.x.ai/v1/chat/completions');
   const reply = readReply('xai', {
      choices: [{ message: { content: 'done', tool_calls: [{ id: 't1', function: { name: 'probe', arguments: '{"a":1}' } }] } }],
      usage: { prompt_tokens: 2, completion_tokens: 3 },
   });
   assert.deepEqual(reply.tools, [{ id: 't1', name: 'probe', input: { a: 1 } }]);
});

test('Anthropic messages keep the token off the URL', () => {
   const request = buildRequest(
      { runtimeId: 'anthropic', model: 'claude-sonnet-4-5', token: TOKEN, maxTokens: 100 },
      [user('hi')]
   );
   assert.equal(request.url, 'https://api.anthropic.com/v1/messages');
   assert.doesNotMatch(request.url, /secret/);
   assert.equal(request.headers['x-api-key'], TOKEN);
   assert.equal(request.body.max_tokens, 100);
});

test('a refused Gemini token is reported without the secret', async () => {
   const seen: { url?: string } = {};
   const model = new ApiTokenModel({
      runtimeId: 'gemini',
      model: 'gemini-2.5-flash',
      token: TOKEN,
      fetchImpl: async (url) => {
         seen.url = url;
         return new Response('{"error":{"message":"permission denied"}}', { status: 403 });
      },
   });
   await assert.rejects(
      (async () => {
         for await (const _event of model.stream([user('hi')])) {
            // Drain.
         }
      })(),
      (error: unknown) =>
         error instanceof ApiTokenCallError &&
         error.status === 403 &&
         !error.message.includes(TOKEN)
   );
   assert.doesNotMatch(seen.url ?? '', /secret/);
});

test('a Gemini reply streams text then usage', async () => {
   const model = new ApiTokenModel({
      runtimeId: 'gemini',
      model: 'gemini-2.5-flash',
      token: TOKEN,
      fetchImpl: async () =>
         new Response(
            JSON.stringify({
               candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'all done' }] } }],
               usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 },
            }),
            { status: 200 }
         ),
   });
   const events = [];
   for await (const event of model.stream([user('hi')])) events.push(event);
   const text = events
      .filter((event) => event.type === 'modelContentBlockDeltaEvent')
      .map((event) => ('delta' in event && event.delta.type === 'textDelta' ? event.delta.text : ''))
      .join('');
   assert.equal(text, 'all done');
   const usage = events.find((event) => event.type === 'modelMetadataEvent');
   assert.ok(usage && 'usage' in usage);
   assert.equal(usage.usage?.inputTokens, 5);
   assert.equal(usage.usage?.outputTokens, 2);
});

test('Gemini streams the opaque tool-call signature into Strands tool use', async () => {
   const model = new ApiTokenModel({
      runtimeId: 'gemini', model: 'gemini', token: TOKEN,
      fetchImpl: async () => new Response(JSON.stringify({
         candidates: [{ finishReason: 'STOP', content: { parts: [
            { functionCall: { name: 'probe', args: {}, id: 'call_1' }, thoughtSignature: 'opaque-signature' },
         ] } }],
      }), { status: 200 }),
   });
   const events = [];
   for await (const event of model.stream([user('probe')])) events.push(event);
   const start = events.find((event) => event.type === 'modelContentBlockStartEvent' && event.start?.type === 'toolUseStart');
   assert.ok(start && 'start' in start);
   assert.equal(start.start?.reasoningSignature, 'opaque-signature');
});

test('LM Studio chat goes to the connected address with no header when authentication is off', () => {
   const request = buildRequest(
      { runtimeId: 'lmstudio', model: 'qwen/qwen3-coder-30b', token: LMSTUDIO_NO_TOKEN, baseUrl: 'http://192.168.1.20:1234/v1' },
      [user('hello')],
      { toolSpecs: [{ name: 'read_task', description: 'read', inputSchema: { type: 'object', properties: {} } }] }
   );
   assert.equal(request.url, 'http://192.168.1.20:1234/v1/chat/completions');
   assert.deepEqual(request.headers, {});
   assert.equal(request.body.model, 'qwen/qwen3-coder-30b');
   const tools = request.body.tools as Array<{ function: { name: string } }>;
   assert.equal(tools[0]?.function.name, 'read_task');
});

test('LM Studio sends a pasted token as a bearer header', () => {
   const request = buildRequest(
      { runtimeId: 'lmstudio', model: 'm', token: TOKEN, baseUrl: 'http://localhost:1234/v1' },
      [user('hello')]
   );
   assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
});

test('LM Studio without a connected address is refused before any call', () => {
   assert.throws(
      () => buildRequest({ runtimeId: 'lmstudio', model: 'm', token: LMSTUDIO_NO_TOKEN }, [user('hello')]),
      (error: unknown) => error instanceof ApiTokenCallError && /server address/.test(error.message)
   );
});

test('LM Studio tool calls read like OpenAI tool calls', () => {
   const reply = readReply('lmstudio', {
      choices: [
         {
            finish_reason: 'tool_calls',
            message: {
               role: 'assistant',
               content: null,
               tool_calls: [{ id: '365174485', type: 'function', function: { name: 'read_task', arguments: '{"ref":"BER-42"}' } }],
            },
         },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 18 },
   });
   assert.deepEqual(reply.tools, [{ id: '365174485', name: 'read_task', input: { ref: 'BER-42' } }]);
   assert.equal(reply.usage.inputTokens, 120);
});

test('Amazon Bedrock calls Converse in the key’s Region with the key as a bearer token', () => {
   const request = buildRequest(
      { runtimeId: 'bedrock', model: 'us.anthropic.claude-sonnet-4-6', token: TOKEN, region: 'eu-west-1', maxTokens: 512 },
      [user('list'), assistantTools('list_tasks', 'call_1', { status: 'todo' }), toolResult('call_1', 'none')],
      {
         systemPrompt: 'Be brief.',
         toolSpecs: [{ name: 'list_tasks', description: 'List tasks', inputSchema: { type: 'object', properties: {} } }],
         toolChoice: { any: {} },
      }
   );
   assert.equal(
      request.url,
      'https://bedrock-runtime.eu-west-1.amazonaws.com/model/us.anthropic.claude-sonnet-4-6/converse'
   );
   assert.doesNotMatch(request.url, /secret/);
   assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
   // Claude caches: a cache point after the system prompt, after the tools,
   // and at the end of the conversation.
   assert.deepEqual(request.body.system, [{ text: 'Be brief.' }, { cachePoint: { type: 'default' } }]);
   assert.deepEqual(request.body.inferenceConfig, { maxTokens: 512 });
   assert.deepEqual(request.body.messages, [
      { role: 'user', content: [{ text: 'list' }] },
      { role: 'assistant', content: [{ toolUse: { toolUseId: 'call_1', name: 'list_tasks', input: { status: 'todo' } } }] },
      {
         role: 'user',
         content: [
            { toolResult: { toolUseId: 'call_1', content: [{ text: 'none' }], status: 'success' } },
            { cachePoint: { type: 'default' } },
         ],
      },
   ]);
   assert.deepEqual(request.body.toolConfig, {
      tools: [
         { toolSpec: { name: 'list_tasks', description: 'List tasks', inputSchema: { json: { type: 'object', properties: {} } } } },
         { cachePoint: { type: 'default' } },
      ],
      toolChoice: { any: {} },
   });
});

test('Amazon Bedrock defaults its output ceiling and sends no cache point to a model without caching', () => {
   const request = buildRequest(
      { runtimeId: 'bedrock', model: 'mistral.mistral-large-2407-v1:0', token: TOKEN, region: 'us-west-2' },
      [user('hi')],
      { systemPrompt: 'Be brief.', toolSpecs: [{ name: 'probe', description: 'probe' }] }
   );
   assert.deepEqual(request.body.inferenceConfig, { maxTokens: 32_000 });
   assert.deepEqual(request.body.system, [{ text: 'Be brief.' }]);
   assert.equal(JSON.stringify(request.body).includes('cachePoint'), false);
   // Nova caches the system prompt and the messages, not the tools.
   const nova = buildRequest(
      { runtimeId: 'bedrock', model: 'us.amazon.nova-pro-v1:0', token: TOKEN, region: 'us-east-1' },
      [user('hi')],
      { systemPrompt: 'Be brief.', toolSpecs: [{ name: 'probe', description: 'probe' }] }
   );
   const tools = (nova.body.toolConfig as { tools: unknown[] }).tools;
   assert.equal(tools.length, 1);
   assert.deepEqual(nova.body.system, [{ text: 'Be brief.' }, { cachePoint: { type: 'default' } }]);
});

test('Amazon Bedrock sends no cache point to a Claude model older than 3.5 Haiku and 3.7 Sonnet', () => {
   for (const model of ['anthropic.claude-3-sonnet-20240229-v1:0', 'us.anthropic.claude-3-5-sonnet-20240620-v1:0', 'anthropic.claude-v2:1']) {
      const request = buildRequest({ runtimeId: 'bedrock', model, token: TOKEN, region: 'us-east-1' }, [user('hi')], { systemPrompt: 'Be brief.' });
      assert.equal(JSON.stringify(request.body).includes('cachePoint'), false, model);
   }
   for (const model of ['us.anthropic.claude-3-5-haiku-20241022-v1:0', 'us.anthropic.claude-3-7-sonnet-20250219-v1:0', 'us.anthropic.claude-opus-4-1-20250805-v1:0']) {
      const request = buildRequest({ runtimeId: 'bedrock', model, token: TOKEN, region: 'us-east-1' }, [user('hi')], { systemPrompt: 'Be brief.' });
      assert.equal(JSON.stringify(request.body).includes('cachePoint'), true, model);
   }
});

test('Amazon Bedrock declares the history’s tools when a turn offers none', () => {
   const request = buildRequest(
      { runtimeId: 'bedrock', model: 'us.anthropic.claude-sonnet-4-6', token: TOKEN, region: 'us-east-1' },
      [user('list'), assistantTools('list_tasks', 'call_1', { status: 'todo' }), toolResult('call_1', '')]
   );
   const config = request.body.toolConfig as { tools: Array<Record<string, unknown>>; toolChoice?: unknown };
   assert.deepEqual(config.tools, [
      {
         toolSpec: {
            name: 'list_tasks',
            description: 'A tool used earlier in this conversation.',
            inputSchema: { json: { type: 'object', properties: {} } },
         },
      },
   ]);
   assert.equal(config.toolChoice, undefined);
   // An empty tool result is never a blank text block.
   const messages = request.body.messages as Array<{ content: Array<Record<string, unknown>> }>;
   const result = messages.at(-1)?.content[0]?.toolResult as { content: unknown[] };
   assert.deepEqual(result.content, [{ text: '(no output)' }]);
   // No tool blocks, no toolConfig.
   const plain = buildRequest(
      { runtimeId: 'bedrock', model: 'us.anthropic.claude-sonnet-4-6', token: TOKEN, region: 'us-east-1' },
      [user('hi'), Message.fromMessageData({ role: 'assistant', content: [{ text: '   ' }] }), user('again')]
   );
   assert.equal('toolConfig' in plain.body, false);
   // A whitespace-only text block is dropped, not sent.
   assert.equal(JSON.stringify(plain.body.messages).includes('"   "'), false);
});

test('image blocks pass through to Bedrock and Anthropic', () => {
   const png = Buffer.from('fake-png').toString('base64');
   const shot = Message.fromMessageData({
      role: 'user',
      content: [
         {
            toolResult: {
               toolUseId: 'call_1',
               status: 'success',
               content: [{ text: 'screenshot' }, { image: { format: 'png', source: { bytes: new Uint8Array(Buffer.from('fake-png')) } } }],
            },
         },
      ],
   });
   const history = [user('look'), assistantTools('check_page', 'call_1', { status: 'x' }), shot];
   const bedrock = buildRequest({ runtimeId: 'bedrock', model: 'us.anthropic.claude-sonnet-4-6', token: TOKEN, region: 'us-east-1' }, history);
   const bedrockResult = (bedrock.body.messages as Array<{ content: Array<Record<string, unknown>> }>).at(-1)?.content[0]
      ?.toolResult as { content: unknown[] };
   assert.deepEqual(bedrockResult.content, [{ text: 'screenshot' }, { image: { format: 'png', source: { bytes: png } } }]);
   const anthropic = buildRequest({ runtimeId: 'anthropic', model: 'claude-sonnet-4-6', token: TOKEN }, history);
   const anthropicResult = (anthropic.body.messages as Array<{ content: Array<Record<string, unknown>> }>).at(-1)?.content[0];
   assert.deepEqual(anthropicResult?.content, [
      { type: 'text', text: 'screenshot' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
   ]);
});

test('Anthropic marks three cache breakpoints: system, last tool, end of conversation', () => {
   const request = buildRequest(
      { runtimeId: 'anthropic', model: 'claude-sonnet-4-6', token: TOKEN },
      [user('list'), assistantTools('list_tasks', 'call_1', { status: 'todo' }), toolResult('call_1', 'none')],
      {
         systemPrompt: 'Be brief.',
         toolSpecs: [
            { name: 'a', description: 'a' },
            { name: 'list_tasks', description: 'List tasks' },
         ],
      }
   );
   assert.equal(request.body.max_tokens, 32_000);
   assert.deepEqual(request.body.system, [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }]);
   const tools = request.body.tools as Array<Record<string, unknown>>;
   assert.equal('cache_control' in (tools[0] ?? {}), false);
   assert.deepEqual(tools[1]?.cache_control, { type: 'ephemeral' });
   const messages = request.body.messages as Array<{ content: Array<Record<string, unknown>> }>;
   assert.deepEqual(messages.at(-1)?.content.at(-1)?.cache_control, { type: 'ephemeral' });
   assert.equal(JSON.stringify(request.body).split('cache_control').length - 1, 3);
});

test('cache writes are read beside cache reads', () => {
   const anthropic = readReply('anthropic', {
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 },
   });
   assert.deepEqual(anthropic.usage, { inputTokens: 3, outputTokens: 2, cacheReadInputTokens: 5, cacheWriteInputTokens: 7 });
   const bedrock = readReply('bedrock', {
      output: { message: { content: [{ text: 'ok' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 3, outputTokens: 2, cacheReadInputTokens: 0, cacheWriteInputTokens: 9 },
   });
   assert.deepEqual(bedrock.usage, { inputTokens: 3, outputTokens: 2, cacheWriteInputTokens: 9 });
});

test('each provider’s output-ceiling stop reads as truncated', () => {
   assert.equal(readReply('bedrock', { output: { message: { content: [{ text: 'x' }] } }, stopReason: 'max_tokens' }).truncated, true);
   assert.equal(readReply('bedrock', { output: { message: { content: [{ text: 'x' }] } }, stopReason: 'end_turn' }).truncated, false);
   assert.equal(readReply('anthropic', { content: [{ type: 'text', text: 'x' }], stop_reason: 'max_tokens' }).truncated, true);
   assert.equal(readReply('xai', { choices: [{ finish_reason: 'length', message: { content: 'x' } }] }).truncated, true);
   assert.equal(readReply('lmstudio', { choices: [{ finish_reason: 'stop', message: { content: 'x' } }] }).truncated, false);
   assert.equal(readReply('openai', { output: [], incomplete_details: { reason: 'max_output_tokens' } }).truncated, true);
   assert.equal(readReply('gemini', { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'x' }] } }] }).truncated, true);
});

test('a truncated reply stops with maxTokens, and cache writes reach the usage event', async () => {
   const model = new ApiTokenModel({
      runtimeId: 'bedrock',
      model: 'us.anthropic.claude-sonnet-4-6',
      token: TOKEN,
      region: 'us-east-1',
      fetchImpl: async () =>
         new Response(
            JSON.stringify({
               output: { message: { content: [{ toolUse: { toolUseId: 't1', name: 'probe', input: {} } }] } },
               stopReason: 'max_tokens',
               usage: { inputTokens: 1, outputTokens: 2, cacheWriteInputTokens: 4 },
            }),
            { status: 200 }
         ),
   });
   const events = [];
   for await (const event of model.stream([user('hi')])) events.push(event);
   const stop = events.find((event) => event.type === 'modelMessageStopEvent');
   assert.ok(stop && 'stopReason' in stop);
   assert.equal(stop.stopReason, 'maxTokens');
   const usage = events.find((event) => event.type === 'modelMetadataEvent');
   assert.ok(usage && 'usage' in usage);
   assert.equal(usage.usage?.cacheWriteInputTokens, 4);
});

test('a lost connection keeps its cause and is transient; a throttle and a 5xx are transient; a 400 is not', async () => {
   const drain = async (model: ApiTokenModel) => {
      for await (const _event of model.stream([user('hi')])) {
         // Drain.
      }
   };
   const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
   const lost = new ApiTokenModel({
      runtimeId: 'anthropic',
      model: 'claude-sonnet-4-6',
      token: TOKEN,
      fetchImpl: async () => {
         throw new TypeError('fetch failed', { cause: reset });
      },
   });
   await assert.rejects(drain(lost), (error: unknown) => {
      assert.ok(error instanceof ApiTokenCallError);
      assert.equal(error.transient, true);
      assert.ok(error.cause instanceof TypeError);
      return true;
   });
   for (const [status, transient] of [[429, true], [500, true], [503, true], [529, true], [400, false]] as const) {
      const model = new ApiTokenModel({
         runtimeId: 'anthropic',
         model: 'claude-sonnet-4-6',
         token: TOKEN,
         fetchImpl: async () => new Response('{"error":{"message":"nope"}}', { status }),
      });
      await assert.rejects(drain(model), (error: unknown) => {
         assert.ok(error instanceof ApiTokenCallError);
         assert.equal(error.transient, transient, String(status));
         return true;
      });
   }
});

test('Amazon Bedrock escapes a model ARN and refuses a missing Region', () => {
   const arn = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova-lite-v1:0';
   const request = buildRequest({ runtimeId: 'bedrock', model: arn, token: TOKEN, region: 'us-east-1' }, [user('hi')]);
   assert.equal(
      request.url,
      `https://bedrock-runtime.us-east-1.amazonaws.com/model/${encodeURIComponent(arn)}/converse`
   );
   assert.throws(
      () => buildRequest({ runtimeId: 'bedrock', model: 'm', token: TOKEN }, [user('hi')]),
      (error: unknown) => error instanceof ApiTokenCallError && /Region/.test(error.message)
   );
   assert.throws(
      () => buildRequest({ runtimeId: 'bedrock', model: 'm', token: TOKEN, region: 'evil.example.com/x' }, [user('hi')]),
      ApiTokenCallError
   );
});

test('Amazon Bedrock reads text, a tool call, usage and a guardrail block', () => {
   const reply = readReply('bedrock', {
      output: {
         message: {
            role: 'assistant',
            content: [{ text: 'Looking.' }, { toolUse: { toolUseId: 'tooluse_1', name: 'probe', input: { q: 'x' } } }],
         },
      },
      stopReason: 'tool_use',
      usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17, cacheReadInputTokens: 4 },
   });
   assert.equal(reply.text, 'Looking.');
   assert.deepEqual(reply.tools, [{ id: 'tooluse_1', name: 'probe', input: { q: 'x' } }]);
   assert.deepEqual(reply.usage, { inputTokens: 12, outputTokens: 5, cacheReadInputTokens: 4 });
   assert.equal(reply.blocked, false);
   assert.equal(readReply('bedrock', { output: { message: { content: [] } }, stopReason: 'guardrail_intervened' }).blocked, true);
});
