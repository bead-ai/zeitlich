import type { ThreadInit } from '../lifecycle.ts';
import type { RunAgentActivity } from '../model/types.ts';
import type { SandboxOps } from '../sandbox/types.ts';
import type { PersistedThreadState } from '../state/types.ts';
import type { RawToolCall } from '../tool-router/types.ts';
import type { ModelRoute, TokenUsage, ToolResultConfig } from '../types.ts';
import type { ThreadOps } from './types.ts';

import type { ActivityInterfaceFor } from '@temporalio/workflow';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

let idCounter = 0;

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
    static fromError(error: unknown) {
      const src = error instanceof Error ? error : new Error(String(error));
      return new MockApplicationFailure(src.message);
    }
  }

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
    proxyActivities: <T>() => ({}) as T,
    condition: async (fn: () => boolean) => fn(),
    defineUpdate: (name: string) => ({ __type: 'update', name }),
    defineQuery: (name: string) => ({ __type: 'query', name }),
    defineSignal: (name: string) => ({ __type: 'signal', name }),
    setHandler: (_def: unknown, _handler: unknown) => undefined,
    startChild: async () => ({ result: () => Promise.resolve(null) }),
    workflowInfo: () => ({
      taskQueue: 'default-queue',
      workflowId: 'wf-1',
      runId: 'wf-1-run',
      workflowType: 'TestWorkflow',
    }),
    getExternalWorkflowHandle: () => ({ signal: async () => undefined }),
    deprecatePatch: () => undefined,
    uuid4: () =>
      `00000000-0000-0000-0000-${String(++idCounter).padStart(12, '0')}`,
    ApplicationFailure: MockApplicationFailure,
    CancellationScope: MockCancellationScope,
    isCancellation: (_err: unknown) => false,
    log: {
      trace: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  };
});

import { createAgentStateManager } from '../state/manager.ts';
import {
  applyStateChanges,
  isStateChanges,
  omitStateFields,
} from '../thread/state-changes.ts';
import { defineTool } from '../tool-router/router.ts';
import type {
  RouterContext,
  ToolHandlerResponse,
} from '../tool-router/types.ts';
import { createSession } from './session.ts';

interface TurnScript {
  message: unknown;
  toolCalls: RawToolCall[];
  usage?: TokenUsage;
}

/**
 * Wraps every method on a ThreadOps object so it also has `.executeWithOptions()`,
 * matching Temporal's `ActivityInterfaceFor<ThreadOps>` shape.
 */
function toActivityInterface<TContent = string>(
  raw: ThreadOps<TContent>,
): ActivityInterfaceFor<ThreadOps<TContent>> {
  const result = {} as Record<string, unknown>;
  for (const [key, fn] of Object.entries(raw)) {
    const wrapped = (...args: unknown[]) =>
      (fn as (...a: unknown[]) => unknown)(...args);
    wrapped.executeWithOptions = (_opts: unknown, args: unknown[]) =>
      (fn as (...a: unknown[]) => unknown)(...args);
    result[key] = wrapped;
  }
  return result as ActivityInterfaceFor<ThreadOps<TContent>>;
}

function createMockThreadOps() {
  const log: { op: string; args: unknown[] }[] = [];
  const stateStore = new Map<string, PersistedThreadState>();
  const ops = toActivityInterface({
    initializeThread: async (threadId) => {
      log.push({ op: 'initializeThread', args: [threadId] });
    },
    appendHumanMessage: async (threadId, id, content, _threadKey, options) => {
      log.push({
        op: 'appendHumanMessage',
        args: options
          ? [threadId, id, content, options]
          : [threadId, id, content],
      });
    },
    appendToolResult: async (id, config) => {
      log.push({ op: 'appendToolResult', args: [id, config] });
    },
    appendSystemMessage: async (threadId, id, content) => {
      log.push({ op: 'appendSystemMessage', args: [threadId, id, content] });
    },
    appendAgentMessage: async (threadId, id, message) => {
      log.push({ op: 'appendAgentMessage', args: [threadId, id, message] });
    },
    forkThread: async (source, target) => {
      log.push({ op: 'forkThread', args: [source, target] });
      const src = stateStore.get(source);
      if (src) stateStore.set(target, src);
    },
    truncateThread: async (threadId, messageId) => {
      log.push({ op: 'truncateThread', args: [threadId, messageId] });
    },
    discardMessage: async (threadId, messageId) => {
      log.push({ op: 'discardMessage', args: [threadId, messageId] });
    },
    loadThreadState: async (threadId, _threadKey, options) => {
      log.push({ op: 'loadThreadState', args: [threadId] });
      return {
        adapter: 'test',
        state: omitStateFields(stateStore.get(threadId) ?? null, options?.omit),
      };
    },
    // Logs the slice the save leaves stored.
    saveThreadState: async (threadId, state) => {
      const saved = isStateChanges(state)
        ? applyStateChanges(stateStore.get(threadId) ?? null, state)
        : { state };
      if ('conflicts' in saved) return { conflicts: saved.conflicts };
      log.push({ op: 'saveThreadState', args: [threadId, saved.state] });
      stateStore.set(threadId, saved.state);
      return {};
    },
    hydrateThread: async (threadId) => {
      log.push({ op: 'hydrateThread', args: [threadId] });
    },
    flushThread: async (threadId) => {
      log.push({ op: 'flushThread', args: [threadId] });
    },
  });
  return { ops, log, stateStore };
}

function createScriptedRunAgent(
  turns: TurnScript[],
  assistantIdLog?: string[],
): RunAgentActivity<unknown> {
  let call = 0;
  return async (config) => {
    assistantIdLog?.push(config.assistantMessageId);
    const turn = turns[call++];
    if (!turn) {
      return {
        message: 'done',
        rawToolCalls: [],
        usage: undefined,
      };
    }
    return {
      message: turn.message,
      rawToolCalls: turn.toolCalls,
      usage: turn.usage,
    };
  };
}

function createEchoTool() {
  return defineTool({
    name: 'Echo' as const,
    description: 'echoes input',
    schema: z.object({ text: z.string() }),
    handler: async (
      args: { text: string },
      _ctx: RouterContext,
    ): Promise<ToolHandlerResponse<{ echoed: string }>> => ({
      toolResponse: `Echo: ${args.text}`,
      data: { echoed: args.text },
    }),
  });
}

describe('createSession edge cases', () => {
  beforeEach(() => {
    idCounter = 0;
  });

  it('starts a lazy sandbox on the call that needs it, syncs it on a parked exit, and names what the sync left in the next session only', async () => {
    const { ops, log } = createMockThreadOps();
    const created: string[] = [];
    const destroyed: string[] = [];
    const sandboxOps: SandboxOps = {
      createSandbox: async () => {
        created.push('sb-lazy');
        return { sandboxId: 'sb-lazy' };
      },
      destroySandbox: async (id) => {
        destroyed.push(id);
      },
    } as SandboxOps;
    const seen: Record<string, (string | undefined)[]> = {};
    const tool = (name: 'Run' | 'Note' | 'AskUser', use?: 'start') =>
      defineTool({
        name,
        description: name,
        schema: z.object({}),
        ...(use && { sandbox: use }),
        handler: async (_args: Record<string, never>, ctx: RouterContext) => {
          seen[name] = [...(seen[name] ?? []), ctx.sandboxId];
          if (name === 'AskUser') parked?.waitForInput();
          return { toolResponse: name, data: null };
        },
      });
    let parked: ReturnType<typeof createAgentStateManager> | undefined;
    const synced: string[] = [];
    const virtualFs = {
      ops: { resolveFileTree: async () => ({ fileTree: [] }) },
      ctx: {},
      fileChanges: {
        initial: 'none' as const,
        formatUnsynced: (files: readonly { path: string }[]) =>
          `left: ${files.map(({ path }) => path).join(', ')}`,
      },
      syncSandbox: async (sandboxId: string) => {
        synced.push(sandboxId);
        log.push({ op: 'syncSandbox', args: [sandboxId] });
        return {
          unsynced: [{ path: 'out/chart.png', reason: 'type' as const }],
        };
      },
    };
    const run = async (
      thread: ThreadInit,
      runAgent: RunAgentActivity<unknown>,
    ) => {
      const stateManager = createAgentStateManager({});
      parked = stateManager;
      const session = await createSession({
        systemPrompt: 'test',
        agentName: 'TestAgent',
        thread,
        runAgent,
        threadOps: ops,
        tools: {
          Note: tool('Note'),
          Run: tool('Run', 'start'),
          AskUser: tool('AskUser'),
        },
        buildContextMessage: () => 'go',
        sandboxOps,
        sandbox: { mode: 'lazy' },
        virtualFs,
      });
      await session.runSession({ stateManager });
      return stateManager;
    };

    await run(
      { mode: 'new', threadId: 'thread-1' },
      createScriptedRunAgent([
        {
          message: 'note',
          toolCalls: [{ id: 'tc-1', name: 'Note', args: {} }],
        },
        {
          message: 'run, then ask',
          toolCalls: [
            { id: 'tc-2', name: 'Run', args: {} },
            { id: 'tc-3', name: 'AskUser', args: {} },
          ],
        },
      ]),
    );

    // AskUser runs beside the start without waiting for it.
    expect(seen).toEqual({
      Note: [undefined],
      Run: ['sb-lazy'],
      AskUser: [undefined],
    });
    expect(created).toEqual(['sb-lazy']);
    expect(synced).toEqual(['sb-lazy']);
    expect(destroyed).toEqual(['sb-lazy']);
    const order = log.map(({ op }) => op);
    expect(order.indexOf('syncSandbox')).toBeLessThan(
      order.lastIndexOf('saveThreadState'),
    );

    const openingOfNext = async () => {
      log.length = 0;
      await run(
        { mode: 'continue', threadId: 'thread-1' },
        createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      );
      return log.find(({ op }) => op === 'appendHumanMessage')?.args[3];
    };

    expect(await openingOfNext()).toMatchObject({
      prefix: 'left: out/chart.png',
    });
    expect(await openingOfNext()).not.toHaveProperty('prefix');
    // Neither session made a call that needed a sandbox, so none was started.
    expect(created).toEqual(['sb-lazy']);
  });

  it("exits with 'waiting_for_input' when a tool parks the session", async () => {
    const { ops } = createMockThreadOps();
    let endReason: string | undefined;
    const capturedRef: {
      stateManager: ReturnType<typeof createAgentStateManager> | undefined;
    } = { stateManager: undefined };

    const waitTool = defineTool({
      name: 'AskUser' as const,
      description: 'asks user',
      schema: z.object({}),
      handler: async (_args: Record<string, never>, _ctx: RouterContext) => {
        capturedRef.stateManager?.waitForInput();
        return { toolResponse: 'Please provide input.', data: null };
      },
    });

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'Need user input',
          toolCalls: [{ id: 'tc-1', name: 'AskUser', args: {} }],
        },
      ]),
      threadOps: ops,
      tools: { AskUser: waitTool },
      buildContextMessage: () => 'go',
      hooks: {
        onSessionEnd: async ({ exitReason }) => {
          endReason = exitReason;
        },
      },
    });

    const stateManager = createAgentStateManager({});
    capturedRef.stateManager = stateManager;

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('waiting_for_input');
    expect(endReason).toBe('waiting_for_input');
    expect(stateManager.getStatus()).toBe('WAITING_FOR_INPUT');
  });

  it('continues looping when all tool calls in a turn are invalid', async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'bad calls',
          toolCalls: [
            { id: 'tc-1', name: 'Nonexistent', args: {} },
            { id: 'tc-2', name: 'AlsoNonexistent', args: {} },
          ],
        },
        {
          message: 'all done',
          toolCalls: [],
        },
      ]),
      threadOps: ops,
      tools: { Echo: createEchoTool() },
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('completed');
    expect(result.finalMessage).toBe('all done');

    const errorResults = log.filter((l) => {
      if (l.op !== 'appendToolResult') return false;
      const config = l.args[1] as ToolResultConfig;
      return (
        typeof config.content === 'string' &&
        config.content.includes('Invalid tool call')
      );
    });
    expect(errorResults).toHaveLength(2);
  });

  it('handles tool call with missing id gracefully', async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'no id',
          toolCalls: [{ name: 'Echo', args: { text: 'hello' } }],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Echo: createEchoTool() },
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });
    expect(result.exitReason).toBe('completed');

    const toolResults = log.filter((l) => l.op === 'appendToolResult');
    expect(toolResults.length).toBeGreaterThan(0);
  });

  it('completes immediately when no tools are registered even if rawToolCalls are returned', async () => {
    const { ops } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'I tried calling a tool',
          toolCalls: [{ id: 'tc-1', name: 'Something', args: {} }],
        },
      ]),
      threadOps: ops,
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('completed');
    expect(result.finalMessage).toBe('I tried calling a tool');
    expect(result.usage.turns).toBe(1);
  });

  it('session continues when tool handler throws and failure hook recovers', async () => {
    const { ops } = createMockThreadOps();

    const failTool = defineTool({
      name: 'Fail' as const,
      description: 'always fails',
      schema: z.object({}),
      handler: async (): Promise<ToolHandlerResponse<null>> => {
        throw new Error('tool exploded');
      },
    });

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'calling fail',
          toolCalls: [{ id: 'tc-1', name: 'Fail', args: {} }],
        },
        { message: 'recovered', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Fail: failTool },
      buildContextMessage: () => 'go',
      hooks: {
        onPostToolUseFailure: async () => ({
          fallbackContent: 'Tool failed, but recovered',
        }),
      },
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('completed');
    expect(result.finalMessage).toBe('recovered');
  });

  it('session completes when tool handler throws with no failure hook (error suppressed)', async () => {
    const { ops } = createMockThreadOps();
    let endReason: string | undefined;

    const failTool = defineTool({
      name: 'Fail' as const,
      description: 'always fails',
      schema: z.object({}),
      handler: async (): Promise<ToolHandlerResponse<null>> => {
        throw new Error('unrecoverable tool');
      },
    });

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'calling fail',
          toolCalls: [{ id: 'tc-1', name: 'Fail', args: {} }],
        },
      ]),
      threadOps: ops,
      tools: { Fail: failTool },
      buildContextMessage: () => 'go',
      hooks: {
        onSessionEnd: async ({ exitReason }) => {
          endReason = exitReason;
        },
      },
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });
    expect(result.exitReason).toBe('completed');
    expect(result.finalMessage).toBe('done');
    expect(endReason).toBe('completed');
  });

  it('passes metadata to session hooks', async () => {
    const { ops } = createMockThreadOps();
    let capturedStartMeta: Record<string, unknown> | undefined;
    let capturedEndMeta: Record<string, unknown> | undefined;

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      metadata: { env: 'test', version: 42 },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      hooks: {
        onSessionStart: async ({ metadata }) => {
          capturedStartMeta = metadata;
        },
        onSessionEnd: async ({ metadata }) => {
          capturedEndMeta = metadata;
        },
      },
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(capturedStartMeta).toEqual({ env: 'test', version: 42 });
    expect(capturedEndMeta).toEqual({ env: 'test', version: 42 });
  });

  it('propagates sandbox creation error', async () => {
    const { ops } = createMockThreadOps();

    const sandboxOps: SandboxOps = {
      createSandbox: async () => {
        throw new Error('sandbox creation failed');
      },
      destroySandbox: async () => undefined,
      snapshotSandbox: async () => ({
        sandboxId: 'sb-1',
        providerId: 'test',
        data: null,
        createdAt: new Date().toISOString(),
      }),
      forkSandbox: async () => 'forked-sandbox-id',
      restoreSandbox: async () => 'restored-sandbox-id',
      deleteSandboxSnapshot: async () => undefined,
      pauseSandbox: async () => undefined,
      resumeSandbox: async () => undefined,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      sandboxOps,
    });

    const stateManager = createAgentStateManager({});

    await expect(session.runSession({ stateManager })).rejects.toThrow(
      'sandbox creation failed',
    );
  });

  it('fork thread mode truncates the forked thread at fromMessageId when truncateAfterFork is set', async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: {
        mode: 'fork',
        threadId: 'parent-thread',
        truncateAfterFork: { fromMessageId: 'parent-asst-msg-1' },
      },
      runAgent: createScriptedRunAgent([
        { message: 'forked & continued', toolCalls: [] },
      ]),
      threadOps: ops,
      buildContextMessage: () => 'continue',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('completed');
    const forkedThreadId = result.threadId;
    expect(forkedThreadId).not.toBe('parent-thread');

    // Order matters: fork must happen before truncate, otherwise the
    // truncate would no-op against an empty thread.
    const forkIdx = log.findIndex((l) => l.op === 'forkThread');
    const truncIdx = log.findIndex((l) => l.op === 'truncateThread');
    expect(forkIdx).toBeGreaterThanOrEqual(0);
    expect(truncIdx).toBeGreaterThan(forkIdx);

    const truncOp = log[truncIdx];
    if (!truncOp) throw new Error('expected truncate op');
    expect(truncOp.args[0]).toBe(forkedThreadId);
    expect(truncOp.args[1]).toBe('parent-asst-msg-1');
  });

  it('fork thread mode forks into forkThreadId when the caller names it', async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: {
        mode: 'fork',
        threadId: 'parent-thread',
        forkThreadId: 'studio-fork-1',
      },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'continue',
    });

    const result = await session.runSession({
      stateManager: createAgentStateManager({}),
    });

    expect(result.threadId).toBe('studio-fork-1');
    expect(log.find((l) => l.op === 'forkThread')?.args).toEqual([
      'parent-thread',
      'studio-fork-1',
    ]);
  });

  it('a truncated fork forgets its file notices so its next turn tells the files again', async () => {
    const { ops, stateStore } = createMockThreadOps();
    stateStore.set('parent-thread', {
      tasks: [],
      custom: {},
      fileNotices: [
        { messageId: 'human-1', tree: [] },
        { messageId: 'human-2', upserted: [] },
      ],
    });

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: {
        mode: 'fork',
        threadId: 'parent-thread',
        truncateAfterFork: { fromMessageId: 'human-1' },
      },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'continue',
    });

    const result = await session.runSession({
      stateManager: createAgentStateManager({}),
    });

    expect(stateStore.get(result.threadId)?.fileNotices).toEqual([]);
    expect(stateStore.get('parent-thread')?.fileNotices).toHaveLength(2);
  });

  it('keeps a terminating tool on the last allowed turn completed', async () => {
    const { ops } = createMockThreadOps();
    const stateManager = createAgentStateManager({});
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      maxTurns: 1,
      threadOps: ops,
      runAgent: createScriptedRunAgent([
        {
          message: 'finished',
          toolCalls: [{ id: 'finish', name: 'Finish', args: {} }],
        },
      ]),
      tools: {
        Finish: defineTool({
          name: 'Finish',
          description: 'finish',
          schema: z.object({}),
          handler: () => {
            stateManager.complete();
            return { toolResponse: 'done', data: null };
          },
        }),
      },
      buildContextMessage: () => 'go',
    });

    expect(await session.runSession({ stateManager })).toMatchObject({
      status: 'COMPLETED',
      exitReason: 'completed',
      usage: { turns: 1 },
    });
  });

  it('processes tools sequentially when processToolsInParallel is false', async () => {
    const { ops } = createMockThreadOps();
    const order: string[] = [];

    const slowTool = defineTool({
      name: 'Slow' as const,
      description: 'slow',
      schema: z.object({ id: z.string() }),
      handler: async (args: { id: string }) => {
        order.push(`start-${args.id}`);
        await new Promise((r) => setTimeout(r, 10));
        order.push(`end-${args.id}`);
        return { toolResponse: 'ok', data: null };
      },
    });

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      processToolsInParallel: false,
      runAgent: createScriptedRunAgent([
        {
          message: 'two calls',
          toolCalls: [
            { id: 'tc-1', name: 'Slow', args: { id: 'a' } },
            { id: 'tc-2', name: 'Slow', args: { id: 'b' } },
          ],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Slow: slowTool },
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(order).toEqual(['start-a', 'end-a', 'start-b', 'end-b']);
  });

  it('processes valid tool calls even when some are unknown in same turn', async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'mixed',
          toolCalls: [
            { id: 'tc-1', name: 'Echo', args: { text: 'valid' } },
            { id: 'tc-2', name: 'Unknown', args: {} },
          ],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Echo: createEchoTool() },
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });
    expect(result.exitReason).toBe('completed');

    const toolResults = log.filter((l) => l.op === 'appendToolResult');
    const echoResult = toolResults.find((l) => {
      const config = l.args[1] as ToolResultConfig;
      return config.toolName === 'Echo';
    });
    expect(echoResult).toBeDefined();
    if (echoResult) {
      expect((echoResult.args[1] as ToolResultConfig).content).toBe(
        'Echo: valid',
      );
    }

    const unknownResult = toolResults.find((l) => {
      const config = l.args[1] as ToolResultConfig;
      return config.toolName === 'Unknown';
    });
    expect(unknownResult).toBeDefined();
    const unknownContent = unknownResult
      ? (unknownResult.args[1] as ToolResultConfig).content
      : undefined;
    expect(
      typeof unknownContent === 'string' &&
        unknownContent.includes('Invalid tool call'),
    ).toBe(true);
  });

  it('handles buildContextMessage returning SDK-native content array', async () => {
    type TestContent = string | { type: string; [key: string]: unknown }[];
    const log: { op: string; args: unknown[] }[] = [];
    const ops = toActivityInterface<TestContent>({
      initializeThread: async (threadId) => {
        log.push({ op: 'initializeThread', args: [threadId] });
      },
      appendHumanMessage: async (threadId, id, appendedContent) => {
        log.push({
          op: 'appendHumanMessage',
          args: [threadId, id, appendedContent],
        });
      },
      appendToolResult: async (id, config) => {
        log.push({ op: 'appendToolResult', args: [id, config] });
      },
      appendSystemMessage: async (threadId, id, messageContent) => {
        log.push({
          op: 'appendSystemMessage',
          args: [threadId, id, messageContent],
        });
      },
      appendAgentMessage: async (threadId, id, message) => {
        log.push({ op: 'appendAgentMessage', args: [threadId, id, message] });
      },
      forkThread: async (source, target) => {
        log.push({ op: 'forkThread', args: [source, target] });
      },
      truncateThread: async (threadId, messageId) => {
        log.push({ op: 'truncateThread', args: [threadId, messageId] });
      },
      discardMessage: async (threadId, messageId) => {
        log.push({ op: 'discardMessage', args: [threadId, messageId] });
      },
      loadThreadState: async (threadId) => {
        log.push({ op: 'loadThreadState', args: [threadId] });
        return { adapter: 'test', state: null };
      },
      saveThreadState: async (threadId, state) => {
        log.push({ op: 'saveThreadState', args: [threadId, state] });
      },
      hydrateThread: async (threadId) => {
        log.push({ op: 'hydrateThread', args: [threadId] });
      },
      flushThread: async (threadId) => {
        log.push({ op: 'flushThread', args: [threadId] });
      },
    });

    const session = await createSession<
      Record<string, never>,
      unknown,
      TestContent
    >({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => [
        { type: 'text', text: 'Hello' },
        { type: 'image_url', url: 'https://example.com/img.png' },
      ],
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    const humanOps = log.filter((l) => l.op === 'appendHumanMessage');
    expect(humanOps).toHaveLength(1);
    const humanOp = humanOps[0];
    if (!humanOp) throw new Error('expected human op');
    const content = humanOp.args[2];
    expect(Array.isArray(content)).toBe(true);
    const firstContent = (content as { type: string }[])[0];
    if (!firstContent) throw new Error('expected content item');
    expect(firstContent.type).toBe('text');
  });

  it('onSessionEnd receives correct turns count', async () => {
    const { ops } = createMockThreadOps();
    let endTurns: number | undefined;

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 't1',
          toolCalls: [{ id: 'tc-1', name: 'Echo', args: { text: 'a' } }],
        },
        {
          message: 't2',
          toolCalls: [{ id: 'tc-2', name: 'Echo', args: { text: 'b' } }],
        },
        { message: 'final', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Echo: createEchoTool() },
      buildContextMessage: () => 'go',
      hooks: {
        onSessionEnd: async ({ turns }) => {
          endTurns = turns;
        },
      },
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(endTurns).toBe(3);
  });

  it('calls thread operations in correct order: system → human → [loop]', async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'System prompt here',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 't1',
          toolCalls: [{ id: 'tc-1', name: 'Echo', args: { text: 'a' } }],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Echo: createEchoTool() },
      buildContextMessage: () => 'context message',
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    const opNames = log.map((l) => l.op);
    const systemIdx = opNames.indexOf('appendSystemMessage');
    const humanIdx = opNames.indexOf('appendHumanMessage');
    const toolResultIdx = opNames.indexOf('appendToolResult');

    expect(systemIdx).toBeLessThan(humanIdx);
    expect(humanIdx).toBeLessThan(toolResultIdx);
  });

  it('exits with max_turns when maxTurns is 0', async () => {
    const { ops } = createMockThreadOps();
    const onSessionExit = vi.fn();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      maxTurns: 0,
      onSessionExit,
      runAgent: createScriptedRunAgent([]),
      threadOps: ops,
      tools: { Echo: createEchoTool() },
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('max_turns');
    expect(result.status).toBe('FAILED');
    expect(stateManager.getStatus()).toBe('FAILED');
    expect(onSessionExit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'FAILED', exitReason: 'max_turns' }),
    );
    expect(result.usage.turns).toBe(0);
    expect(result.finalMessage).toBeNull();
  });

  it('returns sandboxId from runSession when sandbox is created', async () => {
    const { ops } = createMockThreadOps();

    const sandboxOps: SandboxOps = {
      createSandbox: async () => ({ sandboxId: 'sb-created' }),
      destroySandbox: async () => undefined,
      pauseSandbox: async () => undefined,
      resumeSandbox: async () => undefined,
      snapshotSandbox: async () => ({
        sandboxId: 'sb-1',
        providerId: 'test',
        data: null,
        createdAt: new Date().toISOString(),
      }),
      forkSandbox: async () => 'forked-sb',
      restoreSandbox: async () => 'restored-sb',
      deleteSandboxSnapshot: async () => undefined,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      sandboxOps,
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });
    expect((result as { sandboxId?: string }).sandboxId).toBe('sb-created');
  });

  it('returns inherited sandboxId from runSession', async () => {
    const { ops } = createMockThreadOps();

    const sandboxOps: SandboxOps = {
      createSandbox: async () => ({ sandboxId: 'sb' }),
      destroySandbox: async () => undefined,
      pauseSandbox: async () => undefined,
      resumeSandbox: async () => undefined,
      snapshotSandbox: async () => ({
        sandboxId: 'sb',
        providerId: 'test',
        data: null,
        createdAt: new Date().toISOString(),
      }),
      forkSandbox: async () => 'forked-sb',
      restoreSandbox: async () => 'restored-sb',
      deleteSandboxSnapshot: async () => undefined,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      sandbox: { mode: 'inherit', sandboxId: 'inherited-sb' },
      sandboxOps,
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });
    expect((result as { sandboxId?: string }).sandboxId).toBe('inherited-sb');
  });

  it('forks sandbox when sandbox init mode is fork', async () => {
    const { ops } = createMockThreadOps();
    const sandboxLog: string[] = [];

    const sandboxOps: SandboxOps = {
      createSandbox: async () => {
        sandboxLog.push('create');
        return { sandboxId: 'new-sb' };
      },
      destroySandbox: async (id: string) => {
        sandboxLog.push(`destroy:${id}`);
      },
      pauseSandbox: async () => undefined,
      resumeSandbox: async () => undefined,
      snapshotSandbox: async () => ({
        sandboxId: 'sb-1',
        providerId: 'test',
        data: null,
        createdAt: new Date().toISOString(),
      }),
      forkSandbox: async (id: string) => {
        sandboxLog.push(`fork:${id}`);
        return `forked-from-${id}`;
      },
      restoreSandbox: async () => 'restored-sb',
      deleteSandboxSnapshot: async () => undefined,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      sandboxOps,
      sandbox: { mode: 'fork', sandboxId: 'paused-sb-1' },
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(sandboxLog).toContain('fork:paused-sb-1');
    expect(sandboxLog).not.toContain('create');
    expect((result as { sandboxId?: string }).sandboxId).toBe(
      'forked-from-paused-sb-1',
    );
    expect(sandboxLog).toContain('destroy:forked-from-paused-sb-1');
  });

  it('pauses sandbox on exit when sandboxShutdown is pause', async () => {
    const { ops } = createMockThreadOps();
    const sandboxLog: string[] = [];

    const sandboxOps: SandboxOps = {
      createSandbox: async () => ({ sandboxId: 'sb-pause-test' }),
      destroySandbox: async (id: string) => {
        sandboxLog.push(`destroy:${id}`);
      },
      pauseSandbox: async (id: string) => {
        sandboxLog.push(`pause:${id}`);
      },
      resumeSandbox: async () => undefined,
      snapshotSandbox: async () => ({
        sandboxId: 'sb-1',
        providerId: 'test',
        data: null,
        createdAt: new Date().toISOString(),
      }),
      forkSandbox: async () => 'forked-sb',
      restoreSandbox: async () => 'restored-sb',
      deleteSandboxSnapshot: async () => undefined,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      sandboxOps,
      sandboxShutdown: 'pause',
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(sandboxLog).toContain('pause:sb-pause-test');
    expect(sandboxLog).not.toContain('destroy:sb-pause-test');
  });

  it('throws when sandbox fork mode is set without sandboxOps', async () => {
    const { ops } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      sandbox: { mode: 'fork', sandboxId: 'prev-sb' },
    });

    const stateManager = createAgentStateManager({});

    await expect(session.runSession({ stateManager })).rejects.toThrow(
      'No sandboxOps provided — cannot fork sandbox',
    );
  });

  it('does not return sandboxId when no sandbox is configured', async () => {
    const { ops } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });
    expect((result as { sandboxId?: string }).sandboxId).toBeUndefined();
  });

  it('pauses sandbox even when session fails if sandboxShutdown is pause', async () => {
    const { ops } = createMockThreadOps();
    const sandboxLog: string[] = [];

    const sandboxOps: SandboxOps = {
      createSandbox: async () => ({ sandboxId: 'sb-err' }),
      destroySandbox: async (id: string) => {
        sandboxLog.push(`destroy:${id}`);
      },
      pauseSandbox: async (id: string) => {
        sandboxLog.push(`pause:${id}`);
      },
      resumeSandbox: async () => undefined,
      snapshotSandbox: async () => ({
        sandboxId: 'sb-1',
        providerId: 'test',
        data: null,
        createdAt: new Date().toISOString(),
      }),
      forkSandbox: async () => 'forked-sb',
      restoreSandbox: async () => 'restored-sb',
      deleteSandboxSnapshot: async () => undefined,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: async () => {
        throw new Error('crash');
      },
      threadOps: ops,
      buildContextMessage: () => 'go',
      sandboxOps,
      sandboxShutdown: 'pause',
    });

    const stateManager = createAgentStateManager({});

    await expect(session.runSession({ stateManager })).rejects.toThrow('crash');

    expect(sandboxLog).toContain('pause:sb-err');
    expect(sandboxLog).not.toContain('destroy:sb-err');
  });

  it('keeps sandbox running on error when sandboxShutdown is keep-until-parent-close', async () => {
    const { ops } = createMockThreadOps();
    const sandboxLog: string[] = [];

    const sandboxOps: SandboxOps = {
      createSandbox: async () => ({ sandboxId: 'sb-keep-err' }),
      destroySandbox: async (id: string) => {
        sandboxLog.push(`destroy:${id}`);
      },
      pauseSandbox: async (id: string) => {
        sandboxLog.push(`pause:${id}`);
      },
      resumeSandbox: async () => undefined,
      snapshotSandbox: async () => ({
        sandboxId: 'sb-1',
        providerId: 'test',
        data: null,
        createdAt: new Date().toISOString(),
      }),
      forkSandbox: async () => 'forked-sb',
      restoreSandbox: async () => 'restored-sb',
      deleteSandboxSnapshot: async () => undefined,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: async () => {
        throw new Error('crash');
      },
      threadOps: ops,
      buildContextMessage: () => 'go',
      sandboxOps,
      sandboxShutdown: 'keep-until-parent-close',
    });

    const stateManager = createAgentStateManager({});

    await expect(session.runSession({ stateManager })).rejects.toThrow('crash');

    expect(sandboxLog).not.toContain('pause:sb-keep-err');
    expect(sandboxLog).not.toContain('destroy:sb-keep-err');
  });

  it('calls resumeSandbox when sandbox mode is continue with pause-until-parent-close', async () => {
    const { ops } = createMockThreadOps();
    const sandboxLog: string[] = [];

    const sandboxOps: SandboxOps = {
      createSandbox: async () => ({ sandboxId: 'new-sb' }),
      destroySandbox: async (id: string) => {
        sandboxLog.push(`destroy:${id}`);
      },
      pauseSandbox: async (id: string) => {
        sandboxLog.push(`pause:${id}`);
      },
      resumeSandbox: async (id: string) => {
        sandboxLog.push(`resume:${id}`);
      },
      snapshotSandbox: async () => ({
        sandboxId: 'sb-1',
        providerId: 'test',
        data: null,
        createdAt: new Date().toISOString(),
      }),
      forkSandbox: async () => 'forked-sb',
      restoreSandbox: async () => 'restored-sb',
      deleteSandboxSnapshot: async () => undefined,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      sandboxOps,
      sandbox: { mode: 'continue', sandboxId: 'paused-sb' },
      sandboxShutdown: 'pause-until-parent-close',
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(sandboxLog).toContain('resume:paused-sb');
    expect(sandboxLog).toContain('pause:paused-sb');
  });

  it('skips resumeSandbox when sandbox mode is continue with keep-until-parent-close', async () => {
    const { ops } = createMockThreadOps();
    const sandboxLog: string[] = [];

    const sandboxOps: SandboxOps = {
      createSandbox: async () => ({ sandboxId: 'new-sb' }),
      destroySandbox: async (id: string) => {
        sandboxLog.push(`destroy:${id}`);
      },
      pauseSandbox: async (id: string) => {
        sandboxLog.push(`pause:${id}`);
      },
      resumeSandbox: async (id: string) => {
        sandboxLog.push(`resume:${id}`);
      },
      snapshotSandbox: async () => ({
        sandboxId: 'sb-1',
        providerId: 'test',
        data: null,
        createdAt: new Date().toISOString(),
      }),
      forkSandbox: async () => 'forked-sb',
      restoreSandbox: async () => 'restored-sb',
      deleteSandboxSnapshot: async () => undefined,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      sandboxOps,
      sandbox: { mode: 'continue', sandboxId: 'kept-sb' },
      sandboxShutdown: 'keep-until-parent-close',
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(sandboxLog).not.toContain('resume:kept-sb');
    expect(sandboxLog).not.toContain('pause:kept-sb');
    expect(sandboxLog).not.toContain('destroy:kept-sb');
  });

  it('reuses the assistantMessageId on rewind even with sibling tool calls', async () => {
    const { ops, log } = createMockThreadOps();

    let rewindFired = false;

    const siblingTool = defineTool({
      name: 'Sibling' as const,
      description: 'sibling',
      schema: z.object({}),
      handler: async () => ({ toolResponse: 'sibling-ok', data: null }),
    });

    const rewindTool = defineTool({
      name: 'Rewind' as const,
      description: 'rewinds',
      schema: z.object({}),
      handler: async () => {
        if (!rewindFired) {
          rewindFired = true;
          return { toolResponse: 'ignored', data: null, rewind: true };
        }
        return { toolResponse: 'ok', data: null };
      },
    });

    const assistantIds: string[] = [];
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent(
        [
          {
            message: 'parallel',
            toolCalls: [
              { id: 'tc-sibling', name: 'Sibling', args: {} },
              { id: 'tc-rewind', name: 'Rewind', args: {} },
            ],
          },
          { message: 'done', toolCalls: [] },
        ],
        assistantIds,
      ),
      threadOps: ops,
      tools: { Rewind: rewindTool, Sibling: siblingTool },
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('completed');

    // No explicit truncate from the session — the invoker will do it
    // on entry using the reused assistantMessageId.
    const truncateOps = log.filter((l) => l.op === 'truncateThread');
    expect(truncateOps).toHaveLength(0);

    // The rewound turn and its retry share one assistantMessageId; the
    // final `done` turn gets a fresh one.
    expect(assistantIds).toHaveLength(2);
    expect(assistantIds[0]).toBe(assistantIds[1]);

    // Rewinding tool never appends its own result.
    const rewindResultAppends = log.filter((l) => {
      if (l.op !== 'appendToolResult') return false;
      const config = l.args[1] as ToolResultConfig;
      return config.toolCallId === 'tc-rewind';
    });
    expect(rewindResultAppends).toHaveLength(0);

    // Two assistant messages expected: one from the rewound turn, one
    // from the successful retry — sharing the same id.
    const agentAppends = log.filter((l) => l.op === 'appendAgentMessage');
    expect(agentAppends).toHaveLength(2);
    expect(agentAppends[0]?.args[1]).toBe(agentAppends[1]?.args[1]);
  });

  it('bails out with max_turns when a tool keeps requesting rewind', async () => {
    const { ops, log } = createMockThreadOps();

    let attempts = 0;
    const alwaysRewind = defineTool({
      name: 'AlwaysRewind' as const,
      description: 'always rewinds',
      schema: z.object({}),
      handler: async () => {
        attempts += 1;
        return { toolResponse: 'ignored', data: null, rewind: true };
      },
    });

    const assistantIds: string[] = [];
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      maxTurns: 3,
      runAgent: createScriptedRunAgent(
        [
          {
            message: 't1',
            toolCalls: [{ id: 'tc-1', name: 'AlwaysRewind', args: {} }],
          },
          {
            message: 't2',
            toolCalls: [{ id: 'tc-2', name: 'AlwaysRewind', args: {} }],
          },
          {
            message: 't3',
            toolCalls: [{ id: 'tc-3', name: 'AlwaysRewind', args: {} }],
          },
          {
            message: 't4',
            toolCalls: [{ id: 'tc-4', name: 'AlwaysRewind', args: {} }],
          },
        ],
        assistantIds,
      ),
      threadOps: ops,
      tools: { AlwaysRewind: alwaysRewind },
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('max_turns');
    expect(result.usage.turns).toBe(3);
    expect(result.status).toBe('FAILED');
    expect(attempts).toBe(3);

    // Session does not issue explicit truncates; invoker-side
    // truncation isn't visible here because runAgent is mocked.
    const truncateOps = log.filter((l) => l.op === 'truncateThread');
    expect(truncateOps).toHaveLength(0);

    // Every attempt reuses the same assistantMessageId — the LLM call
    // truncates-from-id on each replay.
    expect(assistantIds).toHaveLength(3);
    expect(new Set(assistantIds).size).toBe(1);
  });

  it('exposes one named tool per configured subagent', async () => {
    const { ops } = createMockThreadOps();
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-named-tools' },
      runAgent: createScriptedRunAgent([]),
      threadOps: ops,
      subagents: [
        {
          agentName: 'ResearcherAgent',
          description: 'Researches',
          workflow: async () => ({
            toolResponse: 'ok',
            data: null,
            threadId: 't-1',
          }),
        },
        {
          agentName: 'WriterAgent',
          description: 'Writes',
          workflow: async () => ({
            toolResponse: 'ok',
            data: null,
            threadId: 't-2',
          }),
        },
      ],
      buildContextMessage: () => 'go',
    });
    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(
      stateManager
        .getCurrentState()
        .tools.map((tool) => tool.name)
        .sort(),
    ).toEqual(['ResearcherAgent', 'WriterAgent']);
  });

  it('throws when a subagent tool collides with a session tool', async () => {
    const { ops } = createMockThreadOps();
    await expect(
      createSession({
        agentName: 'TestAgent',
        thread: { mode: 'new', threadId: 'thread-1' },
        runAgent: createScriptedRunAgent([]),
        threadOps: ops,
        tools: { Echo: createEchoTool() },
        subagents: [
          {
            agentName: 'Echo',
            description: 'collides with Echo tool',
            workflow: async () => ({
              toolResponse: 'ok',
              data: null,
              threadId: 't-1',
            }),
          },
        ],
        buildContextMessage: () => 'go',
      }),
    ).rejects.toThrow('collides with an existing session tool');
  });

  it('throws when a subagent tool collides with ReadSkill', async () => {
    const { ops } = createMockThreadOps();
    await expect(
      createSession({
        agentName: 'TestAgent',
        thread: { mode: 'new', threadId: 'thread-1' },
        runAgent: createScriptedRunAgent([]),
        threadOps: ops,
        subagents: [
          {
            agentName: 'ReadSkill',
            description: 'collides with the skill tool',
            workflow: async () => ({
              toolResponse: 'ok',
              data: null,
              threadId: 't-1',
            }),
          },
        ],
        skills: [
          {
            name: 'test-skill',
            description: 'Test',
            instructions: 'Do test',
          },
        ],
        buildContextMessage: () => 'go',
      }),
    ).rejects.toThrow('collides with an existing session tool');
  });
});

describe('createSession memory', () => {
  const memoryFile = {
    id: 'f1',
    path: 'memory/MEMORY.md',
    version: 'v1',
    text: 'Dates are DD/MM/YYYY.',
  };
  const start = (
    ops: ReturnType<typeof createMockThreadOps>['ops'],
    extra: Partial<Parameters<typeof createSession>[0]> = {},
  ) =>
    createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      virtualFs: {
        ops: {
          resolveFileTree: async () => ({
            fileTree: [
              {
                id: 'e1',
                path: '/evidence.pdf',
                size: 1,
                mtime: '2026-01-01T00:00:00.000Z',
                metadata: {},
              },
            ],
          }),
        },
        ctx: {},
        fileChanges: {},
      },
      ...extra,
    });

  it('leads the opening message with memory as a run message, ahead of the file tree, and reports what it loaded', async () => {
    const { ops, log, stateStore } = createMockThreadOps();
    const onSessionExit = vi.fn();
    const session = await start(ops, {
      memory: {
        ops: { loadMemory: async () => ({ files: [memoryFile] }) },
        ctx: {},
      },
      onSessionExit,
    });

    await session.runSession({ stateManager: createAgentStateManager({}) });

    const opening = log.find((entry) => entry.op === 'appendHumanMessage');
    const prefix =
      (opening?.args[3] as { prefix: string } | undefined)?.prefix ?? '';
    expect(prefix).toMatch(/^<run_message>[^<]*<memory>/);
    expect(prefix).toContain('Dates are DD/MM/YYYY.');
    expect(prefix.indexOf('<available_files>')).toBeGreaterThan(
      prefix.indexOf('</run_message>'),
    );
    expect(stateStore.get('thread-1')?.memoryNotices).toEqual([
      {
        messageId: opening?.args[1],
        files: [{ id: 'f1', path: 'memory/MEMORY.md', version: 'v1' }],
      },
    ]);
    expect(onSessionExit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        memory: {
          files: [{ id: 'f1', path: 'memory/MEMORY.md', version: 'v1' }],
        },
      }),
    );
  });

  it('leaves the opening message and the slice as they were without memory', async () => {
    const { ops, log, stateStore } = createMockThreadOps();
    const onSessionExit = vi.fn();
    const session = await start(ops, { onSessionExit });

    await session.runSession({ stateManager: createAgentStateManager({}) });

    const opening = log.find((entry) => entry.op === 'appendHumanMessage');
    const prefix =
      (opening?.args[3] as { prefix: string } | undefined)?.prefix ?? '';
    expect(prefix.startsWith('<available_files>')).toBe(true);
    expect(stateStore.get('thread-1')).not.toHaveProperty('memoryNotices');
    expect(onSessionExit.mock.calls[0]?.[0]).not.toHaveProperty('memory');
  });
});

describe('createSession sandbox sync', () => {
  it("counts what the sync stored as the model's own, so the next session is not told of it as a change", async () => {
    const { ops, log } = createMockThreadOps();
    const file = (id: string, path: string) => ({
      id,
      path,
      size: 1,
      mtime: '2026-01-01T00:00:00.000Z',
      version: 'v1',
      metadata: {},
    });
    let stored = false;
    const run = async (thread: ThreadInit) => {
      const session = await createSession({
        systemPrompt: 'test',
        agentName: 'TestAgent',
        thread,
        runAgent: createScriptedRunAgent([]),
        threadOps: ops,
        buildContextMessage: () => 'go',
        sandboxOps: {
          createSandbox: async () => ({ sandboxId: 'sb-1' }),
          destroySandbox: async () => undefined,
        } as unknown as SandboxOps,
        virtualFs: {
          syncSandbox: async () => {
            stored = true;
            return {
              fileWrites: {
                written: [{ id: 'w1', version: 'v1' }],
                removed: [],
              },
              unsynced: [],
            };
          },
          ops: {
            resolveFileTree: async () => ({
              fileTree: [
                file('e1', '/evidence.pdf'),
                ...(stored ? [file('w1', '/working-files/rows.py')] : []),
              ],
            }),
          },
          ctx: {},
          fileChanges: {},
        },
      });
      await session.runSession({ stateManager: createAgentStateManager({}) });
    };

    await run({ mode: 'new', threadId: 'thread-1' });
    log.length = 0;
    await run({ mode: 'continue', threadId: 'thread-1' });

    const opening = log.find(({ op }) => op === 'appendHumanMessage');
    expect(opening?.args[3]).not.toHaveProperty('prefix');
  });
});

describe('createSession model route', () => {
  beforeEach(() => {
    idCounter = 0;
  });

  /**
   * Two turns (an Echo call, then a final answer). Records the route each
   * call was handed and answers every call as served by `servedBy`.
   */
  function createRoutedRunAgent(servedBy: ModelRoute | undefined) {
    const routesSeen: (ModelRoute | undefined)[] = [];
    const turns: TurnScript[] = [
      {
        message: 'echo first',
        toolCalls: [{ id: 'tc-1', name: 'Echo', args: { text: 'hi' } }],
      },
      { message: 'done', toolCalls: [] },
    ];
    const runAgent: RunAgentActivity<unknown> = async (config) => {
      routesSeen.push(config.modelRoute);
      const turn = turns[routesSeen.length - 1] ?? turns[1];
      return {
        message: turn?.message,
        rawToolCalls: turn?.toolCalls ?? [],
        ...(servedBy && { modelRoute: config.modelRoute ?? servedBy }),
      };
    };
    return { runAgent, routesSeen };
  }

  async function run(
    thread: ThreadInit,
    runAgent: RunAgentActivity<unknown>,
    ops: ReturnType<typeof createMockThreadOps>['ops'],
  ) {
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread,
      runAgent,
      threadOps: ops,
      tools: { Echo: createEchoTool() },
      buildContextMessage: () => 'go',
    });
    return session.runSession({
      stateManager: createAgentStateManager({}),
    });
  }

  it('fixes a new thread to the route that served its first call', async () => {
    const { ops, stateStore } = createMockThreadOps();
    const { runAgent, routesSeen } = createRoutedRunAgent('fallback');

    await run({ mode: 'new', threadId: 'thread-1' }, runAgent, ops);

    expect(routesSeen).toEqual([undefined, 'fallback']);
    expect(stateStore.get('thread-1')?.modelRoute).toBe('fallback');
  });

  it('fixes a new thread to the primary when the invoker names no route', async () => {
    const { ops } = createMockThreadOps();
    const { runAgent, routesSeen } = createRoutedRunAgent(undefined);

    await run({ mode: 'new', threadId: 'thread-1' }, runAgent, ops);

    expect(routesSeen).toEqual([undefined, 'primary']);
  });

  it('keeps a continued thread saved without a route on the primary', async () => {
    const { ops, stateStore } = createMockThreadOps();
    stateStore.set('thread-1', { tasks: [], custom: {} });
    const { runAgent, routesSeen } = createRoutedRunAgent('fallback');

    await run({ mode: 'continue', threadId: 'thread-1' }, runAgent, ops);

    expect(routesSeen).toEqual(['primary', 'primary']);
  });

  it('keeps a fork of a fallback thread on the fallback', async () => {
    const { ops, stateStore } = createMockThreadOps();
    stateStore.set('parent-thread', {
      tasks: [],
      custom: {},
      modelRoute: 'fallback',
    });
    const { runAgent, routesSeen } = createRoutedRunAgent('primary');

    const result = await run(
      { mode: 'fork', threadId: 'parent-thread' },
      runAgent,
      ops,
    );

    expect(routesSeen).toEqual(['fallback', 'fallback']);
    expect(stateStore.get(result.threadId)?.modelRoute).toBe('fallback');
  });
});
