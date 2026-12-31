import { decodeFailure } from '../errors-temporal/index.ts';

import {
  createRunAgentActivity,
  getActivityContext,
  queryParentVirtualFsState,
  recordBilledUsage,
  takeBilledUsage,
} from './activity.ts';
import type { AgentResponse } from './model/types.ts';
import {
  AGENT_STATE_QUERY,
  MODEL_REQUEST_STATE_QUERY,
  VIRTUAL_FS_STATE_QUERY,
} from './state/handler-names.ts';
import type { ModelRequestState } from './types.ts';

import {
  QueryNotRegisteredError,
  type WorkflowClient,
} from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';
import { MockActivityEnvironment } from '@temporalio/testing';
import { describe, expect, it } from 'vitest';

/** One activity attempt, resumed from the heartbeat the previous one left. */
function attempt(heartbeatDetails?: unknown) {
  const env = new MockActivityEnvironment({ heartbeatDetails });
  const heartbeats: unknown[] = [];
  env.on('heartbeat', (details: unknown) => heartbeats.push(details));
  return {
    env,
    heartbeats,
    lastHeartbeat: () => heartbeats[heartbeats.length - 1],
  };
}

function runAgentActivity() {
  const activities = createRunAgentActivity(
    client,
    async () => response,
    'agent',
  );
  return activities.runAgent;
}

const runAgentConfig = {
  agentName: 'Agent',
  threadId: 't',
  assistantMessageId: 'a',
};

const client = {
  getHandle: () => ({ query: async () => ({ tools: [] }) }),
} as unknown as WorkflowClient;

const response: AgentResponse = {
  message: 'ok',
  rawToolCalls: [],
  usage: { inputTokens: 3, outputTokens: 1 },
  model: 'bedrock:claude',
};

describe('billed usage of failed attempts', () => {
  it('reaches the attempt that succeeds as failedAttemptUsage', async () => {
    const runAgent = runAgentActivity();

    const first = attempt();
    await expect(
      first.env.run(async () => {
        recordBilledUsage('bedrock:claude', {
          inputTokens: 10,
          outputTokens: 4,
        });
        throw new Error('refused');
      }),
    ).rejects.toThrow('refused');

    const second = attempt(first.lastHeartbeat());
    await expect(
      second.env.run(async () => {
        recordBilledUsage('bedrock:claude', {
          inputTokens: 10,
          outputTokens: 2,
        });
        throw new Error('refused again');
      }),
    ).rejects.toThrow('refused again');

    const third = attempt(second.lastHeartbeat());
    const result = await third.env.run(runAgent, runAgentConfig);

    expect(result).toEqual({
      ...response,
      failedAttemptUsage: {
        'bedrock:claude': { inputTokens: 20, outputTokens: 6 },
      },
    });
  });

  it('survives the plain heartbeats a streaming invoker sends', async () => {
    const carried = attempt();
    await carried.env
      .run(async () => {
        recordBilledUsage('vertex:gemini', { cachedWriteTokens: 5000 });
        throw new Error('stream reset');
      })
      .catch(() => undefined);

    const next = attempt(carried.lastHeartbeat());
    const usage = await next.env.run(async () => {
      getActivityContext().heartbeat?.();
      return takeBilledUsage();
    });

    expect(next.heartbeats).toEqual([carried.lastHeartbeat()]);
    expect(usage).toEqual({ 'vertex:gemini': { cachedWriteTokens: 5000 } });
  });

  it('leaves a clean run untouched and ignores foreign heartbeat details', async () => {
    const runAgent = runAgentActivity();
    const { env } = attempt({ progress: 3 });

    const result = await env.run(runAgent, runAgentConfig);

    expect(result).toEqual(response);
  });

  it('records nothing outside an activity', () => {
    recordBilledUsage('bedrock:claude', { inputTokens: 1 });
    expect(takeBilledUsage()).toBeUndefined();
  });
});

// Captured from Temporal Cloud: a query on a run whose state outgrew the payload limit.
const BLOB_LIMIT_REJECTION = new QueryNotRegisteredError(
  'Blob data size exceeds limit.',
  3,
);

function clientAnswering(answer: (query: string) => unknown) {
  const queries: string[] = [];
  const queryClient = {
    getHandle: () => ({
      query: async (query: string) => {
        queries.push(query);
        return answer(query);
      },
    }),
  } as unknown as WorkflowClient;
  return { queryClient, queries };
}

describe('the state a model call reads', () => {
  it('asks the workflow for the request state alone', async () => {
    const requestState: ModelRequestState = {
      tools: [],
      systemPrompt: 'system',
    };
    const { queryClient, queries } = clientAnswering(() => requestState);
    const seen: ModelRequestState[] = [];
    const { runAgent } = createRunAgentActivity(
      queryClient,
      async ({ state }) => {
        seen.push(state);
        return response;
      },
      'agent',
    );

    await attempt().env.run(runAgent, runAgentConfig);

    expect(queries).toEqual([MODEL_REQUEST_STATE_QUERY]);
    expect(seen).toEqual([requestState]);
  });

  it('falls back to the whole state on a workflow that predates the request query', async () => {
    const { queryClient, queries } = clientAnswering((query) => {
      if (query === MODEL_REQUEST_STATE_QUERY) {
        throw new QueryNotRegisteredError('unknown queryType', 3);
      }
      return { tools: [], systemPrompt: 'system', turns: 4 };
    });
    const { runAgent } = createRunAgentActivity(
      queryClient,
      async () => response,
      'agent',
    );

    await attempt().env.run(runAgent, runAgentConfig);

    expect(queries).toEqual([MODEL_REQUEST_STATE_QUERY, AGENT_STATE_QUERY]);
  });

  it('fails as a permanent temporal.query_result_too_large when the answer outgrows the payload limit', async () => {
    const { queryClient, queries } = clientAnswering(() => {
      throw BLOB_LIMIT_REJECTION;
    });
    const { runAgent } = createRunAgentActivity(
      queryClient,
      async () => response,
      'agent',
    );

    const error = await attempt()
      .env.run(runAgent, runAgentConfig)
      .catch((thrown: unknown) => thrown);

    expect(queries).toEqual([MODEL_REQUEST_STATE_QUERY]);
    expect(error).toBeInstanceOf(ApplicationFailure);
    expect((error as ApplicationFailure).nonRetryable).toBe(true);
    expect(decodeFailure(error)).toMatchObject({
      tag: 'Application',
      failure: {
        tag: 'temporal.query_result_too_large',
        kind: 'operational',
        retry: { hint: 'permanent' },
      },
    });
  });

  it('reads the virtual filesystem through its own query', async () => {
    const { queryClient, queries } = clientAnswering(() => ({
      fileTree: [],
      virtualFsCtx: {},
    }));

    await attempt().env.run(() => queryParentVirtualFsState(queryClient));

    expect(queries).toEqual([VIRTUAL_FS_STATE_QUERY]);
  });
});
