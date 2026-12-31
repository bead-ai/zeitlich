import type { FailureKind } from './errors/failure.ts';

export type MetricTags = Record<string, string>;

/**
 * Where zeitlich sends the metrics its activities emit. The shape is that of a
 * DogStatsD client, so `tracer.dogstatsd` from `dd-trace` can be passed as is.
 */
export interface MetricsClient {
  increment(stat: string, value: number, tags?: MetricTags): void;
  distribution(stat: string, value: number, tags?: MetricTags): void;
}

let client: MetricsClient | null = null;

/**
 * Sets the client for this process, or stops emitting when given `null`.
 * Nothing is emitted until one is set. Call it once when the worker starts.
 */
export function setMetricsClient(next: MetricsClient | null): void {
  client = next;
}

export const metrics = {
  increment: (name: string, tags?: MetricTags) =>
    client?.increment(name, 1, tags),

  /**
   * A histogram's `.sum` and `.count` as two counters, for values read only
   * as totals or rates. A histogram sends several series per tag combination.
   */
  sumAndCount: (name: string, value: number, tags?: MetricTags) => {
    client?.increment(`${name}.sum`, value, tags);
    client?.increment(`${name}.count`, 1, tags);
  },

  /** For values whose percentiles are queried. */
  distribution: (name: string, value: number, tags?: MetricTags) =>
    client?.distribution(name, value, tags),
};

/** A model provider, named as its failures' `source` is. */
export type IntegrationSource = 'anthropic' | 'gemini' | 'langchain' | 'openai';

export type IntegrationOutcome = FailureKind | 'defect' | 'ok';

const INTEGRATION_CALL_METRIC = 'zeitlich.integration.call';

/**
 * The denominator of a provider's failure rate: an operational failure that a
 * retry fixes reports nothing else.
 */
export function countIntegrationCall(
  source: IntegrationSource,
  outcome: IntegrationOutcome,
): void {
  metrics.increment(INTEGRATION_CALL_METRIC, { source, outcome });
}
