import { addAnalysisUsage, toAgentRunFacts } from './agent-run.ts';
import { toSessionUsage } from './usage.ts';

import { describe, expect, it } from 'vitest';

const EXECUTION = {
  execution: { workflowId: 'wf', runId: 'run' },
  workflowType: 'TestAgent',
  agentName: 'test-agent',
};

describe('agent-run execution', () => {
  it('names the execution the way the ledger does', () => {
    const facts = toAgentRunFacts({
      ...EXECUTION,
      parent: { workflowId: 'parent', runId: 'parent-run' },
      root: { workflowId: 'root', runId: 'root-run' },
      groupRunId: 'root-run',
      groupRelation: 'child',
      threadId: 'thread',
      threadMode: 'new',
      status: 'COMPLETED',
      usage: toSessionUsage({}, {}, 1),
      sandboxId: 'sandbox',
    });
    expect(facts).toMatchObject({
      ...EXECUTION,
      parent: { workflowId: 'parent', runId: 'parent-run' },
      root: { workflowId: 'root', runId: 'root-run' },
      groupRunId: 'root-run',
      groupRelation: 'child',
    });
    expect(facts).not.toHaveProperty('sandboxId');
  });
});

describe('agent-run observability facts', () => {
  it('keeps the first session release when aggregating sessions on different workers', () => {
    const exit = {
      ...EXECUTION,
      threadId: 'thread',
      threadMode: 'new' as const,
      status: 'COMPLETED' as const,
      usage: toSessionUsage(
        { model: { inputTokens: 10 } },
        { model: { inputTokens: 10 } },
        1,
      ),
      observability: {
        sessionRelease: 'release-a',
        relation: 'group-root' as const,
      },
    };
    const first = toAgentRunFacts(exit);
    const second = toAgentRunFacts(
      {
        ...exit,
        observability: { sessionRelease: 'release-b', relation: 'fork' },
      },
      first,
    );
    expect(second.observability).toEqual(exit.observability);
    expect(second.usage).toMatchObject({ inputTokens: 20, turns: 2 });
    expect(second.usage).not.toHaveProperty('sessionRelease');
  });
});

describe('agent-run assistant message ids', () => {
  const exit = (
    threadId: string,
    assistantMessageIds?: { first: string; last: string },
  ) => ({
    ...EXECUTION,
    threadId,
    threadMode: 'continue' as const,
    status: 'COMPLETED' as const,
    usage: toSessionUsage({}, {}, 1),
    ...(assistantMessageIds && { assistantMessageIds }),
  });

  it('owes the deferred analysis when any session of the execution left it', () => {
    const first = toAgentRunFacts({
      ...exit('t', { first: 'a1', last: 'a2' }),
      analysisDeferred: true,
    });
    expect(toAgentRunFacts(exit('t'), first).analysisDeferred).toBe(true);
    expect(toAgentRunFacts(exit('t'))).not.toHaveProperty('analysisDeferred');
  });

  it('spans every session of the execution on the same thread', () => {
    const first = toAgentRunFacts(exit('t', { first: 'a1', last: 'a2' }));
    const second = toAgentRunFacts(
      exit('t', { first: 'a3', last: 'a4' }),
      first,
    );
    expect(second.assistantMessageIds).toEqual({ first: 'a1', last: 'a4' });
    // A session that answered nothing keeps the span so far.
    expect(toAgentRunFacts(exit('t'), second).assistantMessageIds).toEqual({
      first: 'a1',
      last: 'a4',
    });
  });

  it("takes the latest session's ids once the execution moves to another thread", () => {
    const first = toAgentRunFacts(exit('t', { first: 'a1', last: 'a2' }));
    expect(
      toAgentRunFacts(exit('u', { first: 'b1', last: 'b2' }), first)
        .assistantMessageIds,
    ).toEqual({ first: 'b1', last: 'b2' });
    expect(toAgentRunFacts(exit('u'), first)).not.toHaveProperty(
      'assistantMessageIds',
    );
  });
});

describe('agent-run thread length', () => {
  const exit = (threadId: string, contextTokens?: number) => ({
    ...EXECUTION,
    threadId,
    threadMode: 'continue' as const,
    status: 'COMPLETED' as const,
    usage: {
      ...toSessionUsage({}, {}, 1),
      ...(contextTokens !== undefined && { contextTokens }),
    },
  });

  it("is the latest session's, not a sum, and survives a session that reported none", () => {
    const first = toAgentRunFacts(exit('t', 900));
    const second = toAgentRunFacts(exit('t', 1200), first);
    expect(second.usage.contextTokens).toBe(1200);
    expect(toAgentRunFacts(exit('t'), second).usage.contextTokens).toBe(1200);
  });

  it('does not carry over to another thread', () => {
    const first = toAgentRunFacts(exit('t', 900));
    expect(toAgentRunFacts(exit('u'), first).usage).not.toHaveProperty(
      'contextTokens',
    );
  });
});

describe('agent-run cost', () => {
  const exit = (cost?: { usd: number; unpriced: string[] }) => ({
    ...EXECUTION,
    threadId: 't',
    threadMode: 'continue' as const,
    status: 'COMPLETED' as const,
    usage: {
      ...toSessionUsage({}, {}, 1),
      ...(cost && {
        estimatedCostUsd: cost.usd,
        unpricedModels: cost.unpriced,
      }),
    },
  });

  it("sums every priced session's cost and lists each unpriced model once", () => {
    const first = toAgentRunFacts(exit({ usd: 1.5, unpriced: ['a'] }));
    const second = toAgentRunFacts(
      exit({ usd: 2, unpriced: ['a', 'b'] }),
      first,
    );

    expect(second.usage.estimatedCostUsd).toBe(3.5);
    expect(second.usage.unpricedModels).toEqual(['a', 'b']);
  });

  it('reports no cost for an execution whose sessions had no prices', () => {
    expect(toAgentRunFacts(exit()).usage).not.toHaveProperty(
      'estimatedCostUsd',
    );
  });
});

describe('addAnalysisUsage', () => {
  it("adds the analysis calls to the run's totals, splits and cost, keeping what it does not know", () => {
    const usage = {
      inputTokens: 100,
      outputTokens: 10,
      byModel: { agent: { inputTokens: 100, outputTokens: 10 } },
      ownByModel: { agent: { inputTokens: 100, outputTokens: 10 } },
      turns: 3,
      estimatedCostUsd: 1,
      unpricedModels: ['other'],
      sessionRelease: 'release-1',
    };

    expect(
      addAnalysisUsage(
        usage,
        { cheap: { inputTokens: 50, outputTokens: 5 } },
        { totalUsd: 0.25, unpriced: ['other'] },
      ),
    ).toEqual({
      inputTokens: 150,
      outputTokens: 15,
      byModel: {
        agent: { inputTokens: 100, outputTokens: 10 },
        cheap: { inputTokens: 50, outputTokens: 5 },
      },
      ownByModel: {
        agent: { inputTokens: 100, outputTokens: 10 },
        cheap: { inputTokens: 50, outputTokens: 5 },
      },
      turns: 3,
      estimatedCostUsd: 1.25,
      unpricedModels: ['other'],
      sessionRelease: 'release-1',
    });
  });
});
