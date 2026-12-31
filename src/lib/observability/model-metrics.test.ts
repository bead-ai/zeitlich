import { beforeEach, describe, expect, it, vi } from 'vitest';

const { increment, sumAndCount, distribution, integration } = vi.hoisted(
  () => ({
    increment: vi.fn(),
    sumAndCount: vi.fn(),
    distribution: vi.fn(),
    integration: vi.fn(),
  }),
);
vi.mock('../../shared/metrics.ts', () => ({
  metrics: { increment, sumAndCount, distribution },
  countIntegrationCall: integration,
}));

import { startModelCall } from './model-metrics.ts';

const config = {
  agentName: 'Planner',
  threadId: 'private-thread',
  assistantMessageId: 'message',
  state: { tools: [] } as never,
  observability: {
    sessionRelease: 'original-release',
    relation: 'fork' as const,
    agentKind: 'plan',
  },
};

describe('provider-call measurement', () => {
  beforeEach(() => vi.clearAllMocks());

  it('keeps serving and originating releases distinct and records usage before persistence', () => {
    vi.stubEnv('DD_VERSION', 'serving-release');
    const finish = startModelCall('anthropic', config, 'bedrock:requested');
    finish(
      'ok',
      {
        inputTokens: 10,
        outputTokens: 4,
        cachedReadTokens: 80,
        reasonTokens: 2,
      },
      'bedrock:served',
    );
    const dimensions = {
      agent: 'Planner',
      model: 'bedrock:served',
      release: 'serving-release',
      session_release: 'original-release',
      agent_relation: 'fork',
      agent_kind: 'plan',
    };
    expect(integration).toHaveBeenCalledExactlyOnceWith('anthropic', 'ok');
    expect(distribution).toHaveBeenCalledWith(
      'agent.llm.duration_ms',
      expect.any(Number),
      { ...dimensions, outcome: 'ok' },
    );
    expect(sumAndCount).toHaveBeenCalledWith(
      'agent.llm.call_errors',
      0,
      dimensions,
    );
    // A zero cache-write sample preserves the denominator on models without writes.
    expect(sumAndCount).toHaveBeenCalledWith('agent.llm.tokens', 0, {
      ...dimensions,
      outcome: 'ok',
      kind: 'cached_write',
    });
    // The prompt the call sent: input plus cache reads, not output.
    expect(distribution).toHaveBeenCalledWith(
      'agent.llm.context_tokens',
      90,
      dimensions,
    );
    expect(JSON.stringify(increment.mock.calls)).not.toContain(
      'private-thread',
    );
    vi.unstubAllEnvs();
  });

  it('counts a failed provider attempt once even if a later activity retries it', () => {
    const finish = startModelCall('openai', config, 'openai:model');
    finish('operational');
    finish('ok');
    expect(integration).toHaveBeenCalledExactlyOnceWith(
      'openai',
      'operational',
    );
    expect(sumAndCount).toHaveBeenCalledExactlyOnceWith(
      'agent.llm.call_errors',
      1,
      expect.objectContaining({ agent: 'Planner' }),
    );
    expect(increment).toHaveBeenCalledTimes(1);
  });

  it('keeps caller cancellation out of the failure-rate denominator', () => {
    startModelCall('gemini', config, 'vertex:model')('cancelled');
    expect(integration).not.toHaveBeenCalled();
    expect(sumAndCount).not.toHaveBeenCalled();
    expect(increment).toHaveBeenCalledWith(
      'agent.llm.calls',
      expect.objectContaining({ outcome: 'cancelled' }),
    );
  });

  it('does not turn missing provider usage into zero-token observations', () => {
    startModelCall('openai', config, 'openai:model')('ok', {});
    expect(
      sumAndCount.mock.calls.filter(([name]) => name === 'agent.llm.tokens'),
    ).toEqual([]);
  });
});
