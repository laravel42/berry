import {
   Model,
   ModelContentBlockDeltaEvent,
   ModelContentBlockStartEvent,
   ModelContentBlockStopEvent,
   ModelMessageStartEvent,
   ModelMessageStopEvent,
   ModelMetadataEvent,
   type BaseModelConfig,
   type Message,
   type ModelStreamEvent,
   type StreamOptions,
   type ToolSpec,
} from '@strands-agents/sdk';
import { AWS_REGION_PATTERN, LMSTUDIO_NO_TOKEN, type TaskEnvelope } from '../../runtime/envelope.ts';
import { ensureLmStudioContext, lmStudioErrorMessage } from './lmstudio-load.ts';
import type { ModelFactory } from './model.ts';

/**
 * A pasted API token, called from the runtime image.
 *
 * The control plane seals the key and puts it on the envelope. This model
 * is the only caller: fetch, no provider SDK. The token is a header, never a
 * query string, and never copied into an error.
 */

/**
 * One whole reply, not streamed. A 32k-token answer from a large model takes
 * several minutes to write, and the old two-minute budget cut those off and
 * failed the run as unreachable. Ten minutes covers the default output
 * ceiling; a timeout is retried (it is transient), not recorded as final.
 */
const TIMEOUT_MS = 600_000;
/** A local model on a laptop can take minutes for one long tool-calling turn. */
const LOCAL_TIMEOUT_MS = 600_000;
/** Output ceiling when the agent sets none. Bedrock's own default is far lower and cut replies short. */
const DEFAULT_MAX_TOKENS = 32_000;
/** Stands in for an empty tool result: Bedrock and Anthropic refuse a blank text block. */
const EMPTY_RESULT = '(no output)';

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface ApiTokenModelOptions {
   runtimeId: string;
   model: string;
   token: string;
   /** A self-hosted server's `/v1` base URL. Required for LM Studio. */
   baseUrl?: string | undefined;
   /** The AWS Region a Bedrock key calls. Required for Amazon Bedrock. */
   region?: string | undefined;
   maxTokens?: number | undefined;
   temperature?: number | undefined;
   fetchImpl?: FetchLike;
}

/**
 * HTTP statuses that say "not now" rather than "not this": a throttle, a
 * timeout, an overloaded or failing provider (Anthropic's 529 included). A
 * model call has no side effects, so asking again is safe.
 */
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

export class ApiTokenCallError extends Error {
   override readonly name = 'ApiTokenCallError';
   readonly status: number | null;
   /** Read by `isTransient` in failure.ts: retrying could plausibly work. */
   readonly transient: boolean;

   constructor(
      message: string,
      status: number | null = null,
      options: { cause?: unknown; transient?: boolean } = {}
   ) {
      super(message, options.cause === undefined ? undefined : { cause: options.cause });
      this.status = status;
      this.transient = options.transient ?? (status !== null && TRANSIENT_STATUSES.has(status));
   }
}

export function apiTokenModelFactory(
   envelope: TaskEnvelope,
   fetchImpl: FetchLike = fetch
): ModelFactory {
   return (spec) => {
      const runtime = envelope.runtime;
      if (!runtime || runtime.executionMode !== 'direct_inference') {
         throw new Error('this run has no API-token runtime');
      }
      if (runtime.credential.type !== 'api_key') {
         throw new Error('this API-token runtime has no usable credential');
      }
      const model = spec.model || runtime.model;
      if (!model) {
         throw new Error('Choose a model for this API token before running this task.');
      }
      return new ApiTokenModel({
         runtimeId: runtime.id,
         model,
         token: runtime.credential.token,
         baseUrl: runtime.credential.baseUrl,
         region: runtime.credential.region,
         maxTokens: spec.maxTokens,
         temperature: spec.temperature,
         fetchImpl,
      });
   };
}

export class ApiTokenModel extends Model<BaseModelConfig> {
   readonly #runtimeId: string;
   readonly #model: string;
   readonly #token: string;
   readonly #baseUrl: string | undefined;
   readonly #region: string | undefined;
   readonly #maxTokens: number | undefined;
   readonly #temperature: number | undefined;
   readonly #fetch: FetchLike;

   constructor(options: ApiTokenModelOptions) {
      super();
      this.#runtimeId = options.runtimeId;
      this.#model = options.model;
      this.#token = options.token;
      this.#baseUrl = options.baseUrl;
      this.#region = options.region;
      this.#maxTokens = options.maxTokens;
      this.#temperature = options.temperature;
      this.#fetch = options.fetchImpl ?? fetch;
   }

   updateConfig(): void {}

   getConfig(): BaseModelConfig {
      return {
         modelId: this.#model,
         ...(this.#maxTokens ? { maxTokens: this.#maxTokens } : {}),
         ...(this.#temperature !== undefined ? { temperature: this.#temperature } : {}),
      };
   }

   async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
      const reply = await invokeProvider(
         {
            runtimeId: this.#runtimeId,
            model: this.#model,
            token: this.#token,
            baseUrl: this.#baseUrl,
            region: this.#region,
            maxTokens: this.#maxTokens,
            temperature: this.#temperature,
            fetchImpl: this.#fetch,
         },
         messages,
         options
      );
      yield* emitReply(reply);
   }
}

interface ProviderReply {
   text: string;
   tools: Array<{ id: string; name: string; input: Record<string, unknown>; reasoningSignature?: string }>;
   usage: {
      inputTokens: number;
      outputTokens: number;
      cacheReadInputTokens?: number;
      cacheWriteInputTokens?: number;
   };
   blocked: boolean;
   /** The reply stopped at its output ceiling, not because the model finished. */
   truncated?: boolean;
}

async function invokeProvider(
   options: Required<Pick<ApiTokenModelOptions, 'runtimeId' | 'model' | 'token' | 'fetchImpl'>> &
      Pick<ApiTokenModelOptions, 'baseUrl' | 'region' | 'maxTokens' | 'temperature'>,
   messages: Message[],
   stream?: StreamOptions
): Promise<ProviderReply> {
   if (options.runtimeId === 'lmstudio' && options.baseUrl) {
      // Context length is a load-time setting on LM Studio. Chat cannot raise it.
      await ensureLmStudioContext({
         baseUrl: options.baseUrl,
         model: options.model,
         token: options.token,
         fetchImpl: options.fetchImpl,
      });
   }
   const request = buildRequest(options, messages, stream);
   const timeout = AbortSignal.timeout(options.runtimeId === 'lmstudio' ? LOCAL_TIMEOUT_MS : TIMEOUT_MS);
   const signal = stream?.cancelSignal ? AbortSignal.any([stream.cancelSignal, timeout]) : timeout;
   let response: Response;
   try {
      response = await options.fetchImpl(request.url, {
         method: 'POST',
         redirect: 'error',
         signal,
         headers: { accept: 'application/json', 'content-type': 'application/json', ...request.headers },
         body: JSON.stringify(request.body),
      });
   } catch (error) {
      if (stream?.cancelSignal?.aborted) throw error;
      // The cause stays on the error (undici's system code, the timeout's
      // name) so the failure reads as a network fault and is retried.
      const timedOut = timeout.aborted || (error as { name?: unknown })?.name === 'TimeoutError';
      throw new ApiTokenCallError(
         options.runtimeId === 'lmstudio'
            ? 'LM Studio could not be reached from the compute host. Check that its server is running at the connected address.'
            : timedOut
              ? 'The model provider did not answer in time.'
              : 'The model provider could not be reached.',
         null,
         { cause: error, transient: true }
      );
   }
   if (response.status === 401 || response.status === 403) {
      throw new ApiTokenCallError(
         options.runtimeId === 'lmstudio'
            ? 'LM Studio refused the request. Reconnect it with an API token from Server Settings.'
            : 'The API token was refused.',
         response.status
      );
   }
   let body: unknown;
   try {
      body = await response.json();
   } catch (error) {
      if (stream?.cancelSignal?.aborted) throw error;
      // A gateway's HTML error page, or a body cut off mid-read: transient
      // when the status says so, or when the read itself failed on a 200.
      throw new ApiTokenCallError('The model provider returned an unreadable reply.', response.status, {
         cause: error,
         transient: response.ok || TRANSIENT_STATUSES.has(response.status),
      });
   }
   if (!response.ok) {
      if (options.runtimeId === 'lmstudio') {
         // LM Studio's body is `{"error": "<sentence>"}`, a string the generic
         // reader skipped, which left "rejected the request" and no reason.
         const reason = lmStudioErrorMessage(body);
         throw new ApiTokenCallError(
            reason ? `LM Studio refused the request: ${reason}` : `LM Studio refused the request (HTTP ${response.status}).`,
            response.status
         );
      }
      throw new ApiTokenCallError(providerMessage(body) ?? 'The model provider rejected the request.', response.status);
   }
   const reply = readReply(options.runtimeId, body);
   if (reply.blocked) {
      throw new ApiTokenCallError('blocked by the provider content filter', response.status);
   }
   return reply;
}

export function buildRequest(
   options: Required<Pick<ApiTokenModelOptions, 'runtimeId' | 'model' | 'token'>> &
      Pick<ApiTokenModelOptions, 'baseUrl' | 'region' | 'maxTokens' | 'temperature'>,
   messages: Message[],
   stream?: StreamOptions
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
   switch (options.runtimeId) {
      case 'gemini':
         return geminiRequest(options, messages, stream);
      case 'openai':
         // The Responses API: OpenAI's reasoning models refuse function tools
         // on chat completions while a reasoning effort applies, and they apply
         // one by default.
         return openAiResponsesRequest(options, messages, stream);
      case 'xai':
         return openAiRequest('https://api.x.ai/v1/chat/completions', bearer(options.token), options, messages, stream);
      case 'lmstudio': {
         if (!options.baseUrl) {
            throw new ApiTokenCallError('Reconnect LM Studio with its server address before running this task.');
         }
         // LM Studio answers without a token unless authentication is on.
         const headers = options.token === LMSTUDIO_NO_TOKEN ? {} : bearer(options.token);
         return openAiRequest(`${options.baseUrl}/chat/completions`, headers, options, messages, stream);
      }
      case 'anthropic':
         return anthropicRequest(options, messages, stream);
      case 'bedrock':
         return bedrockRequest(options, messages, stream);
      default:
         throw new ApiTokenCallError('That runtime does not take an API token.');
   }
}

export function readReply(runtimeId: string, body: unknown): ProviderReply {
   switch (runtimeId) {
      case 'gemini':
         return readGemini(body);
      case 'openai':
         return readOpenAiResponses(body);
      case 'xai':
      case 'lmstudio':
         return readOpenAi(body);
      case 'anthropic':
         return readAnthropic(body);
      case 'bedrock':
         return readBedrock(body);
      default:
         throw new ApiTokenCallError('That runtime does not take an API token.');
   }
}

function geminiRequest(
   options: Required<Pick<ApiTokenModelOptions, 'model' | 'token'>> & Pick<ApiTokenModelOptions, 'maxTokens' | 'temperature'>,
   messages: Message[],
   stream?: StreamOptions
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
   const model = options.model.startsWith('models/') ? options.model.slice('models/'.length) : options.model;
   const system = systemText(stream?.systemPrompt);
   const generation: Record<string, unknown> = {};
   if (options.maxTokens) generation.maxOutputTokens = options.maxTokens;
   if (options.temperature !== undefined) generation.temperature = options.temperature;
   const tools = geminiTools(stream?.toolSpecs);
   const body: Record<string, unknown> = {
      contents: geminiContents(messages),
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      ...(Object.keys(generation).length > 0 ? { generationConfig: generation } : {}),
      ...(tools ? { tools } : {}),
      ...geminiToolConfig(stream),
   };
   return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      headers: { 'x-goog-api-key': options.token },
      body,
   };
}

function bearer(token: string): Record<string, string> {
   return { authorization: `Bearer ${token}` };
}

function openAiRequest(
   url: string,
   headers: Record<string, string>,
   options: Required<Pick<ApiTokenModelOptions, 'model' | 'token'>> & Pick<ApiTokenModelOptions, 'maxTokens' | 'temperature'>,
   messages: Message[],
   stream?: StreamOptions
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
   const tools = (stream?.toolSpecs ?? []).map((spec) => ({
      type: 'function',
      function: {
         name: spec.name,
         description: spec.description,
         parameters: spec.inputSchema ?? { type: 'object', properties: {} },
      },
   }));
   const body: Record<string, unknown> = {
      model: options.model,
      messages: openAiMessages(messages, stream?.systemPrompt),
      ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      ...openAiToolChoice(stream),
   };
   return { url, headers, body };
}

function openAiResponsesRequest(
   options: Required<Pick<ApiTokenModelOptions, 'model' | 'token'>> & Pick<ApiTokenModelOptions, 'maxTokens' | 'temperature'>,
   messages: Message[],
   stream?: StreamOptions
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
   const tools = (stream?.toolSpecs ?? []).map((spec) => ({
      type: 'function',
      name: spec.name,
      description: spec.description,
      parameters: spec.inputSchema ?? { type: 'object', properties: {} },
   }));
   const system = systemText(stream?.systemPrompt);
   const body: Record<string, unknown> = {
      model: options.model,
      input: responsesInput(messages),
      ...(system ? { instructions: system } : {}),
      ...(options.maxTokens ? { max_output_tokens: options.maxTokens } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      ...responsesToolChoice(stream),
      // Stateless: the whole conversation is sent every turn, and nothing is
      // kept on OpenAI's side to be referred to later.
      store: false,
   };
   return { url: 'https://api.openai.com/v1/responses', headers: bearer(options.token), body };
}

function anthropicRequest(
   options: Required<Pick<ApiTokenModelOptions, 'model' | 'token'>> & Pick<ApiTokenModelOptions, 'maxTokens' | 'temperature'>,
   messages: Message[],
   stream?: StreamOptions
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
   const tools: Array<Record<string, unknown>> = (stream?.toolSpecs ?? []).map((spec) => ({
      name: spec.name,
      description: spec.description,
      input_schema: spec.inputSchema ?? { type: 'object', properties: {} },
   }));
   // Prompt caching: three breakpoints (Anthropic allows four), each caching
   // everything before it. The system prompt and the tools are the same every
   // turn; the end of the conversation is what the next turn starts from.
   const system = systemText(stream?.systemPrompt);
   const lastTool = tools.at(-1);
   if (lastTool) lastTool.cache_control = EPHEMERAL;
   const conversation = anthropicMessages(messages);
   // Anthropic refuses a breakpoint on an empty text block or on thinking.
   const lastBlock = conversation.at(-1)?.content.at(-1) as Record<string, unknown> | undefined;
   if (lastBlock && cacheable(lastBlock)) lastBlock.cache_control = EPHEMERAL;
   const body: Record<string, unknown> = {
      model: options.model,
      max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: conversation,
      ...(system ? { system: [{ type: 'text', text: system, cache_control: EPHEMERAL }] } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      ...anthropicToolChoice(stream),
   };
   return {
      url: 'https://api.anthropic.com/v1/messages',
      headers: { 'x-api-key': options.token, 'anthropic-version': '2023-06-01' },
      body,
   };
}

const EPHEMERAL = { type: 'ephemeral' } as const;

function cacheable(block: Record<string, unknown>): boolean {
   if (block.type === 'text') return typeof block.text === 'string' && block.text.trim() !== '';
   return block.type === 'tool_use' || block.type === 'tool_result' || block.type === 'image';
}
const CACHE_POINT = { cachePoint: { type: 'default' } } as const;

/**
 * Which Bedrock models take cache points, and where. Claude caches the
 * system prompt, the tools and the messages; Nova the system prompt and the
 * messages. Any other model refuses a request that carries one.
 */
function bedrockCaching(model: string): { system: boolean; tools: boolean; messages: boolean } {
   // Only Claude 3.5 Haiku, 3.7 Sonnet and Claude 4 or later take cache
   // points; older Claude models refuse a request that carries one.
   if (/anthropic\.claude-(?:3-5-haiku|3-7-|(?:opus|sonnet|haiku)-[4-9]|[4-9])/i.test(model)) return { system: true, tools: true, messages: true };
   if (/amazon\.nova/i.test(model)) return { system: true, tools: false, messages: true };
   return { system: false, tools: false, messages: false };
}

/**
 * Bedrock's Converse API, with the key as a bearer token. Strands' messages
 * are Converse's own shape, so blocks pass through with only the fields
 * Converse takes.
 */
function bedrockRequest(
   options: Required<Pick<ApiTokenModelOptions, 'model' | 'token'>> &
      Pick<ApiTokenModelOptions, 'region' | 'maxTokens' | 'temperature'>,
   messages: Message[],
   stream?: StreamOptions
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
   const region = options.region ?? '';
   if (!AWS_REGION_PATTERN.test(region)) {
      throw new ApiTokenCallError('Reconnect Amazon Bedrock with the AWS Region its key is for.');
   }
   const caching = bedrockCaching(options.model);
   const offered = stream?.toolSpecs ?? [];
   const tools: Array<Record<string, unknown>> = offered.map((spec) => ({
      toolSpec: {
         name: spec.name,
         description: spec.description,
         inputSchema: { json: spec.inputSchema ?? { type: 'object', properties: {} } },
      },
   }));
   // Converse refuses a conversation holding toolUse or toolResult blocks
   // unless the request has a toolConfig, and a toolConfig needs a tool. A
   // turn offered none (a forced summary, a structured answer after tool
   // work) declares the tools the history used, so the history stays valid.
   if (tools.length === 0) {
      for (const name of historyToolNames(messages)) {
         tools.push({
            toolSpec: {
               name,
               description: 'A tool used earlier in this conversation.',
               inputSchema: { json: { type: 'object', properties: {} } },
            },
         });
      }
   }
   if (caching.tools && offered.length > 0) tools.push(CACHE_POINT);
   const inference: Record<string, unknown> = { maxTokens: options.maxTokens ?? DEFAULT_MAX_TOKENS };
   if (options.temperature !== undefined) inference.temperature = options.temperature;
   const system = systemText(stream?.systemPrompt);
   const conversation = bedrockMessages(messages);
   if (caching.messages) conversation.at(-1)?.content.push(CACHE_POINT);
   const body: Record<string, unknown> = {
      messages: conversation,
      ...(system ? { system: caching.system ? [{ text: system }, CACHE_POINT] : [{ text: system }] } : {}),
      inferenceConfig: inference,
      ...(tools.length > 0
         ? { toolConfig: { tools, ...(offered.length > 0 ? bedrockToolChoice(stream) : {}) } }
         : {}),
   };
   return {
      url: `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(options.model)}/converse`,
      headers: bearer(options.token),
      body,
   };
}

function bedrockMessages(messages: Message[]): Array<{ role: string; content: Array<Record<string, unknown>> }> {
   const out: Array<{ role: string; content: Array<Record<string, unknown>> }> = [];
   for (const message of messages) {
      const data = message.toJSON();
      const content: Array<Record<string, unknown>> = [];
      for (const block of data.content) {
         if ('text' in block && typeof block.text === 'string' && block.text.trim() !== '') {
            content.push({ text: block.text });
         }
         if ('toolUse' in block && block.toolUse) {
            content.push({
               toolUse: {
                  toolUseId: block.toolUse.toolUseId,
                  name: block.toolUse.name,
                  input: asObject(block.toolUse.input),
               },
            });
         }
         if ('toolResult' in block && block.toolResult) {
            const images = imagesOf(block.toolResult.content);
            const text = toolResultText(block.toolResult.content, images.length > 0);
            content.push({
               toolResult: {
                  toolUseId: block.toolResult.toolUseId,
                  content: [
                     ...(text === '' ? [] : [{ text }]),
                     ...images.map((image) => ({ image: { format: image.format, source: { bytes: image.bytes } } })),
                  ],
                  status: block.toolResult.status === 'error' ? 'error' : 'success',
               },
            });
         }
         const image = imageOf(block);
         if (image) content.push({ image: { format: image.format, source: { bytes: image.bytes } } });
      }
      if (content.length === 0) continue;
      const role = data.role === 'assistant' ? 'assistant' : 'user';
      const last = out.at(-1);
      if (last && last.role === role) last.content.push(...content);
      else out.push({ role, content });
   }
   return out;
}

/** Every tool the conversation called, in order, once each. */
function historyToolNames(messages: Message[]): string[] {
   const names = new Set<string>();
   for (const message of messages) {
      for (const block of message.toJSON().content) {
         if ('toolUse' in block && block.toolUse && block.toolUse.name) names.add(block.toolUse.name);
      }
   }
   return [...names];
}

function bedrockToolChoice(stream?: StreamOptions): Record<string, unknown> {
   const choice = stream?.toolChoice;
   if (!choice) return {};
   if ('any' in choice) return { toolChoice: { any: {} } };
   if ('tool' in choice) return { toolChoice: { tool: { name: choice.tool.name } } };
   return { toolChoice: { auto: {} } };
}

function geminiContents(messages: Message[]): Array<{ role: string; parts: Record<string, unknown>[] }> {
   const names = toolNames(messages);
   const contents: Array<{ role: string; parts: Record<string, unknown>[] }> = [];
   for (const message of messages) {
      const data = message.toJSON();
      const parts: Record<string, unknown>[] = [];
      for (const block of data.content) {
         if ('text' in block && typeof block.text === 'string' && block.text !== '') {
            parts.push({ text: block.text });
            continue;
         }
         if ('toolUse' in block && block.toolUse) {
            const use = block.toolUse;
            const call: Record<string, unknown> = {
               name: use.name,
               args: asObject(use.input),
            };
            if (use.toolUseId) call.id = use.toolUseId;
            // Gemini's signature belongs to the Part, not to FunctionCall.
            parts.push({ functionCall: call, ...(use.reasoningSignature ? { thoughtSignature: use.reasoningSignature } : {}) });
            continue;
         }
         if ('toolResult' in block && block.toolResult) {
            const result = block.toolResult;
            parts.push({
               functionResponse: {
                  name: names.get(result.toolUseId) ?? result.toolUseId,
                  id: result.toolUseId,
                  response: { result: toolResultText(result.content) },
               },
            });
         }
      }
      if (parts.length === 0) continue;
      const last = contents.at(-1);
      const role = data.role === 'assistant' ? 'model' : 'user';
      if (last && last.role === role) last.parts.push(...parts);
      else contents.push({ role, parts });
   }
   return contents;
}

function openAiMessages(
   messages: Message[],
   system?: StreamOptions['systemPrompt']
): Array<Record<string, unknown>> {
   const out: Array<Record<string, unknown>> = [];
   const systemPrompt = systemText(system);
   if (systemPrompt) out.push({ role: 'system', content: systemPrompt });
   for (const message of messages) {
      const data = message.toJSON();
      const texts: string[] = [];
      const toolCalls: Array<Record<string, unknown>> = [];
      for (const block of data.content) {
         if ('text' in block && typeof block.text === 'string' && block.text !== '') texts.push(block.text);
         if ('toolUse' in block && block.toolUse) {
            toolCalls.push({
               id: block.toolUse.toolUseId,
               type: 'function',
               function: { name: block.toolUse.name, arguments: JSON.stringify(block.toolUse.input ?? {}) },
            });
         }
         if ('toolResult' in block && block.toolResult) {
            out.push({
               role: 'tool',
               tool_call_id: block.toolResult.toolUseId,
               content: toolResultText(block.toolResult.content),
            });
         }
      }
      if (texts.length === 0 && toolCalls.length === 0) continue;
      if (data.role === 'assistant' || toolCalls.length > 0) {
         out.push({
            role: 'assistant',
            ...(texts.length > 0 ? { content: texts.join('\n') } : { content: null }),
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
         });
      } else {
         out.push({ role: 'user', content: texts.join('\n') });
      }
   }
   return out;
}

/**
 * The conversation as Responses API input items: a message per turn's text,
 * then its tool calls; a tool's result is its own item, matched by call id.
 */
function responsesInput(messages: Message[]): Array<Record<string, unknown>> {
   const out: Array<Record<string, unknown>> = [];
   for (const message of messages) {
      const data = message.toJSON();
      const role = data.role === 'assistant' ? 'assistant' : 'user';
      const texts: string[] = [];
      const calls: Array<Record<string, unknown>> = [];
      const results: Array<Record<string, unknown>> = [];
      for (const block of data.content) {
         if ('text' in block && typeof block.text === 'string' && block.text !== '') texts.push(block.text);
         if ('toolUse' in block && block.toolUse) {
            calls.push({
               type: 'function_call',
               call_id: block.toolUse.toolUseId,
               name: block.toolUse.name,
               arguments: JSON.stringify(block.toolUse.input ?? {}),
            });
         }
         if ('toolResult' in block && block.toolResult) {
            results.push({
               type: 'function_call_output',
               call_id: block.toolResult.toolUseId,
               output: toolResultText(block.toolResult.content),
            });
         }
      }
      if (texts.length > 0) out.push({ role, content: texts.join('\n') });
      out.push(...calls, ...results);
   }
   return out;
}

function anthropicMessages(messages: Message[]): Array<{ role: string; content: Array<Record<string, unknown>> }> {
   const out: Array<{ role: string; content: Array<Record<string, unknown>> }> = [];
   for (const message of messages) {
      const data = message.toJSON();
      const content: Array<Record<string, unknown>> = [];
      for (const block of data.content) {
         if ('text' in block && typeof block.text === 'string' && block.text.trim() !== '') {
            content.push({ type: 'text', text: block.text });
         }
         if ('toolUse' in block && block.toolUse) {
            content.push({
               type: 'tool_use',
               id: block.toolUse.toolUseId,
               name: block.toolUse.name,
               input: asObject(block.toolUse.input),
            });
         }
         if ('toolResult' in block && block.toolResult) {
            const images = imagesOf(block.toolResult.content);
            const text = toolResultText(block.toolResult.content, images.length > 0);
            content.push({
               type: 'tool_result',
               tool_use_id: block.toolResult.toolUseId,
               content:
                  images.length === 0
                     ? text
                     : [...(text === '' ? [] : [{ type: 'text', text }]), ...images.map(anthropicImage)],
               ...(block.toolResult.status === 'error' ? { is_error: true } : {}),
            });
         }
         const image = imageOf(block);
         if (image) content.push(anthropicImage(image));
      }
      if (content.length === 0) continue;
      const role = data.role === 'assistant' ? 'assistant' : 'user';
      const last = out.at(-1);
      if (last && last.role === role) {
         last.content.push(...content);
      } else {
         out.push({ role, content });
      }
   }
   return out;
}

interface InlineImage {
   format: string;
   /** Base64, as Strands serializes image bytes. */
   bytes: string;
}

const IMAGE_FORMATS: Record<string, string> = { png: 'png', jpeg: 'jpeg', jpg: 'jpeg', gif: 'gif', webp: 'webp' };

/** An image block carried inline. A URL or S3 image is left out: neither API here fetches one for us. */
function imageOf(block: unknown): InlineImage | null {
   const image = asRecord(asRecord(block)?.image);
   const format = IMAGE_FORMATS[String(image?.format ?? '').toLowerCase()];
   const bytes = asRecord(image?.source)?.bytes;
   if (!format || typeof bytes !== 'string' || bytes === '') return null;
   return { format, bytes };
}

function imagesOf(content: unknown): InlineImage[] {
   if (!Array.isArray(content)) return [];
   return content.map(imageOf).filter((image): image is InlineImage => image !== null);
}

function anthropicImage(image: InlineImage): Record<string, unknown> {
   return { type: 'image', source: { type: 'base64', media_type: `image/${image.format}`, data: image.bytes } };
}

function geminiTools(specs: ToolSpec[] | undefined): Array<{ functionDeclarations: Record<string, unknown>[] }> | null {
   if (!specs || specs.length === 0) return null;
   return [
      {
         functionDeclarations: specs.map((spec) => ({
            name: spec.name,
            description: spec.description,
            parameters: geminiParameters(spec.inputSchema),
         })),
      },
   ];
}

function geminiParameters(schema: unknown): Record<string, unknown> {
   if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
      return { type: 'OBJECT', properties: {} };
   }
   const copy = { ...(schema as Record<string, unknown>) };
   if (typeof copy.type === 'string') copy.type = copy.type.toUpperCase();
   return copy;
}

function geminiToolConfig(stream?: StreamOptions): Record<string, unknown> {
   const choice = stream?.toolChoice;
   if (!choice) return {};
   if ('any' in choice) return { toolConfig: { functionCallingConfig: { mode: 'ANY' } } };
   if ('tool' in choice) {
      return { toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [choice.tool.name] } } };
   }
   return { toolConfig: { functionCallingConfig: { mode: 'AUTO' } } };
}

function openAiToolChoice(stream?: StreamOptions): Record<string, unknown> {
   const choice = stream?.toolChoice;
   if (!choice) return {};
   if ('any' in choice) return { tool_choice: 'required' };
   if ('tool' in choice) return { tool_choice: { type: 'function', function: { name: choice.tool.name } } };
   return { tool_choice: 'auto' };
}

function responsesToolChoice(stream?: StreamOptions): Record<string, unknown> {
   const choice = stream?.toolChoice;
   if (!choice) return {};
   if ('any' in choice) return { tool_choice: 'required' };
   if ('tool' in choice) return { tool_choice: { type: 'function', name: choice.tool.name } };
   return { tool_choice: 'auto' };
}

function anthropicToolChoice(stream?: StreamOptions): Record<string, unknown> {
   const choice = stream?.toolChoice;
   if (!choice) return {};
   if ('any' in choice) return { tool_choice: { type: 'any' } };
   if ('tool' in choice) return { tool_choice: { type: 'tool', name: choice.tool.name } };
   return { tool_choice: { type: 'auto' } };
}

function readGemini(body: unknown): ProviderReply {
   const root = asRecord(body);
   const usage = asRecord(root?.usageMetadata);
   const candidate = firstRecord(root?.candidates);
   const finish = text(asRecord(candidate)?.finishReason);
   const parts = arrayOf(asRecord(asRecord(candidate)?.content)?.parts);
   const tools: ProviderReply['tools'] = [];
   const texts: string[] = [];
   for (const part of parts) {
      const textPart = text(part.text);
      if (textPart && part.thought !== true) texts.push(textPart);
      const call = asRecord(part.functionCall);
      if (!call) continue;
      const name = text(call.name);
      if (!name) continue;
      tools.push({
         id: text(call.id) ?? `call_${tools.length + 1}`,
         name,
         input: asObject(call.args),
         ...(typeof part.thoughtSignature === 'string' && part.thoughtSignature ? { reasoningSignature: part.thoughtSignature } : {}),
      });
   }
   return {
      text: texts.join(''),
      tools,
      usage: {
         inputTokens: number(usage?.promptTokenCount),
         outputTokens: number(usage?.candidatesTokenCount) + number(usage?.thoughtsTokenCount),
         ...(number(usage?.cachedContentTokenCount) > 0
            ? { cacheReadInputTokens: number(usage?.cachedContentTokenCount) }
            : {}),
      },
      blocked: finish === 'SAFETY' || finish === 'BLOCKLIST' || finish === 'PROHIBITED_CONTENT',
      truncated: finish === 'MAX_TOKENS',
   };
}

function readOpenAi(body: unknown): ProviderReply {
   const root = asRecord(body);
   const usage = asRecord(root?.usage);
   const choice = asRecord(firstRecord(root?.choices));
   const message = asRecord(choice?.message);
   const tools: ProviderReply['tools'] = [];
   for (const call of arrayOf(message?.tool_calls)) {
      const fn = asRecord(call.function);
      const name = text(fn?.name);
      if (!name) continue;
      tools.push({
         id: text(call.id) ?? `call_${tools.length + 1}`,
         name,
         input: parseJsonObject(text(fn?.arguments) ?? '{}'),
      });
   }
   return {
      text: text(message?.content) ?? '',
      tools,
      usage: {
         inputTokens: number(usage?.prompt_tokens),
         outputTokens: number(usage?.completion_tokens),
         ...(number(asRecord(usage?.prompt_tokens_details)?.cached_tokens) > 0
            ? { cacheReadInputTokens: number(asRecord(usage?.prompt_tokens_details)?.cached_tokens) }
            : {}),
      },
      blocked: false,
      truncated: text(choice?.finish_reason) === 'length',
   };
}

function readOpenAiResponses(body: unknown): ProviderReply {
   const root = asRecord(body);
   const usage = asRecord(root?.usage);
   const tools: ProviderReply['tools'] = [];
   const texts: string[] = [];
   let refused = false;
   for (const item of arrayOf(root?.output)) {
      const type = text(item.type);
      if (type === 'message') {
         for (const part of arrayOf(item.content)) {
            if (text(part.type) === 'output_text') {
               const value = text(part.text);
               if (value) texts.push(value);
            }
            if (text(part.type) === 'refusal') refused = true;
         }
      }
      if (type === 'function_call') {
         const name = text(item.name);
         if (!name) continue;
         tools.push({
            id: text(item.call_id) ?? text(item.id) ?? `call_${tools.length + 1}`,
            name,
            input: parseJsonObject(text(item.arguments) ?? '{}'),
         });
      }
   }
   const incomplete = text(asRecord(root?.incomplete_details)?.reason);
   const cached = number(asRecord(usage?.input_tokens_details)?.cached_tokens);
   return {
      text: texts.join(''),
      tools,
      usage: {
         inputTokens: number(usage?.input_tokens),
         outputTokens: number(usage?.output_tokens),
         ...(cached > 0 ? { cacheReadInputTokens: cached } : {}),
      },
      blocked: (refused && texts.length === 0 && tools.length === 0) || incomplete === 'content_filter',
      truncated: incomplete === 'max_output_tokens',
   };
}

function readAnthropic(body: unknown): ProviderReply {
   const root = asRecord(body);
   const usage = asRecord(root?.usage);
   const tools: ProviderReply['tools'] = [];
   const texts: string[] = [];
   for (const block of arrayOf(root?.content)) {
      if (text(block.type) === 'text') {
         const value = text(block.text);
         if (value) texts.push(value);
      }
      if (text(block.type) === 'tool_use') {
         const name = text(block.name);
         if (!name) continue;
         tools.push({
            id: text(block.id) ?? `call_${tools.length + 1}`,
            name,
            input: asObject(block.input),
         });
      }
   }
   return {
      text: texts.join(''),
      tools,
      usage: {
         inputTokens: number(usage?.input_tokens),
         outputTokens: number(usage?.output_tokens),
         ...(number(usage?.cache_read_input_tokens) > 0
            ? { cacheReadInputTokens: number(usage?.cache_read_input_tokens) }
            : {}),
         ...(number(usage?.cache_creation_input_tokens) > 0
            ? { cacheWriteInputTokens: number(usage?.cache_creation_input_tokens) }
            : {}),
      },
      blocked: text(root?.stop_reason) === 'refusal',
      truncated: text(root?.stop_reason) === 'max_tokens',
   };
}

function readBedrock(body: unknown): ProviderReply {
   const root = asRecord(body);
   const usage = asRecord(root?.usage);
   const message = asRecord(asRecord(root?.output)?.message);
   const tools: ProviderReply['tools'] = [];
   const texts: string[] = [];
   for (const block of arrayOf(message?.content)) {
      const value = text(block.text);
      if (value) texts.push(value);
      const use = asRecord(block.toolUse);
      const name = text(use?.name);
      if (!use || !name) continue;
      tools.push({
         id: text(use.toolUseId) ?? `call_${tools.length + 1}`,
         name,
         input: asObject(use.input),
      });
   }
   const stop = text(root?.stopReason);
   return {
      text: texts.join(''),
      tools,
      usage: {
         inputTokens: number(usage?.inputTokens),
         outputTokens: number(usage?.outputTokens),
         ...(number(usage?.cacheReadInputTokens) > 0
            ? { cacheReadInputTokens: number(usage?.cacheReadInputTokens) }
            : {}),
         ...(number(usage?.cacheWriteInputTokens) > 0
            ? { cacheWriteInputTokens: number(usage?.cacheWriteInputTokens) }
            : {}),
      },
      blocked: stop === 'guardrail_intervened' || stop === 'content_filtered',
      truncated: stop === 'max_tokens',
   };
}

async function* emitReply(reply: ProviderReply): AsyncIterable<ModelStreamEvent> {
   yield new ModelMessageStartEvent({ type: 'modelMessageStartEvent', role: 'assistant' });
   if (reply.text !== '') {
      yield new ModelContentBlockStartEvent({ type: 'modelContentBlockStartEvent' });
      for (const piece of reply.text.split(/(?<= )/)) {
         if (piece === '') continue;
         yield new ModelContentBlockDeltaEvent({
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: piece },
         });
      }
      yield new ModelContentBlockStopEvent({ type: 'modelContentBlockStopEvent' });
   }
   for (const tool of reply.tools) {
      yield new ModelContentBlockStartEvent({
         type: 'modelContentBlockStartEvent',
         start: {
            type: 'toolUseStart', name: tool.name, toolUseId: tool.id,
            ...(tool.reasoningSignature ? { reasoningSignature: tool.reasoningSignature } : {}),
         },
      });
      yield new ModelContentBlockDeltaEvent({
         type: 'modelContentBlockDeltaEvent',
         delta: { type: 'toolUseInputDelta', input: JSON.stringify(tool.input) },
      });
      yield new ModelContentBlockStopEvent({ type: 'modelContentBlockStopEvent' });
   }
   // A reply cut at its output ceiling says so. Strands turns `maxTokens`
   // into a MaxTokensError rather than running a tool call whose input was
   // cut off mid-argument, or taking half an answer as the whole one.
   yield new ModelMessageStopEvent({
      type: 'modelMessageStopEvent',
      stopReason: reply.truncated ? 'maxTokens' : reply.tools.length > 0 ? 'toolUse' : 'endTurn',
   });
   yield new ModelMetadataEvent({
      type: 'modelMetadataEvent',
      usage: {
         inputTokens: reply.usage.inputTokens,
         outputTokens: reply.usage.outputTokens,
         totalTokens: reply.usage.inputTokens + reply.usage.outputTokens,
         ...(reply.usage.cacheReadInputTokens
            ? { cacheReadInputTokens: reply.usage.cacheReadInputTokens }
            : {}),
         ...(reply.usage.cacheWriteInputTokens
            ? { cacheWriteInputTokens: reply.usage.cacheWriteInputTokens }
            : {}),
      },
   });
}

function systemText(prompt: StreamOptions['systemPrompt']): string | null {
   if (typeof prompt === 'string') {
      const trimmed = prompt.trim();
      return trimmed === '' ? null : trimmed;
   }
   if (!Array.isArray(prompt)) return null;
   const texts = prompt
      .map((block) => {
         if (typeof block === 'string') return block;
         if (block && typeof block === 'object' && 'text' in block && typeof block.text === 'string') return block.text;
         return '';
      })
      .filter((piece) => piece !== '');
   return texts.length === 0 ? null : texts.join('\n');
}

function toolNames(messages: Message[]): Map<string, string> {
   const names = new Map<string, string>();
   for (const message of messages) {
      for (const block of message.toJSON().content) {
         if (!('toolUse' in block) || !block.toolUse) continue;
         names.set(block.toolUse.toolUseId, block.toolUse.name);
      }
   }
   return names;
}

/**
 * A tool result's text. Never blank unless an image carries the result:
 * Bedrock and Anthropic refuse an empty text block, and a command that
 * printed nothing is still an answer.
 */
function toolResultText(content: unknown, hasImage = false): string {
   const parts: string[] = [];
   if (!Array.isArray(content)) {
      if (content != null) parts.push(JSON.stringify(content));
   } else {
      for (const item of content) {
         if (!item || typeof item !== 'object') continue;
         const row = item as Record<string, unknown>;
         if (typeof row.text === 'string') parts.push(row.text);
         else if ('json' in row) parts.push(JSON.stringify(row.json));
      }
   }
   const text = parts.join('\n');
   if (text.trim() !== '') return text;
   return hasImage ? '' : EMPTY_RESULT;
}

function providerMessage(body: unknown): string | null {
   const root = asRecord(body);
   const error = asRecord(root?.error);
   // Some OpenAI-compatible servers answer `{"error": "<sentence>"}`.
   const message = text(error?.message) ?? text(root?.message) ?? text(root?.error);
   if (!message) return null;
   return message.length > 300 ? `${message.slice(0, 300)}…` : message;
}

function asRecord(value: unknown): Record<string, unknown> | null {
   return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function firstRecord(value: unknown): Record<string, unknown> | null {
   if (!Array.isArray(value) || value.length === 0) return null;
   return asRecord(value[0]);
}

function arrayOf(value: unknown): Record<string, unknown>[] {
   if (!Array.isArray(value)) return [];
   return value.filter((row): row is Record<string, unknown> => row !== null && typeof row === 'object' && !Array.isArray(row));
}

function text(value: unknown): string | null {
   return typeof value === 'string' && value !== '' ? value : null;
}

function number(value: unknown): number {
   return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function asObject(value: unknown): Record<string, unknown> {
   return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseJsonObject(raw: string): Record<string, unknown> {
   try {
      return asObject(JSON.parse(raw));
   } catch {
      return {};
   }
}
