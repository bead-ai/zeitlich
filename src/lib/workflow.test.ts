import type { AgentRunFacts } from './agent-run.ts';
import { toSessionUsage } from './usage.ts';
import {
  defineWorkflow,
  type WorkflowInput,
  type WorkflowSessionInput,
} from './workflow.ts';

import { CancelledFailure, upsertSearchAttributes } from '@temporalio/workflow';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@temporalio/workflow', async () => {
  const actual = await vi.importActual<typeof import('@temporalio/workflow')>(
    '@temporalio/workflow',
  );
  return {
    ...actual,
    upsertSearchAttributes: vi.fn(),
  };
});

const cfg = { name: 'test-workflow' };

const EXECUTION = {
  execution: { workflowId: 'wf-1', runId: 'run-1' },
  workflowType: 'TestWorkflow',
  agentName: 'test-agent',
};

describe('defineWorkflow', () => {
  it('passes a revision mark through independently of thread mode', async () => {
    const handler = vi.fn(
      async (_input, sessionInput) => sessionInput.revision,
    );
    const workflow = defineWorkflow({ name: 'planner' }, handler);
    expect(
      await workflow({}, { revision: true, thread: { mode: 'new' } }),
    ).toBe(true);
    expect(
      await workflow({}, { thread: { mode: 'fork', threadId: 'existing' } }),
    ).toBeUndefined();
  });
  it('puts the configured prices on the session input', async () => {
    const pricing = {
      'model-a': {
        inputPerMTok: 1,
        outputPerMTok: 2,
        cacheReadPerMTok: 0.1,
        cacheWritePerMTok: 1.25,
      },
    };
    const workflow = defineWorkflow(
      { name: 'priced', pricing },
      async (_input, sessionInput) => sessionInput.pricing,
    );
    expect(await workflow({})).toBe(pricing);
  });
  it('defaults sandboxShutdown to destroy when no workflowInput', async () => {
    let capturedSession: WorkflowSessionInput | undefined;

    const workflow = defineWorkflow(cfg, async (_input, sessionInput) => {
      capturedSession = sessionInput;
      return { ok: true };
    });

    await workflow({});

    expect(capturedSession).toEqual({
      agentName: 'test-workflow',
      sandboxShutdown: 'destroy',
      onSessionExit: expect.any(Function),
    });
  });

  it('maps all lifecycle fields together', async () => {
    let capturedSession: WorkflowSessionInput | undefined;

    const workflow = defineWorkflow(
      { name: 'test-workflow', sandboxShutdown: 'pause' },
      async (_input, sessionInput) => {
        capturedSession = sessionInput;
        return { ok: true };
      },
    );

    await workflow(
      {},
      {
        thread: { mode: 'fork', threadId: 'prev-t' },
        sandbox: { mode: 'fork', sandboxId: 'prev-sb-1' },
      },
    );

    expect(capturedSession).toEqual({
      agentName: 'test-workflow',
      sandboxShutdown: 'pause',
      onSessionExit: expect.any(Function),
      thread: { mode: 'fork', threadId: 'prev-t' },
      sandbox: { mode: 'fork', sandboxId: 'prev-sb-1' },
    });
  });

  it('passes workflowInput as second argument only', async () => {
    let capturedInput: unknown;
    let capturedSession: WorkflowSessionInput | undefined;

    const workflow = defineWorkflow<
      { prompt: string; metadata: { key: string } },
      { ok: boolean }
    >(cfg, async (input, sessionInput) => {
      capturedInput = input;
      capturedSession = sessionInput;
      return { ok: true };
    });

    const workflowInput: WorkflowInput = {
      thread: { mode: 'fork', threadId: 'prev' },
      sandbox: { mode: 'continue', sandboxId: 'sb' },
    };
    await workflow({ prompt: 'go', metadata: { key: 'val' } }, workflowInput);

    expect(capturedInput).toEqual({ prompt: 'go', metadata: { key: 'val' } });
    expect(capturedSession).toEqual({
      agentName: 'test-workflow',
      sandboxShutdown: 'destroy',
      onSessionExit: expect.any(Function),
      thread: { mode: 'fork', threadId: 'prev' },
      sandbox: { mode: 'continue', sandboxId: 'sb' },
    });
  });

  it('sets the function name from config', () => {
    const workflow = defineWorkflow(
      { name: 'my-main-workflow' },
      async () => ({}),
    );

    expect(workflow.name).toBe('my-main-workflow');
  });
});

// Claude is the agent's own model; Gemini is a subagent's.
const ownByModel = {
  'bedrock:claude': {
    inputTokens: 8,
    outputTokens: 5,
    cachedWriteTokens: 5,
    cachedReadTokens: 3,
    reasonTokens: 2,
  },
};
const byModel = {
  ...ownByModel,
  'vertex:gemini': { inputTokens: 3, outputTokens: 2 },
};
const sessionUsage = toSessionUsage(byModel, ownByModel, 4);
const tokenUsage = {
  inputTokens: 11,
  outputTokens: 7,
  cachedWriteTokens: 5,
  cachedWrite1hTokens: 0,
  cachedReadTokens: 3,
  reasonTokens: 2,
  byModel,
  ownByModel,
};

describe('defineWorkflow onRunComplete', () => {
  it('records a returned turn-limit failure with its reason and usage', async () => {
    const runs: AgentRunFacts[] = [];
    const workflow = defineWorkflow(
      { ...cfg, onRunComplete: async (run) => void runs.push(run) },
      async (_input, sessionInput) => {
        sessionInput.onSessionExit?.({
          ...EXECUTION,
          threadId: 'partial-thread',
          threadMode: 'new',
          status: 'FAILED',
          exitReason: 'max_turns',
          usage: sessionUsage,
        });
        return { status: 'FAILED' as const, threadId: 'partial-thread' };
      },
    );
    expect(await workflow({})).toEqual({
      status: 'FAILED',
      threadId: 'partial-thread',
    });
    expect(runs).toEqual([
      expect.objectContaining({
        status: 'FAILED',
        exitReason: 'max_turns',
        threadId: 'partial-thread',
      }),
    ]);
  });
  it('hands the sidecar analysis of the last session to onRunComplete', async () => {
    const runs: AgentRunFacts[] = [];
    const analysis = {
      v: 2 as const,
      execution: { workflowId: 'wf', runId: 'r' },
      thread: { threadKey: 'messages', threadId: 'thr-1' },
      agentName: 'agent',
      workflowType: 'Agent',
      threadMode: 'new' as const,
      status: 'COMPLETED' as const,
      exitReason: 'completed' as const,
      turns: 2,
      findings: [],
      entries: [],
      entriesDropped: 0,
      analysisStatus: 'complete' as const,
      promptVersion: '1',
      analysedAt: 'now',
    };
    const workflow = defineWorkflow(
      { ...cfg, onRunComplete: async (run) => void runs.push(run) },
      async (_input, sessionInput) => {
        sessionInput.onSessionExit?.({
          ...EXECUTION,
          threadId: 'thr-1',
          threadMode: 'new',
          status: 'COMPLETED',
          exitReason: 'completed',
          usage: sessionUsage,
          analysis,
        });
        return { threadId: 'thr-1' };
      },
    );
    await workflow({});
    expect(runs[0]?.analysis).toEqual(analysis);
  });

  it('reports the exited session, with usage renamed and turns kept', async () => {
    const runs: AgentRunFacts[] = [];

    const workflow = defineWorkflow(
      { ...cfg, onRunComplete: async (run) => void runs.push(run) },
      async (_input, sessionInput) => {
        sessionInput.onSessionExit?.({
          ...EXECUTION,
          threadId: 'thr-1',
          threadMode: 'fork',
          sourceThreadId: 'thr-0',
          threadAdapter: 'anthropic',
          status: 'COMPLETED',
          usage: sessionUsage,
        });
        return { ok: true };
      },
    );

    await workflow({});

    expect(runs).toEqual([
      {
        ...EXECUTION,
        threadId: 'thr-1',
        threadMode: 'fork',
        sourceThreadId: 'thr-0',
        threadAdapter: 'anthropic',
        status: 'COMPLETED',
        usage: { ...tokenUsage, turns: 4 },
      },
    ]);
  });

  it('is awaited before the workflow returns', async () => {
    const order: string[] = [];

    const workflow = defineWorkflow(
      {
        ...cfg,
        onRunComplete: async () => {
          await Promise.resolve();
          order.push('recorded');
        },
      },
      async (_input, sessionInput) => {
        sessionInput.onSessionExit?.({
          ...EXECUTION,
          threadId: 'thr-1',
          threadMode: 'new',
          status: 'COMPLETED',
          usage: sessionUsage,
        });
        return { ok: true };
      },
    );

    await workflow({});
    order.push('returned');

    expect(order).toEqual(['recorded', 'returned']);
  });

  it('is not called when the handler ran no session', async () => {
    const onRunComplete = vi.fn(async () => undefined);

    await defineWorkflow({ ...cfg, onRunComplete }, async () => ({ ok: true }))(
      {},
    );

    expect(onRunComplete).not.toHaveBeenCalled();
  });

  it('reports the last session, with the usage of all, when the handler ran several', async () => {
    const runs: AgentRunFacts[] = [];

    const workflow = defineWorkflow(
      { ...cfg, onRunComplete: async (run) => void runs.push(run) },
      async (_input, sessionInput) => {
        for (const threadId of ['thr-first', 'thr-last']) {
          sessionInput.onSessionExit?.({
            ...EXECUTION,
            threadId,
            threadMode: 'new',
            status: 'COMPLETED',
            usage: sessionUsage,
          });
        }
        return { ok: true };
      },
    );

    await workflow({});

    expect(runs).toHaveLength(1);
    expect(runs[0]?.threadId).toBe('thr-last');
    expect(runs[0]?.usage).toEqual({
      inputTokens: 22,
      outputTokens: 14,
      cachedWriteTokens: 10,
      cachedWrite1hTokens: 0,
      cachedReadTokens: 6,
      reasonTokens: 4,
      byModel: {
        'bedrock:claude': {
          inputTokens: 16,
          outputTokens: 10,
          cachedWriteTokens: 10,
          cachedReadTokens: 6,
          reasonTokens: 4,
        },
        'vertex:gemini': { inputTokens: 6, outputTokens: 4 },
      },
      ownByModel: {
        'bedrock:claude': {
          inputTokens: 16,
          outputTokens: 10,
          cachedWriteTokens: 10,
          cachedReadTokens: 6,
          reasonTokens: 4,
        },
      },
      turns: 8,
    });
  });

  it('still forwards to onSessionExit, which keeps its turn-free usage', async () => {
    const onSessionExit = vi.fn();

    const workflow = defineWorkflow(
      { ...cfg, onSessionExit, onRunComplete: async () => undefined },
      async (_input, sessionInput) => {
        sessionInput.onSessionExit?.({
          ...EXECUTION,
          sandboxId: 'sb-1',
          threadId: 'thr-1',
          threadMode: 'continue',
          status: 'WAITING_FOR_INPUT',
          usage: sessionUsage,
        });
        return { ok: true };
      },
    );

    await workflow({});

    expect(onSessionExit).toHaveBeenCalledWith({
      ...EXECUTION,
      sandboxId: 'sb-1',
      threadId: 'thr-1',
      threadMode: 'continue',
      status: 'WAITING_FOR_INPUT',
      usage: tokenUsage,
    });
  });
});

function emittedStatuses(): string[][] {
  return (upsertSearchAttributes as ReturnType<typeof vi.fn>).mock.calls.map(
    (call) => (call[0] as { agentStatus: string[] }).agentStatus,
  );
}

describe('defineWorkflow agentStatus search attribute', () => {
  beforeEach(() => {
    (upsertSearchAttributes as ReturnType<typeof vi.fn>).mockClear();
  });

  it('publishes the session status when the handler returns none', async () => {
    const workflow = defineWorkflow(cfg, async (_input, sessionInput) => {
      sessionInput.onSessionExit?.({
        ...EXECUTION,
        threadId: 'thr-1',
        threadMode: 'new',
        status: 'WAITING_FOR_INPUT',
        usage: sessionUsage,
      });
      return { ok: true };
    });

    await workflow({});

    expect(emittedStatuses()).toEqual([['WAITING_FOR_INPUT']]);
  });

  it('publishes the handler status when it overrides a completed session', async () => {
    const workflow = defineWorkflow(cfg, async (_input, sessionInput) => {
      sessionInput.onSessionExit?.({
        ...EXECUTION,
        threadId: 'thr-1',
        threadMode: 'new',
        status: 'COMPLETED',
        usage: sessionUsage,
      });
      return { status: 'FAILED' as const };
    });

    await workflow({});

    expect(emittedStatuses()).toEqual([['FAILED']]);
  });

  it('publishes COMPLETED for an early return that reports it and ran no session', async () => {
    const workflow = defineWorkflow(cfg, async () => ({
      status: 'COMPLETED' as const,
    }));

    await workflow({});

    expect(emittedStatuses()).toEqual([['COMPLETED']]);
  });

  it('publishes FAILED when the handler returns before any session ran', async () => {
    const workflow = defineWorkflow(cfg, async () => ({ ok: true }));

    await workflow({});

    expect(emittedStatuses()).toEqual([['FAILED']]);
  });

  it('publishes FAILED when the session never left RUNNING', async () => {
    const runs: AgentRunFacts[] = [];
    const workflow = defineWorkflow(
      { ...cfg, onRunComplete: async (run) => void runs.push(run) },
      async (_input, sessionInput) => {
        sessionInput.onSessionExit?.({
          ...EXECUTION,
          threadId: 'thr-1',
          threadMode: 'new',
          status: 'RUNNING',
          usage: sessionUsage,
        });
        return { status: 'RUNNING' as const };
      },
    );

    await workflow({});

    expect(emittedStatuses()).toEqual([['FAILED']]);
    expect(runs[0]?.status).toBe('FAILED');
  });

  it('publishes FAILED before a thrown error propagates', async () => {
    const workflow = defineWorkflow(cfg, async () => {
      throw new Error('activity blew up');
    });

    await expect(workflow({})).rejects.toThrow('activity blew up');
    expect(emittedStatuses()).toEqual([['FAILED']]);
  });

  it('publishes CANCELLED when the handler rethrows a cancellation', async () => {
    const workflow = defineWorkflow(cfg, async () => {
      throw new CancelledFailure('cancelled');
    });

    await expect(workflow({})).rejects.toBeInstanceOf(CancelledFailure);
    expect(emittedStatuses()).toEqual([['CANCELLED']]);
  });
});
