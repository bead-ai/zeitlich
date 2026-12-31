import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.mock('@temporalio/workflow', () => {
  class MockApplicationFailure extends Error {
    nonRetryable?: boolean;
    static create({
      message,
      nonRetryable,
    }: {
      message: string;
      nonRetryable?: boolean;
    }) {
      const err = new MockApplicationFailure(message);
      err.nonRetryable = nonRetryable;
      return err;
    }
    static fromError(error: unknown, options?: { nonRetryable?: boolean }) {
      const src = error instanceof Error ? error : new Error(String(error));
      const err = new MockApplicationFailure(src.message);
      err.nonRetryable = options?.nonRetryable;
      return err;
    }
  }
  const noop = () => undefined;
  class MockCancellationScope {
    cancellable: boolean;
    constructor(opts?: { cancellable?: boolean }) {
      this.cancellable = opts?.cancellable ?? true;
    }
    async run<T>(fn: () => Promise<T>): Promise<T> {
      return fn();
    }
    cancel = () => undefined;
    static nonCancellable<T>(fn: () => Promise<T>): Promise<T> {
      return new MockCancellationScope({ cancellable: false }).run(fn);
    }
  }
  return {
    ApplicationFailure: MockApplicationFailure,
    CancellationScope: MockCancellationScope,
    isCancellation: (_err: unknown) => false,
    uuid4: () => '00000000-0000-0000-0000-000000000000',
    log: { trace: noop, debug: noop, info: noop, warn: noop, error: noop },
  };
});

import { createAnthropicAdapter } from '../../adapters/thread/anthropic/activities.ts';
import type {
  ActionLogDescribeContext,
  ActionLogDraft,
  ActionLogEmit,
  ActionLogEntry,
} from '../action-log/types.ts';
import { createFakeRedis } from '../thread/test-utils.ts';
import type { ToolResultConfig } from '../types.ts';
import { createToolRouter, defineTool } from './router.ts';
import type {
  AppendToolResultFn,
  RouterContext,
  ToolHandlerResponse,
  ToolMap,
} from './types.ts';

const echoTool = defineTool({
  name: 'Echo' as const,
  description: 'Echoes back the input',
  schema: z.object({ text: z.string() }),
  handler: async (args: {
    text: string;
  }): Promise<ToolHandlerResponse<{ echoed: string }>> => ({
    toolResponse: `Echo: ${args.text}`,
    data: { echoed: args.text },
  }),
});

const mathTool = defineTool({
  name: 'Add' as const,
  description: 'Adds two numbers',
  schema: z.object({ a: z.number(), b: z.number() }),
  handler: async (args: {
    a: number;
    b: number;
  }): Promise<ToolHandlerResponse<{ sum: number }>> => ({
    toolResponse: `Sum: ${args.a + args.b}`,
    data: { sum: args.a + args.b },
  }),
});

const failingTool = defineTool({
  name: 'Fail' as const,
  description: 'Always fails',
  schema: z.object({ reason: z.string() }),
  handler: async (args: {
    reason: string;
  }): Promise<ToolHandlerResponse<null>> => {
    throw new Error(args.reason);
  },
});

function at<T>(arr: T[], index: number): T {
  const val = arr[index];
  if (val === undefined) throw new Error(`Index ${index} out of bounds`);
  return val;
}

function createTools() {
  return { Echo: echoTool, Add: mathTool } as const;
}

function createAppendSpy() {
  const calls: ToolResultConfig[] = [];
  const fn = Object.assign(
    async (_id: string, config: ToolResultConfig) => {
      calls.push(config);
    },
    {
      executeWithOptions: (
        _opts: unknown,
        [, config]: [string, ToolResultConfig],
      ) => {
        calls.push(config);
        return Promise.resolve();
      },
    },
  ) as AppendToolResultFn;
  return { fn, calls };
}

describe('createToolRouter', () => {
  let appendSpy: ReturnType<typeof createAppendSpy>;

  beforeEach(() => {
    appendSpy = createAppendSpy();
  });

  it('exposes registered tool definitions', () => {
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    expect(router.hasTools()).toBe(true);
    expect(router.getToolNames()).toContain('Echo');
    expect(router.getToolNames()).toContain('Add');
    expect(router.hasTool('Echo')).toBe(true);
    expect(router.hasTool('NonExistent')).toBe(false);
  });

  it('returns tool definitions without handlers', () => {
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });
    const defs = router.getToolDefinitions();
    expect(defs).toHaveLength(2);
    for (const def of defs) {
      expect(def).not.toHaveProperty('handler');
    }
  });

  it('parses valid tool calls with argument validation', () => {
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Echo',
      args: { text: 'hello' },
    });

    expect(parsed.id).toBe('tc-1');
    expect(parsed.name).toBe('Echo');
    expect(parsed.args).toEqual({ text: 'hello' });
  });

  it('rejects unknown tool names', () => {
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    expect(() =>
      router.parseToolCall({ id: 'tc-1', name: 'Unknown', args: {} }),
    ).toThrow('Tool Unknown not found');
  });

  it('rejects invalid arguments', () => {
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    expect(() =>
      router.parseToolCall({ id: 'tc-1', name: 'Echo', args: { text: 123 } }),
    ).toThrow();
  });

  it('appends parallel results in original call order', async () => {
    const slowEcho = defineTool({
      name: 'Echo' as const,
      description: 'slow echo with variable latency',
      schema: z.object({ text: z.string(), delay: z.number() }),
      handler: async (args: { text: string; delay: number }) => {
        await new Promise((r) => setTimeout(r, args.delay));
        return { toolResponse: args.text, data: { echoed: args.text } };
      },
    });

    const router = createToolRouter({
      tools: { Echo: slowEcho, Add: mathTool } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      parallel: true,
    });

    const calls = [
      router.parseToolCall({
        id: 'tc-1',
        name: 'Echo',
        args: { text: 'first', delay: 30 },
      }),
      router.parseToolCall({
        id: 'tc-2',
        name: 'Echo',
        args: { text: 'second', delay: 0 },
      }),
      router.parseToolCall({
        id: 'tc-3',
        name: 'Echo',
        args: { text: 'third', delay: 15 },
      }),
    ];

    await router.processToolCalls(calls);

    expect(appendSpy.calls).toHaveLength(3);
    expect(at(appendSpy.calls, 0).toolCallId).toBe('tc-1');
    expect(at(appendSpy.calls, 1).toolCallId).toBe('tc-2');
    expect(at(appendSpy.calls, 2).toolCallId).toBe('tc-3');
  });

  it('processes multiple tool calls sequentially', async () => {
    const order: string[] = [];
    const slowEcho = defineTool({
      name: 'Echo' as const,
      description: 'slow echo',
      schema: z.object({ text: z.string() }),
      handler: async (args: { text: string }) => {
        order.push(`start-echo-${args.text}`);
        await new Promise((r) => setTimeout(r, 10));
        order.push(`end-echo-${args.text}`);
        return { toolResponse: args.text, data: { echoed: args.text } };
      },
    });

    const router = createToolRouter({
      tools: { Echo: slowEcho } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      parallel: false,
    });

    const calls = [
      router.parseToolCall({ id: 'tc-1', name: 'Echo', args: { text: 'a' } }),
      router.parseToolCall({ id: 'tc-2', name: 'Echo', args: { text: 'b' } }),
    ];

    const results = await router.processToolCalls(calls);
    expect(results).toHaveLength(2);
    // Sequential: first finishes before second starts
    expect(order).toEqual([
      'start-echo-a',
      'end-echo-a',
      'start-echo-b',
      'end-echo-b',
    ]);
  });

  it('handles unknown tools gracefully during processing', async () => {
    const router = createToolRouter<ToolMap>({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    // Force an unknown tool call (bypassing parseToolCall validation)
    const results = await router.processToolCalls([
      { id: 'tc-1', name: 'NonExistent', args: {} },
    ]);

    expect(results).toHaveLength(1);
    expect(at(results, 0).data).toEqual({ error: 'Unknown tool: NonExistent' });
    expect(at(appendSpy.calls, 0).content).toContain('Unknown tool');
  });

  it('passes correct RouterContext to handlers', async () => {
    let capturedCtx: RouterContext | null = null;

    const spyTool = defineTool({
      name: 'Spy' as const,
      description: 'captures context',
      schema: z.object({}),
      handler: async (_args: Record<string, never>, ctx: RouterContext) => {
        capturedCtx = ctx;
        return { toolResponse: 'ok', data: null };
      },
    });

    const router = createToolRouter({
      tools: { Spy: spyTool } as const,
      threadId: 'thread-42',
      appendToolResult: appendSpy.fn,
    });

    const parsed = router.parseToolCall({ id: 'tc-99', name: 'Spy', args: {} });
    await router.processToolCalls([parsed], { sandboxId: 'sandbox-1' });

    expect(capturedCtx).toEqual(
      expect.objectContaining({
        threadId: 'thread-42',
        toolCallId: 'tc-99',
        toolName: 'Spy',
        sandboxId: 'sandbox-1',
      }),
    );
  });

  it('pre-hook can skip tool execution', async () => {
    const handlerSpy = vi.fn(async () => ({
      toolResponse: 'should not run',
      data: null,
    }));

    const skipTool = defineTool({
      name: 'Skippable' as const,
      description: 'can be skipped',
      schema: z.object({}),
      handler: handlerSpy,
    });

    const router = createToolRouter({
      tools: { Skippable: skipTool } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: {
        onPreToolUse: async () => ({ skip: true }),
      },
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Skippable',
      args: {},
    });
    const results = await router.processToolCalls([parsed], { turn: 1 });

    expect(handlerSpy).not.toHaveBeenCalled();
    expect(results).toHaveLength(0);
    expect(at(appendSpy.calls, 0).content).toContain(
      'Skipped by PreToolUse hook',
    );
  });

  it('pre-hook can modify arguments', async () => {
    let receivedArgs: { text: string } | null = null;

    const modTool = defineTool({
      name: 'Echo' as const,
      description: 'echo',
      schema: z.object({ text: z.string() }),
      handler: async (args: { text: string }) => {
        receivedArgs = args;
        return { toolResponse: args.text, data: { echoed: args.text } };
      },
    });

    const router = createToolRouter({
      tools: { Echo: modTool } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: {
        onPreToolUse: async () => ({
          modifiedArgs: { text: 'modified' },
        }),
      },
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Echo',
      args: { text: 'original' },
    });
    await router.processToolCalls([parsed], { turn: 1 });

    expect(receivedArgs).toEqual({ text: 'modified' });
  });

  it('per-tool pre-hook can skip execution', async () => {
    const handlerSpy = vi.fn(async () => ({
      toolResponse: 'nope',
      data: null,
    }));

    const hookTool = defineTool({
      name: 'Hooked' as const,
      description: 'has per-tool hook',
      schema: z.object({}),
      handler: handlerSpy,
      hooks: {
        onPreToolUse: async () => ({ skip: true }),
      },
    });

    const router = createToolRouter({
      tools: { Hooked: hookTool } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Hooked',
      args: {},
    });
    const results = await router.processToolCalls([parsed], { turn: 1 });

    expect(handlerSpy).not.toHaveBeenCalled();
    expect(results).toHaveLength(0);
  });

  it('post-hook receives result and timing info', async () => {
    let hookData: { result: unknown; durationMs: number } | null = null;

    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: {
        onPostToolUseSuccess: async ({ result, durationMs }) => {
          hookData = { result, durationMs };
        },
      },
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Add',
      args: { a: 3, b: 4 },
    });
    await router.processToolCalls([parsed], { turn: 1 });

    expect(hookData).not.toBeNull();
    const data = hookData as unknown as {
      result: { data: unknown };
      durationMs: number;
    };
    expect(data.result.data).toEqual({ sum: 7 });
    expect(data.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('per-tool post-hook fires after execution', async () => {
    let hookResult: { sum: number } | null = null;

    const hookedMath = defineTool({
      name: 'Add' as const,
      description: 'adds numbers',
      schema: z.object({ a: z.number(), b: z.number() }),
      handler: async (args: { a: number; b: number }) => ({
        toolResponse: `${args.a + args.b}`,
        data: { sum: args.a + args.b },
      }),
      hooks: {
        onPostToolUseSuccess: async ({ result }) => {
          hookResult = result;
        },
      },
    });

    const router = createToolRouter({
      tools: { Add: hookedMath } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Add',
      args: { a: 10, b: 20 },
    });
    await router.processToolCalls([parsed], { turn: 1 });

    expect(hookResult).toEqual({ sum: 30 });
  });

  it('global failure hook can recover with fallback content', async () => {
    const router = createToolRouter({
      tools: { Fail: failingTool } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: {
        onPostToolUseFailure: async () => ({
          fallbackContent: 'recovered gracefully',
        }),
      },
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Fail',
      args: { reason: 'boom' },
    });
    const results = await router.processToolCalls([parsed], { turn: 1 });

    expect(results).toHaveLength(1);
    expect(at(results, 0).data).toEqual({
      error: 'Error: boom',
      recovered: true,
    });
    expect(at(appendSpy.calls, 0).content).toBe('recovered gracefully');
  });

  it('suppresses error when handler fails and no hook recovers', async () => {
    const router = createToolRouter({
      tools: { Fail: failingTool } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Fail',
      args: { reason: 'unrecoverable' },
    });

    const results = await router.processToolCalls([parsed], { turn: 1 });
    expect(results).toHaveLength(1);
    expect(at(results, 0).data).toEqual({
      error: 'Error: unrecoverable',
      suppressed: true,
    });
  });

  // `onPostToolUseSuccess` only runs when a handler returned, per-tool and
  // global alike. `onPostToolUse` runs for every call that produced a result
  // or a synthesised error, and says which it was.

  interface LaneSpy {
    toolResult: unknown[];
    globalResult: unknown[];
    toolSettled: string[];
    settled: { outcome: string; error?: string }[];
  }

  function laneHooks(): {
    spy: LaneSpy;
    toolHooks: {
      onPostToolUseSuccess: (ctx: { result: unknown }) => void;
      onPostToolUse: (ctx: { outcome: string }) => void;
    };
    globalHooks: {
      onPostToolUseSuccess: (ctx: { result: unknown }) => void;
      onPostToolUse: (ctx: { outcome: string; error?: Error }) => void;
    };
  } {
    const spy: LaneSpy = {
      toolResult: [],
      globalResult: [],
      toolSettled: [],
      settled: [],
    };
    return {
      spy,
      toolHooks: {
        onPostToolUseSuccess: ({ result }): void => {
          spy.toolResult.push(result);
        },
        onPostToolUse: ({ outcome }): void => {
          spy.toolSettled.push(outcome);
        },
      },
      globalHooks: {
        onPostToolUseSuccess: ({ result }): void => {
          spy.globalResult.push(result);
        },
        onPostToolUse: (ctx): void => {
          spy.settled.push({
            outcome: ctx.outcome,
            ...(ctx.error && { error: ctx.error.message }),
          });
        },
      },
    };
  }

  it('runs both post-hooks when the handler returns', async () => {
    const { spy, toolHooks, globalHooks } = laneHooks();
    const router = createToolRouter({
      tools: {
        Echo: defineTool({ ...echoTool, hooks: toolHooks }),
      } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: globalHooks,
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Echo',
      args: { text: 'hi' },
    });
    await router.processToolCalls([parsed], { turn: 1 });

    expect(spy.toolResult).toEqual([{ echoed: 'hi' }]);
    expect(spy.globalResult).toHaveLength(1);
    expect(spy.toolSettled).toEqual(['returned']);
    expect(spy.settled).toEqual([{ outcome: 'returned' }]);
  });

  it('skips onPostToolUseSuccess when the handler throws', async () => {
    const { spy, toolHooks, globalHooks } = laneHooks();
    const router = createToolRouter({
      tools: {
        Fail: defineTool({ ...failingTool, hooks: toolHooks }),
      } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: globalHooks,
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Fail',
      args: { reason: 'boom' },
    });
    await router.processToolCalls([parsed], { turn: 1 });

    expect(spy.toolResult).toEqual([]);
    expect(spy.globalResult).toEqual([]);
    expect(spy.toolSettled).toEqual(['threw']);
    expect(spy.settled).toEqual([{ outcome: 'threw', error: 'boom' }]);
  });

  it('skips onPostToolUseSuccess when a per-tool failure hook suppresses', async () => {
    const { spy, toolHooks, globalHooks } = laneHooks();
    const router = createToolRouter({
      tools: {
        Fail: defineTool({
          ...failingTool,
          hooks: {
            ...toolHooks,
            onPostToolUseFailure: async () => ({ suppress: true }),
          },
        }),
      } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: globalHooks,
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Fail',
      args: { reason: 'boom' },
    });
    await router.processToolCalls([parsed], { turn: 1 });

    expect(spy.toolResult).toEqual([]);
    expect(spy.globalResult).toEqual([]);
    expect(spy.toolSettled).toEqual(['threw']);
    expect(spy.settled).toEqual([{ outcome: 'threw', error: 'boom' }]);
  });

  it('skips onPostToolUseSuccess when a failure hook returns fallback content', async () => {
    const { spy, toolHooks, globalHooks } = laneHooks();
    const router = createToolRouter({
      tools: {
        Fail: defineTool({
          ...failingTool,
          hooks: {
            ...toolHooks,
            onPostToolUseFailure: async () => ({
              fallbackContent: 'recovered gracefully',
            }),
          },
        }),
      } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: globalHooks,
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Fail',
      args: { reason: 'boom' },
    });
    await router.processToolCalls([parsed], { turn: 1 });

    expect(spy.toolResult).toEqual([]);
    expect(spy.globalResult).toEqual([]);
    expect(spy.toolSettled).toEqual(['threw']);
    expect(spy.settled).toEqual([{ outcome: 'threw', error: 'boom' }]);
    expect(at(appendSpy.calls, 0).content).toBe('recovered gracefully');
  });

  it('reports unknown tools to onPostToolUse only', async () => {
    const { spy, globalHooks } = laneHooks();
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: globalHooks,
    });

    await router.processToolCalls(
      [{ id: 'tc-1', name: 'NoSuchTool', args: {} }] as never,
      { turn: 1 },
    );

    expect(spy.toolResult).toEqual([]);
    expect(spy.globalResult).toEqual([]);
    expect(spy.settled).toEqual([{ outcome: 'unknown-tool' }]);
  });

  it('runs no post-hook when a pre-hook skips the call', async () => {
    const { spy, toolHooks, globalHooks } = laneHooks();
    const router = createToolRouter({
      tools: {
        Echo: defineTool({
          ...echoTool,
          hooks: {
            ...toolHooks,
            onPreToolUse: () => ({ skip: true, reason: 'not now' }),
          },
        }),
      } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: globalHooks,
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Echo',
      args: { text: 'hi' },
    });
    await router.processToolCalls([parsed], { turn: 1 });

    expect(spy.toolResult).toEqual([]);
    expect(spy.globalResult).toEqual([]);
    expect(spy.toolSettled).toEqual([]);
    expect(spy.settled).toEqual([]);
  });

  it('treats a call its handler reports as skipped like one a pre-hook skipped', async () => {
    const { spy, toolHooks, globalHooks } = laneHooks();
    const waiting = defineTool({
      name: 'Waiting' as const,
      description: 'finds on its turn that it is not to run',
      schema: z.object({}),
      handler: async (): Promise<ToolHandlerResponse<null>> => ({
        toolResponse: 'ignored',
        data: null,
        skipped: { reason: 'stopped' },
      }),
      hooks: toolHooks,
    });
    const router = createToolRouter({
      tools: { Waiting: waiting } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: globalHooks,
    });

    const results = await router.processToolCalls(
      [router.parseToolCall({ id: 'tc-1', name: 'Waiting', args: {} })],
      { turn: 1 },
    );

    expect(results).toEqual([]);
    expect(appendSpy.calls.map((appended) => appended.content)).toEqual([
      '{"skipped":true,"reason":"stopped"}',
    ]);
    expect(spy.toolSettled).toEqual([]);
    expect(spy.settled).toEqual([]);
  });

  it('runs no post-hook when the handler requests a rewind', async () => {
    const { spy, toolHooks, globalHooks } = laneHooks();
    const rewindTool = defineTool({
      name: 'Rewind' as const,
      description: 'asks the session to rewind',
      schema: z.object({}),
      handler: async (): Promise<ToolHandlerResponse<null>> => ({
        toolResponse: 'rewinding',
        data: null,
        rewind: true,
      }),
      hooks: toolHooks,
    });

    const router = createToolRouter({
      tools: { Rewind: rewindTool } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: globalHooks,
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Rewind',
      args: {},
    });
    await router.processToolCalls([parsed], { turn: 1 });

    expect(spy.toolResult).toEqual([]);
    expect(spy.globalResult).toEqual([]);
    expect(spy.toolSettled).toEqual([]);
    expect(spy.settled).toEqual([]);
  });

  // --- Disabled tools ---

  it('excludes disabled tools from definitions and parsing', () => {
    const disabledTool = defineTool({
      name: 'Disabled' as const,
      description: 'off',
      schema: z.object({}),
      handler: async () => ({ toolResponse: 'nope', data: null }),
      enabled: false,
    });

    const router = createToolRouter({
      tools: { Echo: echoTool, Disabled: disabledTool } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    expect(router.hasTool('Disabled')).toBe(false);
    expect(router.getToolNames()).not.toContain('Disabled');
    expect(() =>
      router.parseToolCall({ id: 'tc-1', name: 'Disabled', args: {} }),
    ).toThrow('Tool Disabled not found');
  });

  // --- Plugins ---

  it('registers plugins alongside tools', async () => {
    const pluginTool: ToolMap[string] = {
      name: 'PluginTool',
      description: 'added via plugin',
      schema: z.object({ input: z.string() }),
      handler: async (args: { input: string }) => ({
        toolResponse: `plugin: ${args.input}`,
        data: { input: args.input },
      }),
    };

    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      plugins: [pluginTool],
    });

    expect(router.hasTool('PluginTool')).toBe(true);
    expect(router.getToolNames()).toContain('PluginTool');

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'PluginTool',
      args: { input: 'hello' },
    });
    const results = await router.processToolCalls([parsed]);
    expect(at(results, 0).data).toEqual({ input: 'hello' });
  });

  // --- processToolCallsByName ---

  it('processToolCallsByName filters and processes matching calls', async () => {
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    const calls = [
      router.parseToolCall({ id: 'tc-1', name: 'Echo', args: { text: 'a' } }),
      router.parseToolCall({ id: 'tc-2', name: 'Add', args: { a: 1, b: 2 } }),
      router.parseToolCall({ id: 'tc-3', name: 'Echo', args: { text: 'b' } }),
    ];

    const results = await router.processToolCallsByName(
      calls,
      'Echo',
      async (args: { text: string }) => ({
        toolResponse: `custom: ${args.text}`,
        data: { custom: args.text },
      }),
    );

    expect(results).toHaveLength(2);
    expect(at(results, 0).name).toBe('Echo');
    expect(at(results, 0).data).toEqual({ custom: 'a' });
    expect(at(results, 1).data).toEqual({ custom: 'b' });
    expect(appendSpy.calls).toHaveLength(2);
  });

  it('applies state updates returned by plugin tools', async () => {
    const applyStateUpdate = vi.fn();
    const plugin = defineTool({
      name: 'PluginState' as const,
      description: 'plugin state update',
      schema: z.object({}),
      handler: async () => ({
        toolResponse: 'updated',
        data: null,
        stateUpdate: { pluginReady: true },
      }),
    });
    const router = createToolRouter({
      tools: createTools(),
      plugins: [plugin],
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      applyStateUpdate,
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'PluginState',
      args: {},
    });
    await router.processToolCalls([parsed], { turn: 1 });

    expect(applyStateUpdate).toHaveBeenCalledWith({ pluginReady: true });
  });

  it("names the thread's adapter as the session knows it at each call", async () => {
    let adapter: string | undefined;
    const seen: (string | undefined)[] = [];
    const tool = defineTool({
      name: 'Probe' as const,
      description: 'records its context',
      schema: z.object({}),
      handler: async (_args, context) => {
        seen.push(context.threadAdapter);
        return { toolResponse: 'ok', data: null };
      },
    });
    const router = createToolRouter({
      tools: { Probe: tool },
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      threadAdapter: () => adapter,
    });
    const call = () =>
      router.processToolCalls(
        [router.parseToolCall({ id: 'tc-1', name: 'Probe', args: {} })],
        { turn: 1 },
      );

    await call();
    adapter = 'googleGenAI';
    await call();

    expect(seen).toEqual([undefined, 'googleGenAI']);
  });

  it('handler metadata flows to ToolCallResult', async () => {
    const metaTool = defineTool({
      name: 'Meta' as const,
      description: 'returns metadata',
      schema: z.object({}),
      handler: async () => ({
        toolResponse: 'ok',
        data: null,
        metadata: { jobId: 'j-99', env: 'prod' },
      }),
    });

    const router = createToolRouter({
      tools: { Meta: metaTool } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    const parsed = router.parseToolCall({ id: 'tc-1', name: 'Meta', args: {} });
    const results = await router.processToolCalls([parsed], { turn: 1 });

    expect(at(results, 0).metadata).toEqual({ jobId: 'j-99', env: 'prod' });
  });

  it('handler metadata flows to per-tool post-hook', async () => {
    let hookMetadata: Record<string, unknown> | undefined;

    const metaTool = defineTool({
      name: 'Meta' as const,
      description: 'returns metadata',
      schema: z.object({}),
      handler: async () => ({
        toolResponse: 'ok',
        data: null,
        metadata: { region: 'us-east-1' },
      }),
      hooks: {
        onPostToolUseSuccess: async ({ metadata }) => {
          hookMetadata = metadata;
        },
      },
    });

    const router = createToolRouter({
      tools: { Meta: metaTool } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    const parsed = router.parseToolCall({ id: 'tc-1', name: 'Meta', args: {} });
    await router.processToolCalls([parsed], { turn: 1 });

    expect(hookMetadata).toEqual({ region: 'us-east-1' });
  });

  it('handler metadata flows to global post-hook via result', async () => {
    let resultMetadata: Record<string, unknown> | undefined;

    const metaTool = defineTool({
      name: 'Meta' as const,
      description: 'returns metadata',
      schema: z.object({}),
      handler: async () => ({
        toolResponse: 'ok',
        data: null,
        metadata: { traceId: 'abc' },
      }),
    });

    const router = createToolRouter({
      tools: { Meta: metaTool } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: {
        onPostToolUseSuccess: async ({ result }) => {
          resultMetadata = result.metadata;
        },
      },
    });

    const parsed = router.parseToolCall({ id: 'tc-1', name: 'Meta', args: {} });
    await router.processToolCalls([parsed], { turn: 1 });

    expect(resultMetadata).toEqual({ traceId: 'abc' });
  });

  it('metadata is undefined when handler does not set it', async () => {
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'Echo',
      args: { text: 'hi' },
    });
    const results = await router.processToolCalls([parsed], { turn: 1 });

    expect(at(results, 0).metadata).toBeUndefined();
  });

  it('processToolCallsByName passes metadata and state updates through', async () => {
    const applyStateUpdate = vi.fn();
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      applyStateUpdate,
    });

    const calls = [
      router.parseToolCall({ id: 'tc-1', name: 'Echo', args: { text: 'a' } }),
    ];

    const results = await router.processToolCallsByName(
      calls,
      'Echo',
      async (args: { text: string }) => ({
        toolResponse: `custom: ${args.text}`,
        data: { custom: args.text },
        metadata: { source: 'custom-handler' },
        stateUpdate: { lastEcho: args.text },
      }),
    );

    expect(results).toHaveLength(1);
    expect(at(results, 0).metadata).toEqual({ source: 'custom-handler' });
    expect(at(results, 0).stateUpdate).toEqual({ lastEcho: 'a' });
    expect(applyStateUpdate).toHaveBeenCalledWith({ lastEcho: 'a' });
  });

  // --- resultAppended flag ---

  it('skips appendToolResult when handler sets resultAppended', async () => {
    const selfAppendTool = defineTool({
      name: 'SelfAppend' as const,
      description: 'appends result itself',
      schema: z.object({}),
      handler: async () => ({
        toolResponse: 'self-appended',
        data: null,
        resultAppended: true,
      }),
    });

    const router = createToolRouter({
      tools: { SelfAppend: selfAppendTool } as const,
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
    });

    const parsed = router.parseToolCall({
      id: 'tc-1',
      name: 'SelfAppend',
      args: {},
    });
    await router.processToolCalls([parsed]);

    expect(appendSpy.calls).toHaveLength(0);
  });

  describe('a result its handler saved', () => {
    const savedTool = defineTool({
      name: 'Saved' as const,
      description: 'saves its own result',
      schema: z.object({}),
      handler: async () => ({
        toolResponse: 'placeholder',
        data: null,
        resultAppended: true,
        resultMessageId: 'saved-1',
      }),
    });
    const saved = {
      threadId: 't-1',
      messageId: 'saved-1',
      toolCallId: 'tc-1',
      toolName: 'Saved',
    };

    it('is reported where it was saved, not appended', async () => {
      const onResultSaved = vi.fn();
      const router = createToolRouter({
        tools: { Saved: savedTool } as const,
        threadId: 't-1',
        appendToolResult: appendSpy.fn,
        onResultSaved,
      });

      await router.processToolCalls([
        router.parseToolCall({ id: 'tc-1', name: 'Saved', args: {} }),
      ]);

      expect(onResultSaved).toHaveBeenCalledExactlyOnceWith(saved);
      expect(appendSpy.calls).toHaveLength(0);
    });

    it('is reported by processToolCallsByName too', async () => {
      const onResultSaved = vi.fn();
      const router = createToolRouter({
        tools: { Saved: savedTool } as const,
        threadId: 't-1',
        appendToolResult: appendSpy.fn,
        onResultSaved,
      });

      await router.processToolCallsByName(
        [router.parseToolCall({ id: 'tc-1', name: 'Saved', args: {} })],
        'Saved',
        async () => ({
          toolResponse: 'placeholder',
          data: null,
          resultAppended: true,
          resultMessageId: 'saved-1',
        }),
      );

      expect(onResultSaved).toHaveBeenCalledExactlyOnceWith(saved);
    });

    it('is appended again, not reported, when a hook replaces it', async () => {
      const onResultSaved = vi.fn();
      const router = createToolRouter({
        tools: { Saved: savedTool } as const,
        threadId: 't-1',
        appendToolResult: appendSpy.fn,
        onResultSaved,
        hooks: {
          onPostToolUseSuccess: () => ({ modifiedContent: 'replaced' }),
        },
      });

      await router.processToolCalls([
        router.parseToolCall({ id: 'tc-1', name: 'Saved', args: {} }),
      ]);

      expect(onResultSaved).not.toHaveBeenCalled();
      expect(appendSpy.calls).toHaveLength(1);
    });
  });
});

describe('createToolRouter action log', () => {
  let appendSpy: ReturnType<typeof createAppendSpy>;

  beforeEach(() => {
    appendSpy = createAppendSpy();
  });

  type EmitCall = [ActionLogDraft, ActionLogDescribeContext, unknown];

  function createEmitSpy() {
    const calls: EmitCall[] = [];
    const emit = vi.fn(
      (
        draft: ActionLogDraft,
        ctx: ActionLogDescribeContext,
        item?: unknown,
      ) => {
        calls.push([draft, ctx, item]);
        return draft.kind === 'tool.start'
          ? ({ ...draft, id: 'wf#1' } as ActionLogEntry)
          : undefined;
      },
    );
    return { emit: emit as unknown as ActionLogEmit, calls };
  }

  it('records a start before the pre-hooks and a completed end with the result in context', async () => {
    const { emit, calls } = createEmitSpy();
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: {
        onPreToolUse: () => ({ modifiedArgs: { text: 'rewritten' } }),
      },
      actionLog: { emit },
    });

    await router.processToolCalls(
      [
        router.parseToolCall({
          id: 'tc-1',
          name: 'Echo',
          args: { text: 'hello' },
        }),
      ],
      { turn: 2 },
    );

    expect(calls).toHaveLength(2);
    const [start, end] = calls as [EmitCall, EmitCall];
    expect(start[0]).toEqual({
      kind: 'tool.start',
      tool: 'Echo',
      toolCallId: 'tc-1',
      turn: 2,
    });
    expect(start[1]).toEqual({
      kind: 'tool.start',
      toolCall: { id: 'tc-1', name: 'Echo', args: { text: 'hello' } },
    });
    expect(end[0]).toMatchObject({
      kind: 'tool.end',
      tool: 'Echo',
      toolCallId: 'tc-1',
      turn: 2,
      startId: 'wf#1',
      status: 'completed',
    });
    expect(end[0]).not.toHaveProperty('error');
    expect(end[1]).toMatchObject({
      kind: 'tool.end',
      status: 'completed',
      result: { echoed: 'rewritten' },
    });
    expect(JSON.stringify(end[0])).not.toContain('rewritten');
  });

  it('records a failed end with only the message, and the error in context', async () => {
    const { emit, calls } = createEmitSpy();
    const router = createToolRouter({
      tools: { Fail: failingTool },
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      actionLog: { emit },
    });

    await router.processToolCalls([
      router.parseToolCall({
        id: 'tc-1',
        name: 'Fail',
        args: { reason: 'boom' },
      }),
    ]);

    const end = at(calls, 1);
    expect(end[0]).toMatchObject({ status: 'failed', error: 'boom' });
    expect((end[1] as { error?: Error }).error?.message).toBe('boom');
  });

  it('records an unknown tool as a failed end', async () => {
    const { emit, calls } = createEmitSpy();
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      actionLog: { emit },
    });

    await router.processToolCalls([
      { id: 'tc-x', name: 'Nope', args: {} } as never,
    ]);

    expect(at(calls, 1)[0]).toMatchObject({
      status: 'failed',
      error: 'Unknown tool: Nope',
    });
  });

  it('records a pre-hook skip with its reason', async () => {
    const { emit, calls } = createEmitSpy();
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      hooks: { onPreToolUse: () => ({ skip: true, reason: { busy: true } }) },
      actionLog: { emit },
    });

    await router.processToolCalls([
      router.parseToolCall({ id: 'tc-1', name: 'Echo', args: { text: 'x' } }),
    ]);

    expect(calls.map(([d]) => d.kind)).toEqual(['tool.start', 'tool.end']);
    expect(at(calls, 1)[0]).toMatchObject({
      status: 'skipped',
      error: '{"busy":true}',
    });
  });

  it('records a rewinding call as rewound', async () => {
    const rewinder = defineTool({
      name: 'Rewind' as const,
      description: 'asks for a rewind',
      schema: z.object({}),
      handler: async (): Promise<ToolHandlerResponse<null>> => ({
        toolResponse: 'again',
        data: null,
        rewind: true,
      }),
    });
    const { emit, calls } = createEmitSpy();
    const router = createToolRouter({
      tools: { Rewind: rewinder },
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      actionLog: { emit },
    });

    const results = await router.processToolCalls([
      router.parseToolCall({ id: 'tc-1', name: 'Rewind', args: {} }),
    ]);

    expect(results.rewind).toBeDefined();
    expect(at(calls, 1)[0]).toMatchObject({ status: 'rewound' });
  });

  it('hands the tool its own actionLog rules and skips the listed tools', async () => {
    const { emit, calls } = createEmitSpy();
    const rules = { kinds: ['tool.end'] as const };
    const router = createToolRouter({
      tools: {
        Echo: defineTool({ ...echoTool, actionLog: rules }),
        Add: mathTool,
      },
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      actionLog: { emit, skipTools: new Set(['Add']) },
    });

    await router.processToolCalls([
      router.parseToolCall({ id: 'tc-1', name: 'Echo', args: { text: 'x' } }),
      router.parseToolCall({ id: 'tc-2', name: 'Add', args: { a: 1, b: 2 } }),
    ]);

    expect(
      calls.map(([d]) => (d as { toolCallId?: string }).toolCallId),
    ).toEqual(['tc-1', 'tc-1']);
    expect(calls.every(([, , item]) => item === rules)).toBe(true);
  });

  it('records nothing for processToolCallsByName', async () => {
    const { emit, calls } = createEmitSpy();
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: appendSpy.fn,
      actionLog: { emit },
    });

    await router.processToolCallsByName(
      [router.parseToolCall({ id: 'tc-1', name: 'Echo', args: { text: 'x' } })],
      'Echo',
      async (args: { text: string }) => ({
        toolResponse: `custom: ${args.text}`,
        data: null,
      }),
    );

    expect(calls).toEqual([]);
  });
});

describe('createToolRouter action log pre-hook failures', () => {
  it('closes the pair as failed when a pre-hook throws', async () => {
    const calls: [ActionLogDraft, ActionLogDescribeContext][] = [];
    const emit = vi.fn(
      (draft: ActionLogDraft, ctx: ActionLogDescribeContext) => {
        calls.push([draft, ctx]);
        return undefined;
      },
    ) as unknown as ActionLogEmit;
    const router = createToolRouter({
      tools: createTools(),
      threadId: 't-1',
      appendToolResult: createAppendSpy().fn,
      hooks: {
        onPreToolUse: () => {
          throw new Error('hook exploded');
        },
      },
      actionLog: { emit },
    });

    await expect(
      router.processToolCalls([
        router.parseToolCall({ id: 'tc-1', name: 'Echo', args: { text: 'x' } }),
      ]),
    ).rejects.toThrow('hook exploded');

    expect(calls.map(([d]) => d.kind)).toEqual(['tool.start', 'tool.end']);
    expect(at(calls, 1)[0]).toMatchObject({
      status: 'failed',
      error: 'hook exploded',
    });
  });
});

describe.each([false, true])(
  'auto-appended tool results (parallel: %s)',
  (parallel) => {
    async function setup(modify: boolean) {
      const redis = createFakeRedis();
      const adapter = createAnthropicAdapter({
        redis: redis,
      });
      const activities = adapter.createActivities();
      await activities.anthropicInitializeThread('thread');
      const append = vi.fn(activities.anthropicAppendToolResult);
      const appendActivity = Object.assign(append, {
        executeWithOptions: (
          _options: unknown,
          args: [string, ToolResultConfig],
        ) => append(...args),
      }) as AppendToolResultFn;
      const success = vi.fn(() =>
        modify ? { modifiedContent: 'hook response' } : undefined,
      );
      const router = createToolRouter({
        threadId: 'thread',
        parallel,
        appendToolResult: appendActivity,
        hooks: { onPostToolUseSuccess: success },
        tools: {
          Echo: defineTool({
            name: 'Echo',
            description: 'Echo',
            schema: z.object({ text: z.string() }),
            handler: adapter.wrapHandler(async (args: { text: string }) => ({
              toolResponse: args.text,
              data: args.text,
            })),
          }),
        },
      });
      const call = router.parseToolCall({
        id: 'call',
        name: 'Echo',
        args: { text: 'original' },
      });
      return { redis, append, success, router, call };
    }

    it('runs observing hooks without scheduling a second save activity', async () => {
      const { redis, append, success, router, call } = await setup(false);
      await router.processToolCalls([call], {
        assistantMessageId: 'assistant',
      });
      expect(success).toHaveBeenCalledOnce();
      expect(append).not.toHaveBeenCalled();
      expect(await redis.lLen('messages:thread:thread')).toBe(1);
    });

    it('overwrites the same saved result only when a hook changes its content', async () => {
      const { redis, append, router, call } = await setup(true);
      await router.processToolCalls([call], {
        assistantMessageId: 'assistant',
      });
      await router.processToolCalls([call], {
        assistantMessageId: 'assistant',
      });
      expect(append).toHaveBeenCalledTimes(2);
      expect(append.mock.calls[0]?.[0]).toBe(append.mock.calls[1]?.[0]);
      expect(append.mock.calls[0]?.[1]).toMatchObject({
        overwrite: true,
        content: 'hook response',
      });
      const messages = await redis.lRange('messages:thread:thread', 0, -1);
      expect(messages).toHaveLength(1);
      expect(JSON.parse(at(messages, 0)).message.content[0].content).toBe(
        'hook response',
      );
    });
  },
);

it('keeps a consumed file-change prefix when overwriting an earlier sequential result', async () => {
  const append = createAppendSpy();
  const takeNotice = vi
    .fn()
    .mockReturnValueOnce('<file_changes>changed</file_changes>')
    .mockReturnValue(undefined);
  const router = createToolRouter({
    threadId: 'thread',
    parallel: false,
    appendToolResult: append.fn,
    takeFileChangeNotice: takeNotice,
    tools: { Echo: echoTool },
    hooks: { onPostToolUseSuccess: () => ({ modifiedContent: 'replacement' }) },
  });
  await router.processToolCalls([
    router.parseToolCall({ id: 'first', name: 'Echo', args: { text: 'one' } }),
    router.parseToolCall({ id: 'second', name: 'Echo', args: { text: 'two' } }),
  ]);
  expect(append.calls).toHaveLength(3);
  expect(append.calls[0]).toMatchObject({
    toolCallId: 'first',
    prefix: '<file_changes>changed</file_changes>',
  });
  expect(append.calls[1]).toMatchObject({
    toolCallId: 'first',
    prefix: '<file_changes>changed</file_changes>',
    overwrite: true,
    content: 'replacement',
  });
  expect(append.calls[2]).not.toHaveProperty('prefix');
  expect(takeNotice).toHaveBeenCalledTimes(2);
});

it.each([true, false])(
  "counts a batch's file writes as the model's own before its notice is taken (parallel: %s)",
  async (parallel) => {
    const append = createAppendSpy();
    const order: string[] = [];
    const writeTool = defineTool({
      name: 'Write' as const,
      description: 'Writes a file',
      schema: z.object({ id: z.string() }),
      handler: async (args: {
        id: string;
      }): Promise<ToolHandlerResponse<null>> => ({
        toolResponse: 'written',
        data: null,
        fileWrites: { written: [{ id: args.id, version: 'v2' }], removed: [] },
      }),
    });
    const learn = vi.fn(() => {
      order.push('learn');
    });
    const router = createToolRouter({
      threadId: 'thread',
      parallel,
      appendToolResult: append.fn,
      refreshFileTree: async () => {
        order.push('refresh');
      },
      learnFileWrites: learn,
      takeFileChangeNotice: () => {
        order.push('notice');
        return undefined;
      },
      tools: { Write: writeTool, Echo: echoTool },
    });

    await router.processToolCalls(
      [
        router.parseToolCall({ id: 'a', name: 'Write', args: { id: 'f1' } }),
        router.parseToolCall({ id: 'b', name: 'Echo', args: { text: 'x' } }),
      ],
      { assistantMessageId: 'turn' },
    );

    expect(learn).toHaveBeenCalledOnce();
    expect(learn).toHaveBeenCalledWith(
      { written: [{ id: 'f1', version: 'v2' }], removed: [] },
      'turn',
    );
    const settled = order.slice(order.indexOf('refresh'));
    expect(settled.slice(0, 2)).toEqual(['refresh', 'learn']);
    expect(settled.at(-1)).toBe('notice');
  },
);
