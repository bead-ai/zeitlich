import * as activity from '../activity.ts';
import type { BaseAgentState, ModelRoute } from '../types.ts';
import { createFallbackModelInvoker } from './fallback.ts';
import type {
  AgentResponse,
  ModelInvoker,
  ModelInvokerConfig,
} from './types.ts';

import { afterEach, describe, expect, it, vi } from 'vitest';

function invokerAnswering(text: string): ModelInvoker<string> {
  return async () => ({ message: text, rawToolCalls: [] });
}

const invoker = createFallbackModelInvoker({
  primary: invokerAnswering('from primary'),
  fallbacks: [
    {
      route: 'second',
      invoker: invokerAnswering('from second'),
      afterAttempts: 2,
    },
    {
      route: 'third',
      invoker: invokerAnswering('from third'),
      afterAttempts: 4,
    },
  ],
});

function config(modelRoute?: ModelRoute): ModelInvokerConfig {
  return {
    threadId: 'thread-1',
    agentName: 'Agent',
    state: {} as BaseAgentState,
    assistantMessageId: 'asst-1',
    ...(modelRoute && { modelRoute }),
  };
}

function onAttempt(attempt: number): void {
  vi.spyOn(activity, 'getActivityContext').mockReturnValue({ attempt });
}

describe('createFallbackModelInvoker', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [1, 'primary'],
    [2, 'primary'],
    [3, 'second'],
    [4, 'second'],
    [5, 'third'],
    [9, 'third'],
  ])(
    'serves a thread with no route on attempt %i from %s',
    async (attempt, route) => {
      onAttempt(attempt);
      await expect(invoker(config())).resolves.toEqual({
        message: `from ${route}`,
        rawToolCalls: [],
        modelRoute: route,
      } satisfies AgentResponse<string>);
    },
  );

  it('keeps a thread fixed to the primary on the primary past every threshold', async () => {
    onAttempt(9);
    await expect(invoker(config('primary'))).resolves.toEqual({
      message: 'from primary',
      rawToolCalls: [],
      modelRoute: 'primary',
    });
  });

  it.each(['second', 'third'])(
    'keeps a thread fixed to %s there from its first attempt',
    async (route) => {
      onAttempt(1);
      await expect(invoker(config(route))).resolves.toEqual({
        message: `from ${route}`,
        rawToolCalls: [],
        modelRoute: route,
      });
    },
  );

  it('rejects a thread fixed to a route it does not serve', async () => {
    onAttempt(1);
    await expect(invoker(config('retired'))).rejects.toThrow(
      'fixed to model route "retired"',
    );
  });

  it('propagates a failure from the route it chose', async () => {
    onAttempt(3);
    const failing = createFallbackModelInvoker<string>({
      primary: invokerAnswering('from primary'),
      fallbacks: [
        {
          route: 'second',
          invoker: () => Promise.reject(new Error('second down')),
          afterAttempts: 2,
        },
      ],
    });
    await expect(failing(config())).rejects.toThrow('second down');
  });

  it.each([
    ['a repeated route', 'second', 4],
    ['the primary route name', 'primary', 4],
    ['a threshold that does not increase', 'third', 2],
  ])('refuses %s', (_case, route, afterAttempts) => {
    expect(() =>
      createFallbackModelInvoker({
        primary: invokerAnswering('from primary'),
        fallbacks: [
          {
            route: 'second',
            invoker: invokerAnswering('from second'),
            afterAttempts: 2,
          },
          { route, invoker: invokerAnswering('x'), afterAttempts },
        ],
      }),
    ).toThrow();
  });
});
