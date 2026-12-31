/**
 * Anthropic adapter for Zeitlich.
 *
 * Provides a unified adapter that bundles thread management and model
 * invocation, over either of Claude's managed routes — Amazon Bedrock or
 * Google Vertex AI — selected by the `ANTHROPIC_PROVIDER` env var.
 *
 * @example
 * ```typescript
 * import {
 *   createAnthropicAdapter,
 *   createAnthropicClient,
 *   resolveAnthropicProvider,
 * } from 'zeitlich/adapters/thread/anthropic';
 *
 * const provider = resolveAnthropicProvider();
 * const adapter = createAnthropicAdapter({
 *   redis,
 *   client: createAnthropicClient({ provider }),
 *   provider,
 *   model: {
 *     bedrock: 'global.anthropic.claude-sonnet-4-6',
 *     vertex: 'claude-sonnet-4-6@20260115',
 *   },
 * });
 * ```
 */

// Adapter (primary API)
export {
  type AnthropicAdapter,
  type AnthropicAdapterConfig,
  type AnthropicThreadOps,
  type AnthropicToolResponse,
  createAnthropicAdapter,
} from './activities.ts';
// Adapter identity (wire format — matches Temporal activity-name prefix)
export { ADAPTER_ID, type AdapterId } from './adapter-id.ts';
// Provider selection (client construction + model-id resolution)
export {
  ANTHROPIC_PROVIDER_ENV_VAR,
  ANTHROPIC_PROVIDERS,
  type AnthropicBedrockClientConfig,
  type AnthropicBedrockMantleClientConfig,
  type AnthropicClientConfig,
  type AnthropicMessagesClient,
  type AnthropicModelSpec,
  type AnthropicProvider,
  type AnthropicApiClientConfig,
  type AnthropicVertexClientConfig,
  createAnthropicClient,
  DEFAULT_ANTHROPIC_PROVIDER,
  resolveAnthropicModel,
  resolveAnthropicProvider,
} from './client.ts';
export {
  type AnthropicContextManagement,
  type AnthropicModelInvokerConfig,
  type AnthropicRequest,
  createAnthropicModelInvoker,
  invokeAnthropicModel,
} from './model-invoker.ts';
// Prompt caching helpers
export {
  type AnthropicPromptCacheConfig,
  type AnthropicPromptCacheOptions,
  addPromptCacheControl,
  resolvePromptCacheOptions,
} from './prompt-cache.ts';
// Route chain: the order a thread's first call tries Claude's routes in
export {
  ANTHROPIC_ROUTE_CHAIN_MAX_ATTEMPTS,
  type AnthropicPrimaryRoute,
  BEDROCK_FALLBACK_THRESHOLDS,
  BEDROCK_ROUTE,
  MANTLE_FALLBACK_THRESHOLDS,
  RUN_AGENT_WITH_BEDROCK_FALLBACK_MAX_ATTEMPTS,
  RUN_AGENT_WITH_MANTLE_FALLBACK_MAX_ATTEMPTS,
  VERTEX_ROUTE,
} from './route-chain.ts';
export {
  type AnthropicFallbackInvokerConfig,
  type AnthropicRoute,
  type AnthropicRoutedSidecarInvokerConfig,
  type AnthropicRouteResolver,
  createAnthropicFallbackInvoker,
  createAnthropicRoutedSidecarInvoker,
} from './route-fallback.ts';
// The sidecar: the agent's thread with one question appended, on a cheap model
export {
  type AnthropicSidecarInvokerConfig,
  anthropicAssistantMessageIds,
  countTurns,
  createAnthropicSidecarInvoker,
  cutThroughTurn,
  DEFAULT_SIDECAR_MAX_TOKENS,
  fromLatestCompaction,
} from './sidecar.ts';
// The stored envelope a streamed thread message stands for
export { storedMessageFromStream } from './stream-message.ts';
// One-shot completions outside a thread, for the inspection tools
export {
  type AnthropicTextModelConfig,
  createAnthropicTextModel,
} from './text-model.ts';
// Thread manager
export {
  type AnthropicContent,
  type AnthropicInvocationPayload,
  type AnthropicSystemContent,
  type AnthropicThreadManager,
  type AnthropicThreadManagerConfig,
  type AnthropicThreadManagerHooks,
  createAnthropicThreadManager,
  type StoredMessage,
} from './thread-manager.ts';
export {
  anthropicTranscriptReader,
  readAnthropicTranscript,
} from './transcript.ts';
