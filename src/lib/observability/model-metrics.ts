import {
  countIntegrationCall,
  type IntegrationOutcome,
  type IntegrationSource,
  metrics,
} from '../../shared/metrics.ts';

import type { ModelInvokerConfig } from '../model/types.ts';
import type { TokenUsage } from '../types.ts';
import { contextTokens } from '../usage.ts';

/**
 * Time only the provider invocation, including its stream, excluding thread
 * reads, cache preparation and persistence. Each provider calls finish at its
 * existing outcome boundary, including responses that arrive but are refused.
 */
export function startModelCall(
  source: IntegrationSource,
  config: Pick<ModelInvokerConfig, 'agentName' | 'observability'>,
  requestedModel: string,
) {
  const started = performance.now();
  let finished = false;
  return (
    outcome: IntegrationOutcome | 'cancelled',
    usage?: TokenUsage,
    servedModel = requestedModel,
  ) => {
    if (finished) return;
    finished = true;
    if (outcome !== 'cancelled') countIntegrationCall(source, outcome);
    const tags = {
      agent: config.agentName,
      model: servedModel,
      release:
        process.env.ZEITLICH_RELEASE ?? process.env.DD_VERSION ?? 'unknown',
      session_release: config.observability?.sessionRelease ?? 'unknown',
      agent_relation: config.observability?.relation ?? 'unknown',
      agent_kind: config.observability?.agentKind ?? 'unknown',
      outcome,
    };
    const { outcome: _outcome, ...dimensions } = tags;
    metrics.increment('agent.llm.calls', tags);
    if (outcome !== 'cancelled') {
      // A zero for a successful call preserves the exact same groups in the
      // numerator and denominator, even when an agent has never failed.
      metrics.sumAndCount(
        'agent.llm.call_errors',
        outcome === 'ok' ? 0 : 1,
        dimensions,
      );
    }
    metrics.distribution(
      'agent.llm.duration_ms',
      performance.now() - started,
      tags,
    );
    if (
      !usage ||
      !Object.values(usage).some((value) => typeof value === 'number')
    )
      return;
    for (const [key, kind] of [
      ['inputTokens', 'input'],
      ['outputTokens', 'output'],
      ['cachedReadTokens', 'cached_read'],
      ['cachedWriteTokens', 'cached_write'],
      ['reasonTokens', 'reasoning'],
    ] as const) {
      const value = usage[key] ?? 0;
      if (value >= 0) {
        // Sums are used for traffic/share queries; percentiles use
        // the separate per-session distributions. Reasoning is inside output.
        metrics.sumAndCount('agent.llm.tokens', value, { ...tags, kind });
      }
    }
    // The thread's length as this call sent it, unlike the token counts,
    // whose sums add every call's prompt again.
    const context = contextTokens(usage);
    if (context > 0) {
      metrics.distribution('agent.llm.context_tokens', context, dimensions);
    }
  };
}
