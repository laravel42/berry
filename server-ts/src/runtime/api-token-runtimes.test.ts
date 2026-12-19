import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ApiTokenError, bedrockRunsTasks, compareBedrockModels, listApiTokenModels } from './api-token-runtimes.ts';

const json = (status: number, body: unknown): Response =>
   new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('API token model lists', () => {
   test('reads OpenAI model ids and never puts the token in the error', async () => {
      const secret = 'sk-test-secret-value';
      let authorization = '';
      const models = await listApiTokenModels('openai', secret, async (_url, init) => {
         authorization = new Headers(init.headers).get('authorization') ?? '';
         return json(200, { data: [{ id: 'gpt-4.1' }, { id: 'whisper-1' }, { id: '' }] });
      });
      assert.equal(authorization, `Bearer ${secret}`);
      assert.deepEqual(models.map((model) => model.id), ['gpt-4.1', 'whisper-1']);
      await assert.rejects(
         () => listApiTokenModels('openai', secret, async () => json(401, { error: secret })),
         (error: unknown) => {
            assert.ok(error instanceof ApiTokenError);
            assert.equal(error.code, 'AI_RUNTIME_AUTH_FAILED');
            assert.equal(error.message.includes(secret), false);
            return true;
         }
      );
   });

   test('keeps Gemini generateContent models and drops the models/ prefix', async () => {
      const models = await listApiTokenModels('gemini', 'key', async () =>
         json(200, {
            models: [
               {
                  name: 'models/gemini-2.5-flash',
                  displayName: 'Gemini 2.5 Flash',
                  supportedGenerationMethods: ['generateContent'],
               },
               {
                  name: 'models/embedding-001',
                  displayName: 'Embedding',
                  supportedGenerationMethods: ['embedContent'],
               },
            ],
         })
      );
      assert.deepEqual(models, [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' }]);
   });

   test('uses the Anthropic display name', async () => {
      const models = await listApiTokenModels('anthropic', 'key', async () =>
         json(200, { data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }] })
      );
      assert.deepEqual(models, [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }]);
   });
});

describe('LM Studio model lists', () => {
   const base = 'http://localhost:1234/v1';

   test('reads context length and capabilities from the native model list', async () => {
      let url = '';
      let authorization: string | null = 'unset';
      const models = await listApiTokenModels(
         'lmstudio',
         null,
         async (input, init) => {
            url = input;
            authorization = new Headers(init.headers).get('authorization');
            return json(200, {
               models: [
                  {
                     type: 'llm',
                     key: 'qwen3.8-27b',
                     display_name: 'Qwen3.8 27B',
                     max_context_length: 262144,
                     capabilities: {
                        vision: true,
                        trained_for_tool_use: true,
                        reasoning: { allowed_options: ['off', 'on'], default: 'on' },
                     },
                  },
                  {
                     type: 'llm',
                     key: 'deepseek-r1-0528-qwen3-8b',
                     display_name: 'DeepSeek R1',
                     max_context_length: 131072,
                     capabilities: { vision: false, trained_for_tool_use: false },
                  },
                  { type: 'embedding', key: 'text-embedding-nomic-embed-text-v1.5', display_name: 'Embed' },
               ],
            });
         },
         base
      );
      assert.equal(url, 'http://localhost:1234/api/v1/models');
      assert.equal(authorization, null);
      assert.deepEqual(models, [
         {
            id: 'deepseek-r1-0528-qwen3-8b',
            name: 'DeepSeek R1',
            maxContextLength: 131072,
            capabilities: { vision: false, trainedForToolUse: false },
         },
         {
            id: 'qwen3.8-27b',
            name: 'Qwen3.8 27B',
            maxContextLength: 262144,
            capabilities: {
               vision: true,
               trainedForToolUse: true,
               reasoning: { allowedOptions: ['off', 'on'], default: 'on' },
            },
         },
      ]);
   });

   test('falls back to the OpenAI-compatible list when the native list is missing', async () => {
      const urls: string[] = [];
      const models = await listApiTokenModels(
         'lmstudio',
         null,
         async (input) => {
            urls.push(input);
            if (input.endsWith('/api/v1/models')) return json(404, { error: 'not found' });
            return json(200, {
               data: [
                  { id: 'qwen/qwen3-coder-30b', object: 'model' },
                  { id: 'text-embedding-nomic-embed-text-v1.5', object: 'model' },
                  { id: 'google/gemma-3-12b', object: 'model' },
               ],
            });
         },
         base
      );
      assert.deepEqual(urls, ['http://localhost:1234/api/v1/models', `${base}/models`]);
      assert.deepEqual(models.map((model) => model.id), ['google/gemma-3-12b', 'qwen/qwen3-coder-30b']);
   });

   test('sends the token as a bearer header when one is pasted', async () => {
      let authorization = '';
      await listApiTokenModels(
         'lmstudio',
         'lm-token',
         async (_url, init) => {
            authorization = new Headers(init.headers).get('authorization') ?? '';
            return json(200, {
               models: [{ type: 'llm', key: 'google/gemma-3-12b', display_name: 'Gemma 3 12B' }],
            });
         },
         base
      );
      assert.equal(authorization, 'Bearer lm-token');
   });

   test('says how to fix an unreachable server, a refused token and an empty list', async () => {
      await assert.rejects(
         () => listApiTokenModels('lmstudio', null, async () => { throw new TypeError('fetch failed'); }, base),
         (error: unknown) => {
            assert.ok(error instanceof ApiTokenError);
            assert.equal(error.code, 'AI_RUNTIME_AUTH_UNAVAILABLE');
            assert.match(error.message, /localhost:1234/);
            assert.match(error.message, /lms server start/);
            return true;
         }
      );
      await assert.rejects(
         () => listApiTokenModels('lmstudio', null, async () => json(401, { error: 'unauthorized' }), base),
         (error: unknown) => error instanceof ApiTokenError && error.code === 'AI_RUNTIME_AUTH_FAILED' && /API token/.test(error.message)
      );
      await assert.rejects(
         () => listApiTokenModels('lmstudio', null, async () => json(200, { data: [{ id: 'text-embedding-bge' }] }), base),
         (error: unknown) => error instanceof ApiTokenError && /Download a model/.test(error.message)
      );
   });
});

describe('Amazon Bedrock model lists', () => {
   test('lists inference profiles and on-demand text models in the key’s Region, with a bearer token', async () => {
      const secret = 'bedrock-api-key-secret';
      const asked: string[] = [];
      const models = await listApiTokenModels(
         'bedrock',
         secret,
         async (url, init) => {
            asked.push(url);
            assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${secret}`);
            if (url.includes('/inference-profiles')) {
               return json(200, {
                  inferenceProfileSummaries: [
                     { inferenceProfileId: 'us.anthropic.claude-sonnet-4-6', inferenceProfileName: 'US Claude Sonnet 4.6', status: 'ACTIVE' },
                  ],
               });
            }
            return json(200, {
               modelSummaries: [
                  { modelId: 'amazon.nova-lite-v1:0', modelName: 'Nova Lite', providerName: 'Amazon', modelLifecycle: { status: 'ACTIVE' } },
                  { modelId: 'amazon.titan-embed-text-v2:0', modelName: 'Titan Embeddings', providerName: 'Amazon' },
                  { modelId: 'old.model-v1', modelName: 'Old', modelLifecycle: { status: 'LEGACY' } },
               ],
            });
         },
         undefined,
         'us-east-1'
      );
      assert.ok(asked.every((url) => url.startsWith('https://bedrock.us-east-1.amazonaws.com/')));
      assert.ok(asked.every((url) => !url.includes(secret)));
      // Claude through its inference profile leads: the first model is the
      // connection's default, and it has to call tools well.
      assert.deepEqual(models, [
         { id: 'us.anthropic.claude-sonnet-4-6', name: 'US Claude Sonnet 4.6' },
         { id: 'amazon.nova-lite-v1:0', name: 'Amazon Nova Lite' },
      ]);
   });

   test('drops models that cannot call tools', () => {
      for (const id of [
         'amazon.titan-text-express-v1',
         'ai21.j2-ultra-v1',
         'anthropic.claude-v2:1',
         'anthropic.claude-instant-v1',
         'meta.llama3-8b-instruct-v1:0',
         'mistral.mistral-7b-instruct-v0:2',
         'us.deepseek.r1-v1:0',
         'cohere.rerank-v3-5:0',
      ]) {
         assert.equal(bedrockRunsTasks(id), false, id);
      }
      for (const id of ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'amazon.nova-pro-v1:0', 'meta.llama3-1-70b-instruct-v1:0']) {
         assert.equal(bedrockRunsTasks(id), true, id);
      }
   });

   test('ranks Claude profiles first, Sonnet before Opus before Haiku, newest first', () => {
      const ids = [
         'ai21.jamba-1-5-large-v1:0',
         'amazon.nova-micro-v1:0',
         'anthropic.claude-3-5-sonnet-20240620-v1:0',
         'us.anthropic.claude-3-5-haiku-20241022-v1:0',
         'us.anthropic.claude-opus-4-1-20250805-v1:0',
         'us.anthropic.claude-3-7-sonnet-20250219-v1:0',
         'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
      ];
      const ranked = ids.map((id) => ({ id, name: id })).toSorted(compareBedrockModels).map((model) => model.id);
      assert.deepEqual(ranked, [
         'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
         'us.anthropic.claude-3-7-sonnet-20250219-v1:0',
         'us.anthropic.claude-opus-4-1-20250805-v1:0',
         'us.anthropic.claude-3-5-haiku-20241022-v1:0',
         'anthropic.claude-3-5-sonnet-20240620-v1:0',
         'amazon.nova-micro-v1:0',
         'ai21.jamba-1-5-large-v1:0',
      ]);
   });

   test('refuses a Region that is not one, before any request', async () => {
      let called = false;
      await assert.rejects(
         () =>
            listApiTokenModels('bedrock', 'key', async () => {
               called = true;
               return json(200, {});
            }, undefined, 'evil.example.com/x'),
         (error: unknown) => error instanceof ApiTokenError && error.code === 'AI_RUNTIME_AUTH_FAILED'
      );
      assert.equal(called, false);
   });

   test('a refused key names the Region and not the key', async () => {
      const secret = 'bedrock-api-key-secret';
      await assert.rejects(
         () => listApiTokenModels('bedrock', secret, async () => json(403, { message: secret }), undefined, 'eu-west-1'),
         (error: unknown) => {
            assert.ok(error instanceof ApiTokenError);
            assert.equal(error.code, 'AI_RUNTIME_AUTH_FAILED');
            assert.match(error.message, /eu-west-1/);
            assert.equal(error.message.includes(secret), false);
            return true;
         }
      );
   });
});
