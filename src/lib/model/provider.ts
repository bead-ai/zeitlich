import { ADAPTER_ID as ANTHROPIC_ADAPTER_ID } from '../../adapters/thread/anthropic/adapter-id.ts';
import { ADAPTER_ID as GOOGLE_GENAI_ADAPTER_ID } from '../../adapters/thread/google-genai/adapter-id.ts';
import { ADAPTER_ID as OPENAI_ADAPTER_ID } from '../../adapters/thread/openai/adapter-id.ts';
import type { ModelProviderType } from './settings.ts';

const PROVIDER_BY_ADAPTER_ID: ReadonlyMap<string, ModelProviderType> = new Map([
  [ANTHROPIC_ADAPTER_ID, 'anthropic'],
  [OPENAI_ADAPTER_ID, 'openai'],
  [GOOGLE_GENAI_ADAPTER_ID, 'google'],
]);

/** The provider a thread written by `adapterId` must be read back on. */
export function modelProviderForAdapter(
  adapterId: string,
): ModelProviderType | undefined {
  return PROVIDER_BY_ADAPTER_ID.get(adapterId);
}

/**
 * The scope an agent's `runAgent` activity is registered under on `provider`.
 * Thread-op names already carry the adapter id, but `runAgent` names come
 * from the scope alone. The prefix is wire format, recorded in the history of
 * every workflow that scheduled one, so workflow and worker must both derive
 * it here.
 */
export function runAgentScope(
  provider: ModelProviderType,
  scope: string,
): string {
  return `${provider}${scope.charAt(0).toUpperCase()}${scope.slice(1)}`;
}
