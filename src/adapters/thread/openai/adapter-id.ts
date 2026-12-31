/**
 * Public adapter identity for the OpenAI thread adapter.
 *
 * This value is wire format — it appears as the prefix for Temporal
 * activity names (e.g. `openaiCodingAgentInitializeThread`) and must
 * never change, since renaming it would orphan existing persisted
 * threads and break in-flight workflows.
 *
 * Re-exported from `zeitlich/adapters/thread/openai` so downstream
 * consumers can use the exact same literal the adapter uses internally,
 * typed as the narrow string literal `"openai"`.
 */
export const ADAPTER_ID = 'openai' as const;

/** Narrow string-literal type for {@link ADAPTER_ID}. */
export type AdapterId = typeof ADAPTER_ID;
