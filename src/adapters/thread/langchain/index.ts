/**
 * LangChain adapter for Zeitlich.
 *
 * Provides a unified adapter that bundles thread management and model
 * invocation using LangChain's StoredMessage format.
 *
 * @example
 * ```typescript
 * import {
 *   createLangChainAdapter,
 *   createLangChainThreadManager,
 * } from 'zeitlich/adapters/thread/langchain';
 *
 * const adapter = createLangChainAdapter({ redis, model });
 * ```
 */

// Adapter identity (wire format — matches Temporal activity-name prefix)
export { ADAPTER_ID, type AdapterId } from './adapter-id.ts';

// Adapter (primary API)
export {
  createLangChainAdapter,
  type LangChainAdapter,
  type LangChainAdapterConfig,
  type LangChainThreadOps,
  type LangChainToolResponse,
} from './activities.ts';

// Thread manager
export {
  createLangChainThreadManager,
  type LangChainThreadManager,
  type LangChainThreadManagerConfig,
  type LangChainContent,
  type LangChainInvocationPayload,
  type LangChainThreadManagerHooks,
  type StoredMessage,
  storedMessageId,
} from './thread-manager.ts';

// Model invoker (for advanced use — prefer adapter.createModelInvoker)
export {
  createLangChainModelInvoker,
  invokeLangChainModel,
  type LangChainChatModel,
  type LangChainModelInvokerConfig,
} from './model-invoker.ts';

// Hooks / utilities
export { appendCachePoint } from './hooks.ts';
