import { temporalWorkflowRuntime } from './workflow.ts';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const temporal = vi.hoisted(() => ({
  info: {} as Record<string, unknown>,
  proxyActivities: vi.fn((_options: unknown) => ({ stub: true })),
  proxySinks: vi.fn(() => ({ metrics: {} })),
  upsertSearchAttributes: vi.fn(),
  isCancellation: vi.fn((error: unknown) => error === 'cancelled'),
  warn: vi.fn(),
}));

vi.mock('@temporalio/workflow', () => ({
  proxyActivities: temporal.proxyActivities,
  proxySinks: temporal.proxySinks,
  upsertSearchAttributes: temporal.upsertSearchAttributes,
  isCancellation: temporal.isCancellation,
  uuid4: () => '11111111-1111-4111-8111-111111111111',
  workflowInfo: () => temporal.info,
  log: { warn: temporal.warn },
}));

describe('temporal workflow runtime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps workflow info onto run info', () => {
    temporal.info = {
      workflowId: 'review',
      runId: 'review-run',
      workflowType: 'Review',
      namespace: 'default',
      parent: { workflowId: 'lead', runId: 'lead-run', namespace: 'default' },
      root: { workflowId: 'lead', runId: 'lead-run' },
      searchAttributes: { runGroup: ['lead-run'] },
    };

    expect(temporalWorkflowRuntime.runInfo()).toEqual({
      workflowId: 'review',
      runId: 'review-run',
      workflowType: 'Review',
      parent: { workflowId: 'lead', runId: 'lead-run', namespace: 'default' },
      root: { workflowId: 'lead', runId: 'lead-run' },
      attributes: { runGroup: ['lead-run'] },
    });
  });

  it('leaves parent and root out for a top-level run', () => {
    temporal.info = {
      workflowId: 'lead',
      runId: 'lead-run',
      workflowType: 'Lead',
      searchAttributes: {},
    };

    const info = temporalWorkflowRuntime.runInfo();

    expect('parent' in info).toBe(false);
    expect('root' in info).toBe(false);
  });

  it('hands step options, attributes and sinks to the SDK unchanged', () => {
    const options = {
      startToCloseTimeout: '30s',
      retry: { maximumAttempts: 3 },
    } as const;

    expect(temporalWorkflowRuntime.steps(options)).toEqual({ stub: true });
    temporalWorkflowRuntime.setAttributes({ agentStatus: ['FAILED'] });

    expect(temporal.proxyActivities).toHaveBeenCalledWith(options);
    expect(temporal.upsertSearchAttributes).toHaveBeenCalledWith({
      agentStatus: ['FAILED'],
    });
    expect(temporalWorkflowRuntime.sinks()).toEqual({ metrics: {} });
  });

  it('reads the SDK when called, so a partial mock is enough', () => {
    expect(temporalWorkflowRuntime.uuid4()).toBe(
      '11111111-1111-4111-8111-111111111111',
    );
    expect(temporalWorkflowRuntime.isCancellation('cancelled')).toBe(true);
    expect(temporalWorkflowRuntime.isCancellation(new Error('x'))).toBe(false);

    temporalWorkflowRuntime.log.warn('describe hook failed', { kind: 'tool' });

    expect(temporal.warn).toHaveBeenCalledWith('describe hook failed', {
      kind: 'tool',
    });
  });

  it('uses the global clock, which Temporal makes deterministic', () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    try {
      expect(temporalWorkflowRuntime.now()).toBe(1_800_000_000_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
