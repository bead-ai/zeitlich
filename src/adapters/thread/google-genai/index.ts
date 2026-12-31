/**
 * Google GenAI adapter for Zeitlich.
 *
 * Provides a unified adapter that bundles thread management and model
 * invocation using the `@google/genai` SDK (Gemini).
 *
 * @example
 * ```typescript
 * import {
 *   createGoogleGenAiAdapter,
 *   createGoogleGenAiThreadManager,
 * } from 'zeitlich/adapters/thread/google-genai';
 * import { GoogleGenAI } from '@google/genai';
 *
 * const client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
 * const adapter = createGoogleGenAiAdapter({ redis, client, model: 'gemini-2.5-flash' });
 * ```
 */

// Adapter (primary API)
export {
  createGoogleGenAiAdapter,
  type GoogleGenAiAdapter,
  type GoogleGenAiAdapterConfig,
  type GoogleGenAiThreadOps,
  type GoogleGenAiToolResponse,
} from './activities.ts';
// Adapter identity (wire format — matches Temporal activity-name prefix)
export { ADAPTER_ID, type AdapterId } from './adapter-id.ts';
// Model invoker (for advanced use — prefer adapter.createModelInvoker)
export {
  createGoogleGenAiModelInvoker,
  type GoogleGenAiModelInvokerConfig,
  invokeGoogleGenAiModel,
} from './model-invoker.ts';
export { geminiThinkingLevel } from './thinking-level.ts';
// Thread manager
export {
  createGoogleGenAiThreadManager,
  elideInlineDataParts,
  type GoogleGenAiContent,
  type GoogleGenAiInvocationPayload,
  type GoogleGenAiThreadManager,
  type GoogleGenAiThreadManagerConfig,
  type StoredContent,
} from './thread-manager.ts';
export {
  googleGenAITranscriptReader,
  readGoogleGenAiTranscript,
} from './transcript.ts';
