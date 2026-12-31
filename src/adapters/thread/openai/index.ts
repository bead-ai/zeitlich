/**
 * OpenAI adapter for Zeitlich: thread storage, and model invocation through
 * the `openai` SDK's Responses API over the two AWS routes that serve it
 * (`bedrock-mantle` and `bedrock`).
 *
 * @example
 * ```typescript
 * import {
 *   createOpenAiAdapter,
 *   createOpenAiClient,
 *   createOpenAiModelInvoker,
 * } from 'zeitlich/adapters/thread/openai';
 *
 * const adapter = createOpenAiAdapter({ redis });
 * const invoker = createOpenAiModelInvoker({
 *   redis,
 *   client: createOpenAiClient({ provider: 'bedrock-mantle', awsRegion: 'us-east-1' }),
 *   provider: 'bedrock-mantle',
 *   model: { 'bedrock-mantle': 'openai.gpt-6-astra' },
 * });
 * ```
 */

// Adapter (primary API)
export {
  createOpenAiAdapter,
  type OpenAiAdapter,
  type OpenAiAdapterConfig,
  type OpenAiThreadOps,
  type OpenAiToolResponse,
} from './activities.ts';
// Adapter identity (wire format — matches Temporal activity-name prefix)
export { ADAPTER_ID, type AdapterId } from './adapter-id.ts';
// Client and route resolution
export {
  createOpenAiClient,
  DEFAULT_OPENAI_PROVIDER,
  MANTLE_REGION,
  OPENAI_PROVIDER_ENV_VAR,
  OPENAI_PROVIDERS,
  type OpenAiApiClientConfig,
  type OpenAiAwsClientConfig,
  type OpenAiClientConfig,
  type OpenAiModelSpec,
  type OpenAiProvider,
  type OpenAiResponsesClient,
  resolveOpenAiModel,
  resolveOpenAiProvider,
} from './client.ts';
// Model invoker (for advanced use — prefer adapter.createModelInvoker)
export {
  createOpenAiModelInvoker,
  type OpenAiModelInvokerConfig,
  type OpenAiPromptCacheConfig,
  type OpenAiRequest,
} from './model-invoker.ts';
// Thread manager
export {
  createOpenAiThreadManager,
  type OpenAiContent,
  type OpenAiInvocationPayload,
  type OpenAiSystemContent,
  type OpenAiThreadManager,
  type OpenAiThreadManagerConfig,
  type OpenAiThreadManagerHooks,
  type StoredItem,
  storedItemId,
} from './thread-manager.ts';
export { openaiTranscriptReader, readOpenAiTranscript } from './transcript.ts';
