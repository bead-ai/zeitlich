import {
  decodeFailure,
  toApplicationFailure,
} from '../../errors-temporal/index.ts';
import { BusinessFailure } from '../../shared/errors/index.ts';

import type { BrowserSessionOps } from '../browser/types.ts';
import type { LineageInit } from '../lifecycle.ts';
import type { SidecarActivity } from '../model/sidecar.ts';
import type { RunAgentActivity } from '../model/types.ts';
import type { SandboxOps } from '../sandbox/types.ts';
import type {
  PersistedThreadState,
  PersistedThreadStateChanges,
} from '../state/types.ts';
import {
  applyStateChanges,
  isStateChanges,
  omitStateFields,
} from '../thread/state-changes.ts';
import type { RawToolCall, ToolMap } from '../tool-router/types.ts';
import type { TokenUsage, ToolResultConfig, UsageByModel } from '../types.ts';
import type { SessionConfig, SidecarConfig, ThreadOps } from './types.ts';

import {
  ActivityFailure,
  CancelledFailure,
  ApplicationFailure as RealApplicationFailure,
  RetryState,
} from '@temporalio/common';
import type { ActivityInterfaceFor } from '@temporalio/workflow';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

let idCounter = 0;
const { LOG_WARN } = vi.hoisted(() => ({ LOG_WARN: vi.fn() }));
const build = vi.hoisted(() => ({ id: undefined as string | undefined }));
const runGroup = vi.hoisted(() => ({
  searchAttributes: {},
  upserts: [] as Record<string, unknown>[],
  starter: undefined as { workflowId: string; runId: string } | undefined,
}));

/** Query/update/signal handlers by name, as the latest session registered them. */
const { SESSION_HANDLERS } = vi.hoisted(() => ({
  SESSION_HANDLERS: new Map<string, (...args: never[]) => unknown>(),
}));

/** Each child stays unresolved until a test settles it. */
const { BACKGROUND_CHILDREN } = vi.hoisted(() => ({
  BACKGROUND_CHILDREN: new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: unknown) => void }
  >(),
}));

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
    static current: MockCancellationScope | undefined;
    readonly childRejects = new Set<(err: unknown) => void>();
    cancellable: boolean;
    constructor(opts?: { cancellable?: boolean }) {
      this.cancellable = opts?.cancellable ?? true;
    }
    async run<T>(fn: () => Promise<T>): Promise<T> {
      const previous = MockCancellationScope.current;
      MockCancellationScope.current = this;
      try {
        return fn();
      } finally {
        MockCancellationScope.current = previous;
      }
    }
    cancel(): void {
      for (const reject of this.childRejects) {
        reject(new CancelledFailure('Child workflow cancelled'));
      }
    }
    static nonCancellable<T>(fn: () => Promise<T>): Promise<T> {
      return new MockCancellationScope({ cancellable: false }).run(fn);
    }
  }
  return {
    proxyActivities: <T>() => ({}) as T,
    // The state this waits on is set by promise continuations, so drain
    // microtasks rather than answering from one synchronous check.
    condition: async (fn: () => boolean) => {
      if (fn()) return;
      for (let i = 0; i < 200; i++) {
        await Promise.resolve();
        if (fn()) return;
      }
      throw new Error('condition predicate was not satisfied');
    },
    defineUpdate: (name: string) => ({ __type: 'update', name }),
    defineQuery: (name: string) => ({ __type: 'query', name }),
    defineSignal: (name: string) => ({ __type: 'signal', name }),
    setHandler: (
      def: { name: string },
      handler: (...args: never[]) => unknown,
    ) => {
      SESSION_HANDLERS.set(def.name, handler);
    },
    startChild: async (_wf: unknown, opts: { workflowId: string }) => {
      let resolve!: (value: unknown) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<unknown>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      BACKGROUND_CHILDREN.set(opts.workflowId, { resolve, reject });
      MockCancellationScope.current?.childRejects.add(reject);
      return {
        workflowId: opts.workflowId,
        firstExecutionRunId: `${opts.workflowId}-run`,
        result: () => promise,
      };
    },
    workflowInfo: () => ({
      taskQueue: 'default-queue',
      workflowId: 'wf-1',
      runId: 'wf-1-run',
      workflowType: 'TestWorkflow',
      currentBuildId: build.id,
      searchAttributes: runGroup.searchAttributes,
      ...(runGroup.starter && {
        parent: runGroup.starter,
        root: runGroup.starter,
      }),
    }),
    upsertSearchAttributes: (attributes: Record<string, unknown>) => {
      runGroup.upserts.push(attributes);
    },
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
      warn: LOG_WARN,
      error: () => undefined,
    },
  };
});

import { ACTION_LOG_LIFECYCLE_KINDS } from '../action-log/resolve.ts';
import type {
  ActionLogConfig,
  ActionLogEntry,
  ActionLogRelay,
} from '../action-log/types.ts';
import { defineSystemPrompt, defineUserPrompt } from '../prompt/sections.ts';
import type { SidecarGuidance } from '../sidecar/guidance.ts';
import type { SidecarTurnRange } from '../sidecar/prompt.ts';
import { SIDECAR_PROMPT_VERSION } from '../sidecar/prompt.ts';
import {
  DEFAULT_SIDECAR_FINAL_MAX_TOKENS,
  sidecarContextsFor,
} from '../sidecar/record.ts';
import { SIDECAR_ANALYSIS_TOOL, SIDECAR_NOTE_TOOL } from '../sidecar/tools.ts';
import { createAgentStateManager } from '../state/manager.ts';
import type { SubagentConfig } from '../subagent/types.ts';
import { defineTool, STOPPED_CALL_REASON } from '../tool-router/router.ts';
import type {
  RouterContext,
  ToolHandlerResponse,
} from '../tool-router/types.ts';
import { VirtualFileSystem } from '../virtual-fs/filesystem.ts';
import { createSession } from './session.ts';

function at<T>(arr: T[], index: number): T {
  const val = arr[index];
  if (val === undefined) throw new Error(`Index ${index} out of bounds`);
  return val;
}

function toActivityInterface(raw: ThreadOps): ActivityInterfaceFor<ThreadOps> {
  const result = {} as Record<string, unknown>;
  for (const [key, fn] of Object.entries(raw)) {
    const wrapped = (...args: unknown[]) =>
      (fn as (...a: unknown[]) => unknown)(...args);
    wrapped.executeWithOptions = (_opts: unknown, args: unknown[]) =>
      (fn as (...a: unknown[]) => unknown)(...args);
    result[key] = wrapped;
  }
  return result as ActivityInterfaceFor<ThreadOps>;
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
        args: [threadId, id, content, options],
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
    // Logs the slice the save leaves stored, then what was sent.
    saveThreadState: async (threadId, state) => {
      const saved = isStateChanges(state)
        ? applyStateChanges(stateStore.get(threadId) ?? null, state)
        : { state };
      if ('conflicts' in saved) return { conflicts: saved.conflicts };
      log.push({ op: 'saveThreadState', args: [threadId, saved.state, state] });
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

interface TurnScript {
  message: unknown;
  text?: string;
  toolCalls: RawToolCall[];
  usage?: TokenUsage;
  model?: string;
  failedAttemptUsage?: UsageByModel;
}

function createScriptedRunAgent(
  turns: TurnScript[],
): RunAgentActivity<unknown> {
  let call = 0;
  return async () => {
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
      ...(turn.text !== undefined && { text: turn.text }),
      rawToolCalls: turn.toolCalls,
      usage: turn.usage,
      ...(turn.model && { model: turn.model }),
      ...(turn.failedAttemptUsage && {
        failedAttemptUsage: turn.failedAttemptUsage,
      }),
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

describe('createSession', () => {
  beforeEach(() => {
    idCounter = 0;
    build.id = undefined;
  });

  it('calls onSessionStart and onSessionEnd hooks', async () => {
    const { ops } = createMockThreadOps();
    const hookLog: string[] = [];

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'hi',
      hooks: {
        onSessionStart: async ({ agentName, threadId }) => {
          hookLog.push(`start:${agentName}:${threadId}`);
        },
        onSessionEnd: async ({ agentName, exitReason, turns }) => {
          hookLog.push(`end:${agentName}:${exitReason}:${turns}`);
        },
      },
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(hookLog).toEqual([
      'start:TestAgent:thread-1',
      'end:TestAgent:completed:1',
    ]);
  });

  it('passes the opening release, revision mark and group relation to calls and exit hooks after worker replacement', async () => {
    build.id = 'opening-release';
    const { ops } = createMockThreadOps();
    const start = vi.fn();
    const end = vi.fn();
    const exit = vi.fn();
    const response = createScriptedRunAgent([
      { message: 'done', toolCalls: [] },
    ]);
    const runAgent = vi.fn(async (config) => {
      build.id = 'replacement-release';
      return response(config);
    });
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'Planner',
      revision: true,
      thread: { mode: 'new', threadId: 'thread-1' },
      threadOps: ops,
      runAgent,
      buildContextMessage: () => 'hi',
      hooks: { onSessionStart: start, onSessionEnd: end },
      onSessionExit: exit,
    });
    await session.runSession({
      stateManager: createAgentStateManager({}),
    });
    const observability = {
      sessionRelease: 'opening-release',
      revision: true,
      relation: 'group-root',
    };
    expect(runAgent).toHaveBeenCalledWith(
      expect.objectContaining({ observability }),
    );
    for (const hook of [start, end, exit]) {
      expect(hook).toHaveBeenCalledWith(
        expect.objectContaining({ observability }),
      );
    }
    build.id = undefined;
  });

  it('throws when system prompt is missing', async () => {
    const { ops } = createMockThreadOps();

    const session = await createSession({
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([]),
      threadOps: ops,
      buildContextMessage: () => 'hi',
    });

    const stateManager = createAgentStateManager({
      initialState: {},
    });

    await expect(session.runSession({ stateManager })).rejects.toThrow(
      'No system prompt: pass systemPrompt to createSession',
    );
  });

  it('skips system prompt when appendSystemPrompt is false', async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      appendSystemPrompt: false,
      runAgent: createScriptedRunAgent([{ message: 'ok', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'hi',
    });

    const stateManager = createAgentStateManager({
      initialState: {},
    });

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('completed');
    const systemOps = log.filter((l) => l.op === 'appendSystemMessage');
    expect(systemOps).toHaveLength(0);
    const initOps = log.filter((l) => l.op === 'initializeThread');
    expect(initOps).toHaveLength(1);
  });

  it('opens its thread through the registry before writing it', async () => {
    const { ops, log } = createMockThreadOps();
    const opened: unknown[] = [];

    const session = await createSession({
      agentName: 'TestAgent',
      appendSystemPrompt: false,
      threadRegistry: {
        newThreadId: () => 'athr_minted',
        onThreadOpen: async (thread) => {
          opened.push({ thread, opsBefore: log.length });
        },
      },
      runAgent: createScriptedRunAgent([{ message: 'ok', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'hi',
    });

    await session.runSession({
      stateManager: createAgentStateManager({ initialState: {} }),
    });

    expect(opened).toEqual([
      {
        thread: { threadId: 'athr_minted', threadMode: 'new' },
        opsBefore: 0,
      },
    ]);
    expect(log.find((l) => l.op === 'initializeThread')?.args).toEqual([
      'athr_minted',
    ]);
  });

  it('stores rendered systemPrompt blocks and sends a contextMessage', async () => {
    const { ops, log } = createMockThreadOps();
    const system = defineSystemPrompt();
    const context = defineUserPrompt();
    const systemPrompt = system.render({
      role: 'You are a tester.',
      cacheAfter: 'role',
    });

    const session = await createSession({
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'ok', toolCalls: [] }]),
      threadOps: ops,
      systemPrompt,
      contextMessage: async () => context.render({ question: 'Test it.' }),
    });

    const stateManager = createAgentStateManager({});
    stateManager.setSystemPrompt('replaced');
    await session.runSession({ stateManager });

    expect(stateManager.getSystemPrompt()).toEqual(systemPrompt);
    const systemOps = log.filter((l) => l.op === 'appendSystemMessage');
    expect(systemOps.map((l) => l.args[2])).toEqual([systemPrompt]);
    const humanOps = log.filter((l) => l.op === 'appendHumanMessage');
    expect(humanOps[0]?.args[2]).toBe('<question>Test it.</question>');
  });

  it('stores a string systemPrompt as given', async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'ok', toolCalls: [] }]),
      threadOps: ops,
      systemPrompt: 'You are a tester.',
      buildContextMessage: () => 'hi',
    });

    const stateManager = createAgentStateManager({});
    await session.runSession({ stateManager });

    expect(stateManager.getSystemPrompt()).toBe('You are a tester.');
    const systemOps = log.filter((l) => l.op === 'appendSystemMessage');
    expect(systemOps.map((l) => l.args[2])).toEqual(['You are a tester.']);
  });

  it('takes exactly one of buildContextMessage and contextMessage', async () => {
    const { ops } = createMockThreadOps();
    const base: SessionConfig<ToolMap> = {
      agentName: 'TestAgent',
      runAgent: createScriptedRunAgent([]),
      threadOps: ops,
    };

    await expect(
      createSession({
        ...base,
        buildContextMessage: () => 'a',
        contextMessage: () => 'b',
      }),
    ).rejects.toThrow('exactly one of buildContextMessage and contextMessage');
    await expect(createSession(base)).rejects.toThrow(
      'exactly one of buildContextMessage and contextMessage',
    );
  });

  it('appends error for invalid tool call args and continues', async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'bad call',
          toolCalls: [
            { id: 'tc-bad', name: 'Echo', args: { text: 999 } },
            { id: 'tc-good', name: 'Echo', args: { text: 'valid' } },
          ],
        },
        {
          message: 'done',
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

    const toolResults = log.filter((l) => l.op === 'appendToolResult');
    // One error result for bad call + one success result for good call
    expect(toolResults.length).toBeGreaterThanOrEqual(2);
    const errorResult = toolResults.find((l) => {
      const config = l.args[1] as ToolResultConfig;
      return config.toolCallId === 'tc-bad';
    });
    expect(errorResult).toBeDefined();
    const errorConfig = errorResult?.args[1] as ToolResultConfig | undefined;
    expect(errorConfig?.content).toContain('Invalid tool call');
  });

  it('answers a call cut off by the output limit with an error, without running it, even when its args parse', async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'cut off',
          toolCalls: [
            { id: 'tc-whole', name: 'Echo', args: { text: 'whole' } },
            {
              id: 'tc-cut',
              name: 'Echo',
              args: { text: 'half' },
              incomplete: true,
            },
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

    const contentFor = (toolCallId: string) =>
      log
        .filter((l) => l.op === 'appendToolResult')
        .map((l) => l.args[1] as ToolResultConfig)
        .filter((config) => config.toolCallId === toolCallId)
        .map((config) => config.content);
    expect(contentFor('tc-whole')).toEqual(['Echo: whole']);
    expect(contentFor('tc-cut')).toHaveLength(1);
    expect(contentFor('tc-cut')[0]).toContain('output token limit');
    expect(contentFor('tc-cut')[0]).not.toContain('Echo: half');
  });

  it('forks thread when thread mode is fork', async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'fork', threadId: 'source-thread' },
      runAgent: createScriptedRunAgent([
        { message: 'continued', toolCalls: [] },
      ]),
      threadOps: ops,
      buildContextMessage: () => 'continue',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('completed');

    const forkOps = log.filter((l) => l.op === 'forkThread');
    expect(forkOps).toHaveLength(1);
    expect(at(forkOps, 0).args[0]).toBe('source-thread');

    const systemOps = log.filter((l) => l.op === 'appendSystemMessage');
    expect(systemOps).toHaveLength(0);
  });

  it('creates and destroys sandbox when sandboxOps are provided', async () => {
    const { ops } = createMockThreadOps();
    const sandboxLog: string[] = [];

    const sandboxOps: SandboxOps = {
      createSandbox: async () => {
        sandboxLog.push('create');
        return { sandboxId: 'sb-1' };
      },
      destroySandbox: async (sandboxId: string) => {
        sandboxLog.push(`destroy:${sandboxId}`);
      },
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

    await session.runSession({ stateManager });

    expect(sandboxLog).toContain('create');
    expect(sandboxLog).toContain('destroy:sb-1');
  });

  it('returns its answer when the sandbox it owns cannot be destroyed', async () => {
    const { ops } = createMockThreadOps();
    const sandboxOps: SandboxOps = {
      createSandbox: async () => ({ sandboxId: 'sb-1' }),
      destroySandbox: async () => {
        throw new Error('sandbox service is down');
      },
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

    const result = await session.runSession({
      stateManager: createAgentStateManager({}),
    });

    expect(result.exitReason).toBe('completed');
  });

  it('destroys the sandbox it owns once, whether setup or a turn fails', async () => {
    const run = async (failing: 'setup' | 'turn'): Promise<string[]> => {
      const { ops } = createMockThreadOps();
      if (failing === 'setup') {
        vi.spyOn(ops, 'loadThreadState').mockRejectedValue(
          new Error('the thread store is down'),
        );
      }
      const sandboxLog: string[] = [];
      const sandboxOps: SandboxOps = {
        createSandbox: async () => ({ sandboxId: 'sb-1' }),
        destroySandbox: async (sandboxId: string) => {
          sandboxLog.push(`destroy:${sandboxId}`);
        },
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
        runAgent:
          failing === 'turn'
            ? async () => {
                throw new Error('the model call failed');
              }
            : createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
        threadOps: ops,
        buildContextMessage: () => 'go',
        sandboxOps,
      });

      await expect(
        session.runSession({ stateManager: createAgentStateManager({}) }),
      ).rejects.toThrow();
      return sandboxLog;
    };

    expect(await run('setup')).toEqual(['destroy:sb-1']);
    expect(await run('turn')).toEqual(['destroy:sb-1']);
  });

  it('does not create or destroy sandbox when sandboxId is inherited', async () => {
    const { ops } = createMockThreadOps();
    const sandboxLog: string[] = [];

    const sandboxOps: SandboxOps = {
      createSandbox: async () => {
        sandboxLog.push('create');
        return { sandboxId: 'sb-new' };
      },
      destroySandbox: async () => {
        sandboxLog.push('destroy');
      },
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
      sandbox: { mode: 'inherit', sandboxId: 'inherited-sb' },
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(sandboxLog).toHaveLength(0);
  });

  it('creates and destroys a browser session when browserOps are provided', async () => {
    const { ops } = createMockThreadOps();
    const browserLog: string[] = [];

    const browserOps: BrowserSessionOps = {
      createBrowser: async () => {
        browserLog.push('create');
        return { browserSessionId: 'br-1' };
      },
      destroyBrowser: async (browserSessionId: string) => {
        browserLog.push(`destroy:${browserSessionId}`);
      },
      isBrowserAlive: async () => true,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      browserOps,
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(browserLog).toEqual(['create', 'destroy:br-1']);
    expect(result.browserSessionId).toBe('br-1');
  });

  it("keeps the browser session alive when browserShutdown is 'keep'", async () => {
    const { ops } = createMockThreadOps();
    const browserLog: string[] = [];

    const browserOps: BrowserSessionOps = {
      createBrowser: async () => {
        browserLog.push('create');
        return { browserSessionId: 'br-2' };
      },
      destroyBrowser: async () => {
        browserLog.push('destroy');
      },
      isBrowserAlive: async () => true,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      browserOps,
      browserShutdown: 'keep',
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(browserLog).toEqual(['create']);
  });

  it('does not create or destroy the browser session when inherited', async () => {
    const { ops } = createMockThreadOps();
    const browserLog: string[] = [];

    const browserOps: BrowserSessionOps = {
      createBrowser: async () => {
        browserLog.push('create');
        return { browserSessionId: 'br-new' };
      },
      destroyBrowser: async () => {
        browserLog.push('destroy');
      },
      isBrowserAlive: async () => true,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      browserOps,
      browser: { mode: 'inherit', browserSessionId: 'inherited-br' },
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(browserLog).toHaveLength(0);
    expect(result.browserSessionId).toBe('inherited-br');
  });

  it('supports a sandbox and a browser session simultaneously', async () => {
    const { ops } = createMockThreadOps();
    const sandboxLog: string[] = [];
    const browserLog: string[] = [];

    const sandboxOps: SandboxOps = {
      createSandbox: async () => {
        sandboxLog.push('create');
        return { sandboxId: 'sb-1' };
      },
      destroySandbox: async (sandboxId: string) => {
        sandboxLog.push(`destroy:${sandboxId}`);
      },
      snapshotSandbox: async () => ({
        sandboxId: 'sb-1',
        providerId: 'test',
        data: null,
        createdAt: new Date().toISOString(),
      }),
      forkSandbox: async () => 'forked',
      restoreSandbox: async () => 'restored',
      deleteSandboxSnapshot: async () => undefined,
      pauseSandbox: async () => undefined,
      resumeSandbox: async () => undefined,
    };

    const browserOps: BrowserSessionOps = {
      createBrowser: async () => {
        browserLog.push('create');
        return { browserSessionId: 'br-1' };
      },
      destroyBrowser: async (browserSessionId: string) => {
        browserLog.push(`destroy:${browserSessionId}`);
      },
      isBrowserAlive: async () => true,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      sandboxOps,
      browserOps,
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(sandboxLog).toEqual(['create', 'destroy:sb-1']);
    expect(browserLog).toEqual(['create', 'destroy:br-1']);
    expect(result.sandboxId).toBe('sb-1');
    expect(result.browserSessionId).toBe('br-1');
  });

  it('passes the browserSessionId to tool handlers via router context', async () => {
    const { ops } = createMockThreadOps();
    let seenBrowserSessionId: string | undefined;

    const browserOps: BrowserSessionOps = {
      createBrowser: async () => ({ browserSessionId: 'br-ctx' }),
      destroyBrowser: async () => undefined,
      isBrowserAlive: async () => true,
    };

    const probeTool = defineTool({
      name: 'Probe' as const,
      description: 'captures browserSessionId from context',
      schema: z.object({}),
      handler: async (
        _args: Record<string, never>,
        ctx: RouterContext,
      ): Promise<ToolHandlerResponse<null>> => {
        seenBrowserSessionId = ctx.browserSessionId;
        return { toolResponse: 'ok', data: null };
      },
    });

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'probe',
          toolCalls: [{ id: 'tc-1', name: 'Probe', args: {} }],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      tools: { Probe: probeTool },
      browserOps,
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(seenBrowserSessionId).toBe('br-ctx');
  });

  it("names the thread's adapter to tool handlers via router context", async () => {
    const { ops } = createMockThreadOps();
    let seenAdapter: string | undefined;

    const probeTool = defineTool({
      name: 'Probe' as const,
      description: 'captures threadAdapter from context',
      schema: z.object({}),
      handler: async (
        _args: Record<string, never>,
        ctx: RouterContext,
      ): Promise<ToolHandlerResponse<null>> => {
        seenAdapter = ctx.threadAdapter;
        return { toolResponse: 'ok', data: null };
      },
    });

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'probe',
          toolCalls: [{ id: 'tc-1', name: 'Probe', args: {} }],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      tools: { Probe: probeTool },
    });

    await session.runSession({ stateManager: createAgentStateManager({}) });

    expect(seenAdapter).toBe('test');
  });

  it("keeps the browser session alive and skips onBrowserClose when browserShutdown is 'keep-until-parent-close'", async () => {
    const { ops } = createMockThreadOps();
    const browserLog: string[] = [];
    const onBrowserClose = vi.fn();

    const browserOps: BrowserSessionOps = {
      createBrowser: async () => {
        browserLog.push('create');
        return { browserSessionId: 'br-3' };
      },
      destroyBrowser: async () => {
        browserLog.push('destroy');
      },
      isBrowserAlive: async () => true,
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      browserOps,
      browserShutdown: 'keep-until-parent-close',
      onBrowserClose,
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(browserLog).toEqual(['create']);
    expect(onBrowserClose).not.toHaveBeenCalled();
    expect(result.browserSessionId).toBe('br-3');
  });

  it('reports freshlyCreated correctly for a new browser vs. a genuinely reused one', async () => {
    const { ops } = createMockThreadOps();
    const onBrowserReady = vi.fn();

    const browserOps: BrowserSessionOps = {
      createBrowser: async () => ({ browserSessionId: 'br-new' }),
      destroyBrowser: async () => undefined,
      isBrowserAlive: async () => true,
    };

    const freshSession = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      browserOps,
      onBrowserReady,
    });
    await freshSession.runSession({
      stateManager: createAgentStateManager({}),
    });

    expect(onBrowserReady).toHaveBeenCalledWith({
      browserSessionId: 'br-new',
      freshlyCreated: true,
    });

    onBrowserReady.mockClear();

    const { ops: ops2 } = createMockThreadOps();
    const continuedSession = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-2' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops2,
      buildContextMessage: () => 'go',
      browserOps,
      browser: { mode: 'continue', browserSessionId: 'br-existing' },
      onBrowserReady,
    });
    await continuedSession.runSession({
      stateManager: createAgentStateManager({}),
    });

    expect(onBrowserReady).toHaveBeenCalledWith({
      browserSessionId: 'br-existing',
      freshlyCreated: false,
    });
  });

  it('falls back to creating a fresh browser when a continued session is no longer alive', async () => {
    const { ops } = createMockThreadOps();
    const browserLog: string[] = [];
    const onBrowserReady = vi.fn();

    const browserOps: BrowserSessionOps = {
      createBrowser: async () => {
        browserLog.push('create');
        return { browserSessionId: 'br-replacement' };
      },
      destroyBrowser: async (browserSessionId: string) => {
        browserLog.push(`destroy:${browserSessionId}`);
      },
      isBrowserAlive: async (browserSessionId: string) => {
        browserLog.push(`check:${browserSessionId}`);
        return false;
      },
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      browserOps,
      browser: { mode: 'continue', browserSessionId: 'br-dead' },
      onBrowserReady,
    });

    const result = await session.runSession({
      stateManager: createAgentStateManager({}),
    });

    expect(browserLog).toEqual([
      'check:br-dead',
      'create',
      'destroy:br-replacement',
    ]);
    expect(onBrowserReady).toHaveBeenCalledWith({
      browserSessionId: 'br-replacement',
      freshlyCreated: true,
    });
    expect(result.browserSessionId).toBe('br-replacement');
  });

  it('passes sandbox ID to tool handlers via processToolCalls context', async () => {
    const { ops } = createMockThreadOps();
    let capturedSandboxId: string | undefined;

    const spyTool = defineTool({
      name: 'Spy' as const,
      description: 'captures context',
      schema: z.object({}),
      handler: async (_args: Record<string, never>, ctx: RouterContext) => {
        capturedSandboxId = ctx.sandboxId;
        return { toolResponse: 'ok', data: null };
      },
    });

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
      runAgent: createScriptedRunAgent([
        {
          message: 'spy',
          toolCalls: [{ id: 'tc-1', name: 'Spy', args: {} }],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Spy: spyTool },
      buildContextMessage: () => 'go',
      sandbox: { mode: 'inherit', sandboxId: 'my-sandbox' },
      sandboxOps,
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(capturedSandboxId).toBe('my-sandbox');
  });

  it('memoizes persistThreadState across parallel tool calls in one turn', async () => {
    const { ops, log } = createMockThreadOps();

    const persistTool = defineTool({
      name: 'Persist' as const,
      description: 'calls persistThreadState',
      schema: z.object({}),
      handler: async (_args: Record<string, never>, ctx: RouterContext) => {
        await ctx.persistThreadState?.();
        return { toolResponse: 'ok', data: null };
      },
    });

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'fan out',
          toolCalls: [
            { id: 'tc-1', name: 'Persist', args: {} },
            { id: 'tc-2', name: 'Persist', args: {} },
            { id: 'tc-3', name: 'Persist', args: {} },
          ],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Persist: persistTool },
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    const saves = log.filter((l) => l.op === 'saveThreadState');
    expect(saves).toHaveLength(2);
  });

  it('saves only what a continued session changed, and a value another writer rewrote whole', async () => {
    const { ops, log, stateStore } = createMockThreadOps();
    stateStore.set('thread-1', {
      tasks: [],
      custom: { rows: [1, 2, 3], kept: 'big' },
    });
    let manager:
      | ReturnType<
          typeof createAgentStateManager<{ rows: number[]; kept: string }>
        >
      | undefined;
    const addRow = defineTool({
      name: 'AddRow' as const,
      description: 'adds a row and persists',
      schema: z.object({ row: z.number() }),
      handler: async ({ row }: { row: number }, ctx: RouterContext) => {
        manager?.set('rows', [...(manager.get('rows') ?? []), row]);
        if (row === 5) {
          const stored = stateStore.get('thread-1') as PersistedThreadState;
          stateStore.set('thread-1', {
            ...stored,
            custom: { ...stored.custom, rows: [9] },
          });
        }
        await ctx.persistThreadState?.();
        return { toolResponse: 'ok', data: null };
      },
    });
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'continue', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'one',
          toolCalls: [{ id: 'tc-1', name: 'AddRow', args: { row: 4 } }],
        },
        {
          message: 'two',
          toolCalls: [{ id: 'tc-2', name: 'AddRow', args: { row: 5 } }],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { AddRow: addRow },
      buildContextMessage: () => 'go',
    });
    manager = createAgentStateManager<{ rows: number[]; kept: string }>({
      initialState: { rows: [], kept: '' },
    });

    await session.runSession({ stateManager: manager });

    const sent = log
      .filter((l) => l.op === 'saveThreadState')
      .map((l) => (l.args[2] as PersistedThreadStateChanges).custom);
    expect(sent).toEqual([
      {
        rows: { array: { base: expect.any(String), length: 4, set: [[3, 4]] } },
      },
      { rows: { value: [1, 2, 3, 4, 5] } },
      undefined,
    ]);
    expect(stateStore.get('thread-1')?.custom).toEqual({
      rows: [1, 2, 3, 4, 5],
      kept: 'big',
    });
  });

  it('re-persists across separate turns even when handlers call persistThreadState', async () => {
    const { ops, log } = createMockThreadOps();

    const persistTool = defineTool({
      name: 'Persist' as const,
      description: 'calls persistThreadState',
      schema: z.object({}),
      handler: async (_args: Record<string, never>, ctx: RouterContext) => {
        await ctx.persistThreadState?.();
        return { toolResponse: 'ok', data: null };
      },
    });

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'turn 1',
          toolCalls: [
            { id: 'tc-1', name: 'Persist', args: {} },
            { id: 'tc-2', name: 'Persist', args: {} },
          ],
        },
        {
          message: 'turn 2',
          toolCalls: [
            { id: 'tc-3', name: 'Persist', args: {} },
            { id: 'tc-4', name: 'Persist', args: {} },
          ],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Persist: persistTool },
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    const saves = log.filter((l) => l.op === 'saveThreadState');
    expect(saves).toHaveLength(3);
  });

  it('propagates runAgent errors and calls onSessionEnd with failed reason', async () => {
    const { ops } = createMockThreadOps();
    let endReason: string | undefined;

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: async () => {
        throw new Error('LLM went down');
      },
      threadOps: ops,
      buildContextMessage: () => 'go',
      hooks: {
        onSessionEnd: async ({ exitReason }) => {
          endReason = exitReason;
        },
      },
    });

    const stateManager = createAgentStateManager({});

    await expect(session.runSession({ stateManager })).rejects.toThrow(
      'LLM went down',
    );

    expect(endReason).toBe('failed');
  });

  it('keeps the envelope on a typed activity failure it cannot classify', async () => {
    const { ops } = createMockThreadOps();

    class SampleMaxTurnsExceeded extends BusinessFailure(
      'agent.max_turns_exceeded',
    ) {
      readonly maxTurns: number;

      constructor(maxTurns: number) {
        super('agent used every turn', { publicDetails: { maxTurns } });
        this.maxTurns = maxTurns;
      }
    }

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: async () => {
        throw new ActivityFailure(
          'Activity task failed',
          'runAgent',
          '1',
          RetryState.NON_RETRYABLE_FAILURE,
          'worker-1',
          toApplicationFailure(new SampleMaxTurnsExceeded(20)),
        );
      },
      threadOps: ops,
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const thrown = await session
      .runSession({ stateManager })
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(decodeFailure(thrown)).toEqual({
      tag: 'Application',
      failure: {
        tag: 'agent.max_turns_exceeded',
        kind: 'business',
        // Stamped by `toApplicationFailure`, so the history names the same
        // occurrence as the log line.
        errorId: expect.any(String),
        diagnostics: { message: 'agent used every turn', source: 'agent' },
        public: { details: { maxTurns: 20 } },
      },
    });
  });

  it('rethrows a cancellation unchanged', async () => {
    const { ops } = createMockThreadOps();
    const cancelled = new CancelledFailure('Workflow cancelled');

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: async () => {
        throw cancelled;
      },
      threadOps: ops,
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const thrown = await session
      .runSession({ stateManager })
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(thrown).toBe(cancelled);
    expect(decodeFailure(thrown)).toEqual({ tag: 'Cancelled' });
  });

  it('normalises a bare throw the workflow boundary would not fail on', async () => {
    const { ops } = createMockThreadOps();
    const bug = new TypeError('cannot read properties of undefined');

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: async () => {
        throw bug;
      },
      threadOps: ops,
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const thrown = await session
      .runSession({ stateManager })
      .then(() => undefined)
      .catch((error: unknown) => error);

    // The real `ApplicationFailure`, not the `@temporalio/workflow` mock this
    // file installs above.
    expect(thrown).toBeInstanceOf(RealApplicationFailure);
    expect(thrown).toMatchObject({ nonRetryable: true, cause: bug });
    expect((thrown as Error).message).toBe(bug.message);
  });

  it('reads a cancellation before classification', async () => {
    const { ops } = createMockThreadOps();
    // `socket hang up` is one of the transient-network needles
    // `classifyThrow` matches on, and an aborted request leaves it in the
    // chain of a cancelled activity.
    const cancelled = new ActivityFailure(
      'Activity cancelled',
      'runAgent',
      '1',
      RetryState.NON_RETRYABLE_FAILURE,
      'worker-1',
      new CancelledFailure('socket hang up'),
    );

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: async () => {
        throw cancelled;
      },
      threadOps: ops,
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const thrown = await session
      .runSession({ stateManager })
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(thrown).toBe(cancelled);
    expect(decodeFailure(thrown)).toEqual({ tag: 'Cancelled' });
  });

  it('calls onSessionEnd with cancelled reason when an activity is cancelled', async () => {
    const { ops } = createMockThreadOps();
    let endReason: string | undefined;
    const activityCancelled = new ActivityFailure(
      'Activity cancelled',
      'runAgent',
      '1',
      RetryState.NON_RETRYABLE_FAILURE,
      'worker-1',
      new CancelledFailure('Workflow cancelled'),
    );

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: async () => {
        throw activityCancelled;
      },
      threadOps: ops,
      buildContextMessage: () => 'go',
      hooks: {
        onSessionEnd: async ({ exitReason }) => {
          endReason = exitReason;
        },
      },
    });

    const stateManager = createAgentStateManager({});

    const thrown = await session
      .runSession({ stateManager })
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(thrown).toBe(activityCancelled);
    expect(endReason).toBe('cancelled');
  });

  it('fires global tool hooks during session tool processing', async () => {
    const { ops } = createMockThreadOps();
    const hookLog: string[] = [];

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'call echo',
          toolCalls: [{ id: 'tc-1', name: 'Echo', args: { text: 'hi' } }],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Echo: createEchoTool() },
      buildContextMessage: () => 'go',
      hooks: {
        onPreToolUse: async ({ toolCall }) => {
          hookLog.push(`pre:${toolCall.name}`);
          return {};
        },
        onPostToolUseSuccess: async ({ toolCall }) => {
          hookLog.push(`post:${toolCall.name}`);
        },
      },
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(hookLog).toEqual(['pre:Echo', 'post:Echo']);
  });

  it('reports the first and last assistant message ids it appended on exit', async () => {
    const { ops } = createMockThreadOps();
    const exit = vi.fn();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'call echo',
          toolCalls: [{ id: 'tc-1', name: 'Echo', args: { text: 'hi' } }],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Echo: createEchoTool() },
      buildContextMessage: () => 'go',
      onSessionExit: exit,
    });

    await session.runSession({
      stateManager: createAgentStateManager({}),
    });

    const { assistantMessageIds } = exit.mock.calls[0]?.[0] ?? {};
    expect(assistantMessageIds).toEqual({
      first: expect.any(String),
      last: expect.any(String),
    });
    expect(assistantMessageIds.first).not.toBe(assistantMessageIds.last);
  });

  it('generates a thread ID when none is provided', async () => {
    const { ops } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(result.threadId).toBeTruthy();
    expect(result.threadId.length).toBeGreaterThan(0);
  });

  it('supports async buildContextMessage', async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: async () => {
        await new Promise((r) => setTimeout(r, 5));
        return 'async context';
      },
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    const humanOps = log.filter((l) => l.op === 'appendHumanMessage');
    expect(at(humanOps, 0).args[2]).toBe('async context');
  });

  // --- Skill resourceContents and the sandbox ---

  it('seeds a sandbox it creates with the skill resources, as initialFiles', async () => {
    const { ops } = createMockThreadOps();
    LOG_WARN.mockClear();
    let capturedOptions: Record<string, unknown> | undefined;

    const sandboxOps: SandboxOps = {
      createSandbox: async (options) => {
        capturedOptions = options as Record<string, unknown>;
        return { sandboxId: 'sb-skill' };
      },
      destroySandbox: async () => undefined,
      snapshotSandbox: async () => ({
        sandboxId: 'sb-skill',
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
      skills: [
        {
          name: 'test-skill',
          description: 'Test',
          instructions: 'Do test',
          location: '/skills/test-skill',
          resourceContents: { 'references/guide.md': '# Guide content' },
        },
      ],
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    expect(capturedOptions).toEqual({
      initialFiles: {
        '/skills/test-skill/references/guide.md': '# Guide content',
      },
    });
    expect(
      LOG_WARN.mock.calls.some(([message]) =>
        String(message).includes('Skill resources'),
      ),
    ).toBe(false);
  });

  it('warns that skill resources are unservable without a virtual filesystem or a sandbox of its own', async () => {
    const { ops } = createMockThreadOps();
    LOG_WARN.mockClear();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      skills: [
        {
          name: 'test-skill',
          description: 'Test',
          instructions: 'Do test',
          location: '/skills/test-skill',
          resourceContents: { 'references/guide.md': '# Guide content' },
        },
      ],
    });
    await session.runSession({ stateManager: createAgentStateManager({}) });

    const warns = LOG_WARN.mock.calls.filter(([message]) =>
      String(message).includes('Skill resources'),
    );
    expect(warns).toHaveLength(1);
    expect(warns[0]?.[1]).toEqual({
      resourcePaths: ['/skills/test-skill/references/guide.md'],
    });
  });

  it('embeds skill resourceContents on synthetic file tree entries via inlineContent', async () => {
    const { ops } = createMockThreadOps();
    LOG_WARN.mockClear();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      virtualFs: {
        ops: { resolveFileTree: async () => ({ fileTree: [] }) },
        ctx: { projectId: 'p' },
      },
      skills: [
        {
          name: 'test-skill',
          description: 'Test',
          instructions: 'Do test',
          location: '/skills/test-skill',
          resourceContents: {
            'references/alpha.md': '# Alpha doc',
            'references/beta.md': '# Beta doc',
          },
        },
      ],
      hooks: {
        onSessionStart: async () => undefined,
      },
    });

    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    const entries = stateManager.getFileTree();

    const alpha = entries.find(
      (e) => e.path === '/skills/test-skill/references/alpha.md',
    );
    const beta = entries.find(
      (e) => e.path === '/skills/test-skill/references/beta.md',
    );
    expect(alpha?.inlineContent).toBe('# Alpha doc');
    expect(beta?.inlineContent).toBe('# Beta doc');

    expect(
      LOG_WARN.mock.calls.some(([message]) =>
        String(message).includes('Skill resources'),
      ),
    ).toBe(false);
  });

  it('serves a skill resource over a resolved file at the same path', async () => {
    const { ops } = createMockThreadOps();
    const resolver = {
      resolveEntries: vi.fn(),
      readFile: vi.fn(async () => 'stored'),
      readFileBuffer: vi.fn(),
      writeFile: vi.fn(),
      createFile: vi.fn(),
      deleteFile: vi.fn(),
    };
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      virtualFs: {
        ctx: { projectId: 'p' },
        ops: {
          resolveFileTree: async () => ({
            fileTree: [
              {
                id: 'stored-file',
                path: '/skills/test-skill/references/alpha.md',
                size: 6,
                mtime: '2026-01-01T00:00:00.000Z',
                metadata: {},
              },
            ],
          }),
        },
      },
      skills: [
        {
          name: 'test-skill',
          description: 'Test',
          instructions: 'Do test',
          location: '/skills/test-skill',
          resourceContents: { 'references/alpha.md': '# Alpha doc' },
        },
      ],
    });
    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    const fs = new VirtualFileSystem(stateManager.getFileTree(), resolver, {});
    expect(await fs.readFile('/skills/test-skill/references/alpha.md')).toBe(
      '# Alpha doc',
    );
    expect(resolver.readFile).not.toHaveBeenCalled();
  });

  // --- Tool usage tracking from tool results ---

  it('accumulates usage from tool call results', async () => {
    const { ops } = createMockThreadOps();

    const usageTool = defineTool({
      name: 'UsageTool' as const,
      description: 'returns usage',
      schema: z.object({}),
      handler: async () => ({
        toolResponse: 'ok',
        data: null,
        usage: { inputTokens: 50, outputTokens: 25 },
      }),
    });

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 't1',
          toolCalls: [{ id: 'tc-1', name: 'UsageTool', args: {} }],
          usage: { inputTokens: 100, outputTokens: 50 },
        },
        {
          message: 'done',
          toolCalls: [],
          usage: { inputTokens: 80, outputTokens: 40 },
        },
      ]),
      threadOps: ops,
      tools: { UsageTool: usageTool },
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    // runAgent usage: 100+80=180 input, 50+40=90 output, plus the tool's 50/25
    expect(result.usage.totalInputTokens).toBe(230);
    expect(result.usage.totalOutputTokens).toBe(115);
  });

  it('splits usage per model, counting failed attempts and tool usage as own', async () => {
    const { ops } = createMockThreadOps();

    const usageTool = defineTool({
      name: 'UsageTool' as const,
      description: 'returns usage',
      schema: z.object({}),
      handler: async () => ({
        toolResponse: 'ok',
        data: null,
        usage: { inputTokens: 5, outputTokens: 1 },
      }),
    });

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 't1',
          toolCalls: [{ id: 'tc-1', name: 'UsageTool', args: {} }],
          usage: { inputTokens: 100, outputTokens: 50 },
          model: 'bedrock:claude',
          // The primary refused twice before a fallback served the call.
          failedAttemptUsage: {
            'bedrock:claude': { inputTokens: 90, outputTokens: 2 },
          },
        },
        {
          message: 'done',
          toolCalls: [],
          usage: { inputTokens: 80, outputTokens: 40 },
          model: 'vertex:gemini',
        },
      ]),
      threadOps: ops,
      tools: { UsageTool: usageTool },
      buildContextMessage: () => 'go',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    const byModel = {
      'bedrock:claude': { inputTokens: 190, outputTokens: 52 },
      'vertex:gemini': { inputTokens: 80, outputTokens: 40 },
      unknown: { inputTokens: 5, outputTokens: 1 },
    };
    expect(result.usage).toEqual(
      expect.objectContaining({
        totalInputTokens: 275,
        totalOutputTokens: 93,
        byModel,
        ownByModel: byModel,
      }),
    );
  });

  it('reports only its own usage when the state manager served an earlier session', async () => {
    const { ops } = createMockThreadOps();
    const stateManager = createAgentStateManager({});
    stateManager.updateUsage({ inputTokens: 1000 }, 'bedrock:claude');

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 'done',
          toolCalls: [],
          usage: { inputTokens: 7, outputTokens: 3 },
          model: 'bedrock:claude',
        },
      ]),
      threadOps: ops,
      buildContextMessage: () => 'go',
    });

    const result = await session.runSession({ stateManager });

    expect(result.usage).toEqual(
      expect.objectContaining({
        totalInputTokens: 7,
        totalOutputTokens: 3,
        turns: 1,
        byModel: { 'bedrock:claude': { inputTokens: 7, outputTokens: 3 } },
      }),
    );
    expect(stateManager.getTotalUsage().totalInputTokens).toBe(1007);
  });

  it("reports the thread's length as the last model call that reported usage sent it", async () => {
    const { ops } = createMockThreadOps();
    // A tool's own model call does not send this thread.
    const usageTool = defineTool({
      name: 'UsageTool' as const,
      description: 'returns usage',
      schema: z.object({}),
      handler: async () => ({
        toolResponse: 'ok',
        data: null,
        usage: { inputTokens: 50_000 },
      }),
    });
    const onSessionEnd = vi.fn();

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 't1',
          toolCalls: [{ id: 'tc-1', name: 'UsageTool', args: {} }],
          usage: { inputTokens: 100, cachedWriteTokens: 900, outputTokens: 50 },
        },
        {
          message: 't2',
          toolCalls: [{ id: 'tc-2', name: 'UsageTool', args: {} }],
          usage: { inputTokens: 80, cachedReadTokens: 1000, outputTokens: 7 },
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { UsageTool: usageTool },
      buildContextMessage: () => 'go',
      hooks: { onSessionEnd },
    });

    const result = await session.runSession({
      stateManager: createAgentStateManager({}),
    });

    expect(result.usage.contextTokens).toBe(1080);
    expect(onSessionEnd).toHaveBeenCalledWith(
      expect.objectContaining({ contextTokens: 1080 }),
    );
  });

  it('estimates what the session spent at its prices, naming the models it cannot price', async () => {
    const { ops } = createMockThreadOps();
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        {
          message: 't1',
          toolCalls: [{ id: 'tc-1', name: 'Echo', args: { text: 'a' } }],
          usage: { inputTokens: 1_000_000, outputTokens: 100_000 },
          model: 'bedrock-mantle:anthropic.claude-opus-4-6-v1',
        },
        {
          message: 'done',
          toolCalls: [],
          usage: { inputTokens: 10 },
          model: 'bedrock-mantle:openai.gpt-6-astra',
        },
      ]),
      threadOps: ops,
      tools: { Echo: createEchoTool() },
      buildContextMessage: () => 'go',
      pricing: {
        'claude-opus-4-6': {
          inputPerMTok: 5,
          outputPerMTok: 25,
          cacheReadPerMTok: 0.5,
          cacheWritePerMTok: 6.25,
        },
      },
    });

    const result = await session.runSession({
      stateManager: createAgentStateManager({}),
    });

    expect(result.usage.estimatedCostUsd).toBeCloseTo(7.5, 10);
    expect(result.usage.unpricedModels).toEqual([
      'bedrock-mantle:openai.gpt-6-astra',
    ]);
  });

  describe('outputSchema', () => {
    const verdict = z.object({ passed: z.boolean() });
    const answer = (text: string) => ({ message: text, text, toolCalls: [] });

    async function runWith(turns: TurnScript[], outputRetries?: number) {
      const { ops, log } = createMockThreadOps();
      const session = await createSession({
        systemPrompt: 'test',
        agentName: 'TestAgent',
        thread: { mode: 'new', threadId: 'thread-1' },
        runAgent: createScriptedRunAgent(turns),
        threadOps: ops,
        buildContextMessage: () => 'go',
        outputSchema: verdict,
        ...(outputRetries !== undefined && { outputRetries }),
      });
      const stateManager = createAgentStateManager({});
      return { log, stateManager, run: session.runSession({ stateManager }) };
    }

    it('returns the answer parsed by the schema, which the model is sent', async () => {
      const { run, stateManager } = await runWith([answer('{"passed":true}')]);
      const result = await run;

      expect(result.output).toEqual({ passed: true });
      expect(result.exitReason).toBe('completed');
      expect(stateManager.getCurrentState().outputFormat).toMatchObject({
        type: 'object',
        required: ['passed'],
      });
    });

    it('sends a failing answer back with what is wrong, then accepts the fixed one', async () => {
      const { run, log } = await runWith([
        answer('{"passed":"yes"}'),
        answer('{"passed":false}'),
      ]);
      const result = await run;

      expect(result.output).toEqual({ passed: false });
      const corrections = log.filter(
        (entry) =>
          entry.op === 'appendHumanMessage' &&
          String(entry.args[2]).includes('does not match the required schema'),
      );
      expect(corrections).toHaveLength(1);
      expect(String(corrections[0]?.args[2])).toContain('passed:');
    });

    it('fails once the retries are spent', async () => {
      const { run } = await runWith(
        [answer('no json'), answer('still none')],
        1,
      );

      await expect(run).rejects.toThrow('The answer is not valid JSON.');
    });
  });

  describe('onBeforeComplete', () => {
    it('sends the message it returns instead of completing, then completes', async () => {
      const { ops, log } = createMockThreadOps();
      const onBeforeComplete = vi
        .fn()
        .mockResolvedValueOnce({ continueWith: 'Check your answer first.' })
        .mockResolvedValueOnce(undefined);
      const session = await createSession({
        systemPrompt: 'test',
        agentName: 'TestAgent',
        thread: { mode: 'new', threadId: 'thread-1' },
        runAgent: createScriptedRunAgent([
          { message: 'draft', toolCalls: [] },
          { message: 'checked', toolCalls: [] },
        ]),
        threadOps: ops,
        buildContextMessage: () => 'go',
        hooks: { onBeforeComplete },
      });

      const result = await session.runSession({
        stateManager: createAgentStateManager({}),
      });

      expect(result.finalMessage).toBe('checked');
      expect(onBeforeComplete).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ finalMessage: 'draft', turn: 1 }),
      );
      expect(
        log.find(
          (entry) =>
            entry.op === 'appendHumanMessage' &&
            entry.args[2] === 'Check your answer first.',
        )?.args[3],
      ).toMatchObject({ modelOnly: true });
    });

    it('returns no output for an answer the hook sent back', async () => {
      const { ops } = createMockThreadOps();
      const session = await createSession({
        systemPrompt: 'test',
        agentName: 'TestAgent',
        thread: { mode: 'new', threadId: 'thread-1' },
        runAgent: createScriptedRunAgent([
          {
            message: '{"passed":true}',
            text: '{"passed":true}',
            toolCalls: [],
          },
        ]),
        threadOps: ops,
        buildContextMessage: () => 'go',
        outputSchema: z.object({ passed: z.boolean() }),
        maxTurns: 1,
        hooks: {
          onBeforeComplete: () => ({ continueWith: 'Check it again.' }),
        },
      });

      const result = await session.runSession({
        stateManager: createAgentStateManager({}),
      });

      expect(result.exitReason).toBe('max_turns');
      expect(result.output).toBeUndefined();
    });
  });

  it('calls onFirstModelResponse once, when the first model response is back', async () => {
    const { ops } = createMockThreadOps();
    const order: string[] = [];
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: createScriptedRunAgent([
        { message: 'done', toolCalls: [] },
        { message: 'done again', toolCalls: [] },
      ]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      onFirstModelResponse: () => order.push('first response'),
      hooks: {
        onTurnComplete: () => {
          order.push('turn complete');
        },
        onBeforeComplete: () =>
          order.length < 3 ? { continueWith: 'Once more.' } : undefined,
      },
    });

    await session.runSession({ stateManager: createAgentStateManager({}) });

    expect(order).toEqual(['first response', 'turn complete', 'turn complete']);
  });

  describe('onHookError', () => {
    it('completes past a throwing hook the policy ignores', async () => {
      const { ops } = createMockThreadOps();
      const session = await createSession({
        systemPrompt: 'test',
        agentName: 'TestAgent',
        thread: { mode: 'new', threadId: 'thread-1' },
        runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
        threadOps: ops,
        buildContextMessage: () => 'go',
        hooks: {
          onTurnComplete: () => {
            throw new Error('metrics down');
          },
        },
        onHookError: () => 'ignore',
      });

      const result = await session.runSession({
        stateManager: createAgentStateManager({}),
      });

      expect(result.exitReason).toBe('completed');
    });
  });

  describe('budget', () => {
    const turn = (inputTokens: number) => ({
      message: 'working',
      toolCalls: [
        { id: `tc-${inputTokens}`, name: 'Echo', args: { text: 'a' } },
      ],
      usage: { inputTokens, outputTokens: 10 },
    });

    it('ends the session before the turn that would start past the budget', async () => {
      const { ops } = createMockThreadOps();
      const runAgent = vi.fn(
        createScriptedRunAgent([turn(600), turn(600), turn(600)]),
      );
      const session = await createSession({
        systemPrompt: 'test',
        agentName: 'TestAgent',
        thread: { mode: 'new', threadId: 'thread-1' },
        runAgent,
        threadOps: ops,
        tools: { Echo: createEchoTool() },
        buildContextMessage: () => 'go',
        budget: { maxInputTokens: 1000 },
      });

      const result = await session.runSession({
        stateManager: createAgentStateManager({}),
      });

      expect(result.exitReason).toBe('budget_exceeded');
      expect(result.status).toBe('FAILED');
      expect(runAgent).toHaveBeenCalledTimes(2);
    });

    const alwaysRewinds = () =>
      defineTool({
        name: 'Echo' as const,
        description: 'asks for a rewind every time',
        schema: z.object({ text: z.string() }),
        handler: async (): Promise<ToolHandlerResponse<null>> => ({
          toolResponse: 'again',
          data: null,
          rewind: true,
        }),
      });

    it('drops a rewound turn it stops before retrying', async () => {
      const { ops, log } = createMockThreadOps();
      const session = await createSession({
        systemPrompt: 'test',
        agentName: 'TestAgent',
        thread: { mode: 'new', threadId: 'thread-1' },
        runAgent: createScriptedRunAgent([turn(600)]),
        threadOps: ops,
        tools: { Echo: alwaysRewinds() },
        buildContextMessage: () => 'go',
        budget: { maxInputTokens: 500 },
      });

      const result = await session.runSession({
        stateManager: createAgentStateManager({}),
      });

      expect(result.exitReason).toBe('budget_exceeded');
      expect(log.filter((entry) => entry.op === 'discardMessage')).toHaveLength(
        1,
      );
    });

    it('drops a rewound turn that used the last of maxTurns', async () => {
      const { ops, log } = createMockThreadOps();
      const session = await createSession({
        systemPrompt: 'test',
        agentName: 'TestAgent',
        thread: { mode: 'new', threadId: 'thread-1' },
        runAgent: createScriptedRunAgent([turn(10)]),
        threadOps: ops,
        tools: { Echo: alwaysRewinds() },
        buildContextMessage: () => 'go',
        maxTurns: 1,
      });

      const result = await session.runSession({
        stateManager: createAgentStateManager({}),
      });

      expect(result.exitReason).toBe('max_turns');
      expect(log.filter((entry) => entry.op === 'discardMessage')).toHaveLength(
        1,
      );
    });

    it('fails a cost budget once a model without a price is used', async () => {
      const { ops } = createMockThreadOps();
      const session = await createSession({
        systemPrompt: 'test',
        agentName: 'TestAgent',
        thread: { mode: 'new', threadId: 'thread-1' },
        runAgent: createScriptedRunAgent([
          { ...turn(10), model: 'bedrock-mantle:openai.gpt-6-astra' },
        ]),
        threadOps: ops,
        tools: { Echo: createEchoTool() },
        buildContextMessage: () => 'go',
        pricing: {},
        budget: { maxCostUsd: 1 },
      });

      await expect(
        session.runSession({
          stateManager: createAgentStateManager({}),
        }),
      ).rejects.toThrow('missing: bedrock-mantle:openai.gpt-6-astra');
    });

    it('refuses a cost budget without prices to count it', async () => {
      const { ops } = createMockThreadOps();

      await expect(
        createSession({
          agentName: 'TestAgent',
          thread: { mode: 'new', threadId: 'thread-1' },
          runAgent: createScriptedRunAgent([]),
          threadOps: ops,
          buildContextMessage: () => 'go',
          budget: { maxCostUsd: 1 },
        }),
      ).rejects.toThrow('needs pricing');
    });
  });

  it('captures base + exit snapshot and destroys sandbox on sandboxShutdown=snapshot', async () => {
    const { ops } = createMockThreadOps();
    const sandboxLog: string[] = [];
    let snapCounter = 0;

    const sandboxOps: SandboxOps = {
      createSandbox: async () => {
        sandboxLog.push('create');
        return { sandboxId: 'sb-snap' };
      },
      destroySandbox: async (id: string) => {
        sandboxLog.push(`destroy:${id}`);
      },
      pauseSandbox: async () => {
        sandboxLog.push('pause');
      },
      resumeSandbox: async () => undefined,
      snapshotSandbox: async (id: string) => {
        snapCounter += 1;
        sandboxLog.push(`snapshot:${id}`);
        return {
          sandboxId: id,
          providerId: 'test',
          data: { tag: `snap-${snapCounter}` },
          createdAt: new Date().toISOString(),
        };
      },
      restoreSandbox: async () => 'restored-sb',
      deleteSandboxSnapshot: async () => undefined,
      forkSandbox: async () => 'forked-sb',
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-snap' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      sandboxOps,
      sandboxShutdown: 'snapshot',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('completed');
    expect(result.sandboxId).toBe('sb-snap');
    expect(result.baseSnapshot?.data).toEqual({ tag: 'snap-1' });
    expect(result.snapshot?.data).toEqual({ tag: 'snap-2' });
    expect(sandboxLog).toEqual([
      'create',
      'snapshot:sb-snap',
      'snapshot:sb-snap',
      'destroy:sb-snap',
    ]);
    expect(sandboxLog).not.toContain('pause');
  });

  it('restores a sandbox when sandbox.mode=from-snapshot and skips base snapshot', async () => {
    const { ops } = createMockThreadOps();
    const sandboxLog: string[] = [];
    const priorSnapshot = {
      sandboxId: 'sb-prior',
      providerId: 'test',
      data: { tag: 'prior' },
      createdAt: new Date().toISOString(),
    };

    const sandboxOps: SandboxOps = {
      createSandbox: async () => {
        sandboxLog.push('create');
        return { sandboxId: 'sb-should-not-be-created' };
      },
      destroySandbox: async (id: string) => {
        sandboxLog.push(`destroy:${id}`);
      },
      pauseSandbox: async () => undefined,
      resumeSandbox: async () => undefined,
      snapshotSandbox: async (id: string) => {
        sandboxLog.push(`snapshot:${id}`);
        return {
          sandboxId: id,
          providerId: 'test',
          data: { tag: 'exit' },
          createdAt: new Date().toISOString(),
        };
      },
      restoreSandbox: async (snap) => {
        sandboxLog.push(`restore:${(snap.data as { tag: string }).tag}`);
        return 'sb-restored';
      },
      deleteSandboxSnapshot: async () => undefined,
      forkSandbox: async () => 'forked-sb',
    };

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-restore' },
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'go',
      sandboxOps,
      sandbox: { mode: 'from-snapshot', snapshot: priorSnapshot },
      sandboxShutdown: 'snapshot',
    });

    const stateManager = createAgentStateManager({});

    const result = await session.runSession({ stateManager });

    expect(result.sandboxId).toBe('sb-restored');
    // No base snapshot because the sandbox was restored, not freshly created.
    expect(result.baseSnapshot).toBeUndefined();
    expect(result.snapshot?.data).toEqual({ tag: 'exit' });
    expect(sandboxLog).toEqual([
      'restore:prior',
      'snapshot:sb-restored',
      'destroy:sb-restored',
    ]);
    expect(sandboxLog).not.toContain('create');
  });

  it("skips hydrateThread for mode:'new' threads but still flushes on exit", async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'system',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'fresh-thread' },
      runAgent: createScriptedRunAgent([{ message: 'ok', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'hi',
    });

    const stateManager = createAgentStateManager({});
    await session.runSession({ stateManager });

    expect(log.filter((l) => l.op === 'hydrateThread')).toHaveLength(0);
    const flushes = log.filter((l) => l.op === 'flushThread');
    expect(flushes).toHaveLength(1);
    expect(at(flushes, 0).args[0]).toBe('fresh-thread');
  });

  it('hydrates the target thread before continuing it', async () => {
    const { ops, log, stateStore } = createMockThreadOps();
    stateStore.set('existing-thread', {
      tasks: [],
      custom: { previous: true },
    });

    const session = await createSession({
      systemPrompt: 'system',
      agentName: 'TestAgent',
      thread: { mode: 'continue', threadId: 'existing-thread' },
      runAgent: createScriptedRunAgent([{ message: 'ok', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'follow-up',
    });

    const stateManager = createAgentStateManager({});
    await session.runSession({ stateManager });

    const hydrates = log.filter((l) => l.op === 'hydrateThread');
    expect(hydrates).toHaveLength(1);
    expect(at(hydrates, 0).args[0]).toBe('existing-thread');

    // hydrate runs strictly before loadThreadState so the load sees
    // fresh data when a cold tier is wired.
    const hydrateIdx = log.findIndex((l) => l.op === 'hydrateThread');
    const loadIdx = log.findIndex((l) => l.op === 'loadThreadState');
    expect(hydrateIdx).toBeLessThan(loadIdx);
  });

  it("hydrates the *source* thread (not the new one) on mode:'fork'", async () => {
    const { ops, log, stateStore } = createMockThreadOps();
    stateStore.set('src-thread', { tasks: [], custom: {} });

    const session = await createSession({
      systemPrompt: 'system',
      agentName: 'TestAgent',
      thread: { mode: 'fork', threadId: 'src-thread' },
      runAgent: createScriptedRunAgent([{ message: 'ok', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'fork me',
    });

    const stateManager = createAgentStateManager({});
    const result = await session.runSession({ stateManager });

    const hydrates = log.filter((l) => l.op === 'hydrateThread');
    expect(hydrates).toHaveLength(1);
    expect(at(hydrates, 0).args[0]).toBe('src-thread');

    // hydrate runs before forkThread so the source is hot before
    // the in-Redis fork copy.
    const hydrateIdx = log.findIndex((l) => l.op === 'hydrateThread');
    const forkIdx = log.findIndex((l) => l.op === 'forkThread');
    expect(hydrateIdx).toBeLessThan(forkIdx);

    // Flush still targets the *new* thread.
    const flushes = log.filter((l) => l.op === 'flushThread');
    expect(flushes).toHaveLength(1);
    expect(at(flushes, 0).args[0]).toBe(result.threadId);
    expect(at(flushes, 0).args[0]).not.toBe('src-thread');
  });

  // A caller records where a conversation came from off these.
  it.each([
    {
      mode: 'new' as const,
      thread: { mode: 'new' as const, threadId: 'fresh-thread' },
      expected: { threadId: 'fresh-thread', sourceThreadId: undefined },
    },
    {
      mode: 'continue' as const,
      thread: { mode: 'continue' as const, threadId: 'existing-thread' },
      expected: { threadId: 'existing-thread', sourceThreadId: undefined },
    },
    {
      mode: 'fork' as const,
      thread: { mode: 'fork' as const, threadId: 'src-thread' },
      expected: { sourceThreadId: 'src-thread' },
    },
  ])('reports threadMode $mode on exit and on the result', async (testCase) => {
    const { ops, stateStore } = createMockThreadOps();
    stateStore.set('existing-thread', { tasks: [], custom: {} });
    stateStore.set('src-thread', { tasks: [], custom: {} });
    const exits: Array<{
      threadMode: string;
      sourceThreadId?: string;
      threadId: string;
    }> = [];

    const session = await createSession({
      systemPrompt: 'system',
      agentName: 'TestAgent',
      thread: testCase.thread,
      runAgent: createScriptedRunAgent([{ message: 'ok', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'hi',
      onSessionExit: ({ threadMode, sourceThreadId, threadId }) => {
        exits.push({ threadMode, sourceThreadId, threadId });
      },
    });

    const stateManager = createAgentStateManager({});
    const result = await session.runSession({ stateManager });

    expect(result.threadMode).toBe(testCase.mode);
    expect(result.sourceThreadId).toBe(testCase.expected.sourceThreadId);
    expect(exits).toEqual([
      {
        threadMode: testCase.mode,
        sourceThreadId: testCase.expected.sourceThreadId,
        threadId: result.threadId,
      },
    ]);
    if (testCase.expected.threadId) {
      expect(result.threadId).toBe(testCase.expected.threadId);
    } else {
      // A fork always mints a fresh id, which is what stops a thread from
      // being its own ancestor.
      expect(result.threadId).not.toBe('src-thread');
    }
  });

  it('flushThread runs even when the session fails', async () => {
    const { ops, log } = createMockThreadOps();

    const session = await createSession({
      systemPrompt: 'system',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'fail-thread' },
      runAgent: async () => {
        throw new Error('boom');
      },
      threadOps: ops,
      buildContextMessage: () => 'hi',
    });

    const stateManager = createAgentStateManager({});
    await expect(session.runSession({ stateManager })).rejects.toThrow(/boom/);

    const flushes = log.filter((l) => l.op === 'flushThread');
    expect(flushes).toHaveLength(1);
    expect(at(flushes, 0).args[0]).toBe('fail-thread');
  });

  it('flushThread runs after saveThreadState', async () => {
    const { ops, log } = createMockThreadOps();
    const session = await createSession({
      systemPrompt: 'system',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'ordered-thread' },
      runAgent: createScriptedRunAgent([{ message: 'ok', toolCalls: [] }]),
      threadOps: ops,
      buildContextMessage: () => 'hi',
    });
    const stateManager = createAgentStateManager({});
    await session.runSession({ stateManager });

    const saveIdx = log.findIndex((l) => l.op === 'saveThreadState');
    const flushIdx = log.findIndex((l) => l.op === 'flushThread');
    expect(saveIdx).toBeGreaterThanOrEqual(0);
    expect(flushIdx).toBeGreaterThan(saveIdx);
  });
});

describe('createSession background subagents', () => {
  beforeEach(() => {
    idCounter = 0;
    BACKGROUND_CHILDREN.clear();
    LOG_WARN.mockClear();
  });

  const researcher: SubagentConfig = {
    agentName: 'Researcher',
    description: 'Researches things',
    workflow: async () => ({
      toolResponse: 'unused',
      data: null,
    }),
  };

  // Each subagent is exposed as its own named tool; the registration injects
  // `subagent` when it routes the call into the shared handler.
  const launchCall: RawToolCall = {
    id: 'tc-1',
    name: 'Researcher',
    args: {
      description: 'look up pricing',
      prompt: 'go',
      background: true,
    },
  };

  async function settleOnlyChild(value: unknown): Promise<void> {
    const entry = [...BACKGROUND_CHILDREN.values()][0];
    if (!entry) throw new Error('no background child was started');
    entry.resolve(value);
  }

  /**
   * Settles the child once it exists, so the session is already parked
   * waiting. Callers schedule this from inside `runAgent`, before the
   * launching tool call has been dispatched.
   */
  function settleSoon(value: unknown): void {
    void (async () => {
      for (let i = 0; i < 100; i++) {
        await Promise.resolve();
        if (BACKGROUND_CHILDREN.size > 0) {
          await settleOnlyChild(value);
          return;
        }
      }
      throw new Error('no background child was started');
    })();
  }

  const childResult = {
    toolResponse: 'pricing is $10',
    data: null,
    threadId: 'child-thread-1',
    usage: { inputTokens: 10, outputTokens: 5 },
  };

  it('uses buildSubagentNotification when the session provides one', async () => {
    const { ops, log } = createMockThreadOps();
    let call = 0;

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      threadOps: ops,
      subagents: [researcher],
      subagentBackground: true,
      buildContextMessage: () => 'go',
      buildSubagentNotification: (entries) =>
        `custom: ${entries.map((e) => e.agentName).join(',')}`,
      runAgent: async () => {
        call += 1;
        if (call === 1) {
          return { message: 'launching', rawToolCalls: [launchCall] };
        }
        if (call === 2) {
          settleSoon(childResult);
          return { message: 'waiting', rawToolCalls: [] };
        }
        return { message: 'done', rawToolCalls: [] };
      },
    });

    const stateManager = createAgentStateManager({});
    await session.runSession({ stateManager });

    const appended = log.filter(
      (e) =>
        e.op === 'appendHumanMessage' && e.args[2] === 'custom: Researcher',
    );
    expect(appended).toHaveLength(1);
  });

  it('tells the model call when a background subagent is still at work', async () => {
    const { ops } = createMockThreadOps();
    const told: (true | undefined)[] = [];

    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      threadOps: ops,
      subagents: [researcher],
      subagentBackground: true,
      buildContextMessage: () => 'go',
      runAgent: async ({ backgroundPending }) => {
        told.push(backgroundPending);
        if (told.length === 1) {
          return { message: 'launching', rawToolCalls: [launchCall] };
        }
        if (told.length === 2) {
          settleSoon(childResult);
          return { message: 'waiting', rawToolCalls: [] };
        }
        return { message: 'done', rawToolCalls: [] };
      },
    });

    await session.runSession({ stateManager: createAgentStateManager({}) });

    expect(told).toEqual([undefined, true, undefined]);
  });

  it('exposes the wait tool only when background launching is enabled', async () => {
    const callWaitTool = async (
      background: boolean,
    ): Promise<{ op: string; args: unknown[] }[]> => {
      const { ops, log } = createMockThreadOps();
      let call = 0;
      const session = await createSession({
        systemPrompt: 'test',
        agentName: 'TestAgent',
        thread: { mode: 'new', threadId: 'thread-1' },
        threadOps: ops,
        subagents: [researcher],
        subagentBackground: background,
        buildContextMessage: () => 'go',
        runAgent: async () => {
          call += 1;
          if (call === 1) {
            return {
              message: 'waiting',
              rawToolCalls: [
                { id: 'tc-w', name: 'SubagentWait', args: {} },
              ] as RawToolCall[],
            };
          }
          return { message: 'done', rawToolCalls: [] };
        },
      });
      const stateManager = createAgentStateManager({});
      await session.runSession({ stateManager });
      return log.filter((e) => e.op === 'appendToolResult');
    };

    const withoutTool = await callWaitTool(false);
    expect(JSON.stringify(withoutTool)).toContain(
      'Tool SubagentWait not found',
    );

    const withTool = await callWaitTool(true);
    expect(JSON.stringify(withTool)).toContain(
      'No background subagents are pending.',
    );
  });
});

describe('createSession background tools', () => {
  it("waits for a tool's background work, delivers it and takes another turn", async () => {
    const { ops, log } = createMockThreadOps();
    let finish!: (text: string) => void;
    const work = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const launcher = defineTool({
      name: 'Launch' as const,
      description: 'starts work',
      schema: z.object({}),
      handler: async (
        _args: Record<string, never>,
        ctx: RouterContext,
      ): Promise<ToolHandlerResponse<null>> => {
        const taskId = ctx.runInBackground?.({
          description: 'slow work',
          run: () => work,
        });
        return { toolResponse: `started ${taskId}`, data: null };
      },
    });

    const seen: number[] = [];
    let call = 0;
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      threadOps: ops,
      tools: { Launch: launcher },
      buildContextMessage: () => 'go',
      runAgent: async () => {
        call += 1;
        seen.push(log.filter((e) => e.op === 'appendHumanMessage').length);
        if (call === 1) {
          return {
            message: 'launching',
            rawToolCalls: [{ id: 'tc-1', name: 'Launch', args: {} }],
          };
        }
        if (call === 2) {
          void Promise.resolve().then(() => finish('the result'));
        }
        return { message: 'done', rawToolCalls: [] };
      },
    });

    const stateManager = createAgentStateManager({});
    await session.runSession({ stateManager });

    expect(call).toBe(3);
    const toolResult = log.find((e) => e.op === 'appendToolResult');
    expect(JSON.stringify(toolResult)).toContain('started Launch-tc-1');
    const notice = log.filter(
      (e) =>
        e.op === 'appendHumanMessage' &&
        String(e.args[2]).includes('<background-task-notification>'),
    );
    expect(notice).toHaveLength(1);
    expect(String(notice[0]?.args[2])).toContain('the result');
    // Delivered before the third model call, not the second.
    expect(seen[2]).toBeGreaterThan(seen[1] ?? 0);
  });
});

describe('createSession action log', () => {
  beforeEach(() => {
    idCounter = 0;
    LOG_WARN.mockClear();
  });

  const echoScript = (): TurnScript[] => [
    {
      message: 'Let me echo that.',
      toolCalls: [{ id: 'tc-1', name: 'Echo', args: { text: 'hello' } }],
    },
    { message: 'Done.', toolCalls: [] },
  ];

  const restoredEntry: ActionLogEntry = {
    kind: 'note',
    id: 'earlier-wf#1',
    seq: 1,
    at: '2026-01-01T00:00:00.000Z',
    agent: {
      name: 'TestAgent',
      workflowId: 'earlier-wf',
      path: ['earlier-wf'],
    },
    label: 'from an earlier run',
  };

  async function runEcho(options: {
    actionLog?: ActionLogConfig;
    actionLogRelay?: ActionLogRelay;
    tools?: ToolMap;
    threadId?: string;
  }) {
    const { ops, log, stateStore } = createMockThreadOps();
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: options.threadId ?? 'thread-log' },
      runAgent: createScriptedRunAgent(echoScript()),
      threadOps: ops,
      tools: options.tools ?? { Echo: createEchoTool() },
      buildContextMessage: () => 'Echo hello for me.',
      ...(options.actionLog && { actionLog: options.actionLog }),
      ...(options.actionLogRelay && { actionLogRelay: options.actionLogRelay }),
    });
    const stateManager = createAgentStateManager({});
    const result = await session.runSession({ stateManager });
    return { result, stateManager, log, stateStore };
  }

  it('records nothing without opt-in and leaves the slice as it was', async () => {
    const { stateManager, stateStore } = await runEcho({});

    expect(stateManager.actionLog.isEnabled()).toBe(false);
    expect(stateManager.actionLog.list()).toEqual([]);
    expect(stateManager.actionLog.note('ignored')).toBeUndefined();
    expect(stateStore.get('thread-log')).not.toHaveProperty('actionLog');
  });

  it('records only notes with an empty config', async () => {
    let manager: ReturnType<typeof createAgentStateManager> | undefined;
    const noting = defineTool({
      name: 'Echo' as const,
      description: 'echoes and notes',
      schema: z.object({ text: z.string() }),
      handler: async (
        args: { text: string },
        _ctx: RouterContext,
      ): Promise<ToolHandlerResponse<null>> => {
        manager?.actionLog.note('Echoed something', {
          length: args.text.length,
        });
        return { toolResponse: `Echo: ${args.text}`, data: null };
      },
    });
    const { ops } = createMockThreadOps();
    const session = await createSession({
      systemPrompt: 't',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-notes' },
      runAgent: createScriptedRunAgent(echoScript()),
      threadOps: ops,
      tools: { Echo: noting },
      buildContextMessage: () => 'go',
      actionLog: {},
    });
    manager = createAgentStateManager({});

    await session.runSession({ stateManager: manager });

    expect(manager.actionLog.list()).toEqual([
      expect.objectContaining({
        kind: 'note',
        id: 'wf-1#1',
        label: 'Echoed something',
        data: { length: 5 },
        agent: { name: 'TestAgent', workflowId: 'wf-1', path: ['wf-1'] },
      }),
    ]);
  });

  it('records every lifecycle kind in order when all are switched on, without args or results', async () => {
    const { stateManager } = await runEcho({
      actionLog: { kinds: ACTION_LOG_LIFECYCLE_KINDS },
    });
    const entries = stateManager.actionLog.list();

    expect(entries.map((e) => e.kind)).toEqual([
      'session.start',
      'turn.start',
      'tool.start',
      'tool.end',
      'turn.end',
      'turn.start',
      'turn.end',
      'session.end',
    ]);
    expect(entries.map((e) => e.id)).toEqual(
      entries.map((_, i) => `wf-1#${i + 1}`),
    );
    expect(entries.every((e) => e.agent.path.join() === 'wf-1')).toBe(true);
    const start = entries[2] as Extract<ActionLogEntry, { kind: 'tool.start' }>;
    const end = entries[3] as Extract<ActionLogEntry, { kind: 'tool.end' }>;
    expect(end).toMatchObject({
      tool: 'Echo',
      toolCallId: 'tc-1',
      startId: start.id,
      status: 'completed',
      turn: 1,
    });
    expect(entries[7]).toMatchObject({
      kind: 'session.end',
      exitReason: 'completed',
      turns: 2,
    });
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('hello');
    expect(serialized).not.toContain('echoed');
  });

  it('records only the collectively enabled kinds', async () => {
    const { stateManager } = await runEcho({
      actionLog: { kinds: ['tool.end', 'session.end'] },
    });

    expect(stateManager.actionLog.list().map((e) => e.kind)).toEqual([
      'tool.end',
      'session.end',
    ]);
  });

  it('lets a tool turn on its own kinds and label them, with the session hook filling gaps', async () => {
    const echo = defineTool({
      ...createEchoTool(),
      actionLog: {
        kinds: ['tool.end'],
        describe: (_draft, ctx) =>
          ctx.kind === 'tool.end'
            ? {
                label: `Echoed ${(ctx.toolCall.args as { text: string }).text}`,
              }
            : undefined,
      },
    });
    const { stateManager } = await runEcho({
      tools: { Echo: echo },
      actionLog: {
        describe: () => ({ label: 'session label', data: { from: 'session' } }),
      },
    });

    expect(stateManager.actionLog.list()).toEqual([
      expect.objectContaining({
        kind: 'tool.end',
        label: 'Echoed hello',
        data: { from: 'session' },
      }),
    ]);
  });

  it('keeps an opted-out tool off the collective kinds', async () => {
    const echo = defineTool({ ...createEchoTool(), actionLog: false });
    const { stateManager } = await runEcho({
      tools: { Echo: echo },
      actionLog: { kinds: ['tool.start', 'tool.end', 'turn.end'] },
    });

    expect(stateManager.actionLog.list().map((e) => e.kind)).toEqual([
      'turn.end',
      'turn.end',
    ]);
  });

  it('records an entry unlabelled and warns once when describe throws', async () => {
    const { stateManager } = await runEcho({
      actionLog: {
        kinds: ['tool.end'],
        describe: () => {
          throw new Error('bad hook');
        },
      },
    });

    expect(stateManager.actionLog.list()).toEqual([
      expect.objectContaining({ kind: 'tool.end', status: 'completed' }),
    ]);
    expect(stateManager.actionLog.list()[0]).not.toHaveProperty('label');
    expect(LOG_WARN).toHaveBeenCalledWith(
      'action log describe hook failed',
      expect.objectContaining({ kind: 'tool.end' }),
    );
  });

  it('records a rewound tool call and turn', async () => {
    let calls = 0;
    const rewinder = defineTool({
      name: 'Echo' as const,
      description: 'rewinds once',
      schema: z.object({ text: z.string() }),
      handler: async (): Promise<ToolHandlerResponse<null>> => {
        calls++;
        return calls === 1
          ? { toolResponse: 'again', data: null, rewind: true }
          : { toolResponse: 'ok', data: null };
      },
    });
    const { ops } = createMockThreadOps();
    const session = await createSession({
      systemPrompt: 't',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-rewind' },
      runAgent: createScriptedRunAgent([
        {
          message: 'try',
          toolCalls: [{ id: 'tc-1', name: 'Echo', args: { text: 'a' } }],
        },
        {
          message: 'retry',
          toolCalls: [{ id: 'tc-2', name: 'Echo', args: { text: 'a' } }],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Echo: rewinder },
      buildContextMessage: () => 'go',
      actionLog: { kinds: ['tool.end', 'turn.end'] },
    });
    const stateManager = createAgentStateManager({});

    await session.runSession({ stateManager });

    const entries = stateManager.actionLog.list();
    expect(
      entries
        .filter((e) => e.kind === 'tool.end')
        .map((e) => (e as { status: string }).status),
    ).toEqual(['rewound', 'completed']);
    expect(
      entries
        .filter((e) => e.kind === 'turn.end')
        .map((e) => (e as { outcome: string }).outcome),
    ).toEqual(['rewound', 'committed', 'committed']);
  });

  it('records a human message injected through the update handler', async () => {
    const { stateManager } = await runEcho({
      actionLog: { kinds: ['human.message'] },
    });
    const addMessage = SESSION_HANDLERS.get('addTestAgentMessage') as (
      message: unknown,
    ) => Promise<void>;

    await addMessage('one more thing');

    expect(stateManager.actionLog.list()).toEqual([
      expect.objectContaining({ kind: 'human.message' }),
    ]);
  });

  it('keeps the newest entries within the bound and counts the rest', async () => {
    const { stateManager } = await runEcho({
      actionLog: { kinds: ACTION_LOG_LIFECYCLE_KINDS, maxEntries: 3 },
    });

    expect(stateManager.actionLog.list().map((e) => e.kind)).toEqual([
      'turn.start',
      'turn.end',
      'session.end',
    ]);
    expect(stateManager.actionLog.dropped()).toBe(5);
  });

  it('saves the log with the thread state, session.end included, and marks a failed exit', async () => {
    const { ops, stateStore } = createMockThreadOps();
    const session = await createSession({
      systemPrompt: 't',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-fail' },
      runAgent: async () => {
        throw new Error('model down');
      },
      threadOps: ops,
      buildContextMessage: () => 'go',
      actionLog: { kinds: ['session.start', 'session.end'] },
    });
    const stateManager = createAgentStateManager({});

    await expect(session.runSession({ stateManager })).rejects.toThrow(
      'model down',
    );

    const saved = stateStore.get('thread-fail');
    expect(saved?.actionLog?.entries.map((e) => e.kind)).toEqual([
      'session.start',
      'session.end',
    ]);
    expect(saved?.actionLog?.entries[1]).toMatchObject({
      exitReason: 'failed',
    });
    expect(saved?.actionLog?.dropped).toBe(0);
  });

  it('restores the thread’s log on continue before the first turn and carries it forward', async () => {
    for (const actionLog of [{}, undefined]) {
      const { ops, stateStore } = createMockThreadOps();
      stateStore.set('thread-cont', {
        tasks: [],
        custom: {},
        actionLog: { entries: [restoredEntry], dropped: 2 },
      });
      let seenBeforeFirstTurn: string[] = [];
      const session = await createSession({
        systemPrompt: 't',
        agentName: 'TestAgent',
        thread: { mode: 'continue', threadId: 'thread-cont' },
        runAgent: async () => {
          seenBeforeFirstTurn = stateManager.actionLog.list().map((e) => e.id);
          return { message: 'done', rawToolCalls: [], usage: undefined };
        },
        threadOps: ops,
        buildContextMessage: () => 'continue',
        ...(actionLog && { actionLog }),
      });
      const stateManager = createAgentStateManager({});

      await session.runSession({ stateManager });

      expect(seenBeforeFirstTurn).toEqual(['earlier-wf#1']);
      expect(stateStore.get('thread-cont')?.actionLog).toEqual({
        entries: [restoredEntry],
        dropped: 2,
      });
    }
  });

  it("keeps the source log in the fork's store, holding and relaying only what the fork writes", async () => {
    let manager: ReturnType<typeof createAgentStateManager> | undefined;
    const noting = defineTool({
      name: 'Echo' as const,
      description: 'notes',
      schema: z.object({ text: z.string() }),
      handler: async (): Promise<ToolHandlerResponse<null>> => {
        manager?.actionLog.note('fork note');
        return { toolResponse: 'ok', data: null };
      },
    });
    const { ops, log, stateStore } = createMockThreadOps();
    stateStore.set('source-log', {
      tasks: [],
      custom: {},
      actionLog: { entries: [restoredEntry], dropped: 0 },
    });
    const push = vi.fn();
    const session = await createSession({
      systemPrompt: 't',
      agentName: 'TestAgent',
      thread: { mode: 'fork', threadId: 'source-log' },
      runAgent: createScriptedRunAgent(echoScript()),
      threadOps: ops,
      tools: { Echo: noting },
      buildContextMessage: () => 'go',
      actionLog: {},
      actionLogRelay: {
        mode: 'live',
        parentPath: ['root-wf'],
        push,
        flush: async () => undefined,
        flushOnFailure: async () => undefined,
        markDropped: () => undefined,
        bundle: () => undefined,
      },
    });
    manager = createAgentStateManager({});

    await session.runSession({ stateManager: manager });

    expect(manager.actionLog.list().map((e) => e.id)).toEqual(['wf-1#1']);
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'note',
        label: 'fork note',
        agent: {
          name: 'TestAgent',
          workflowId: 'wf-1',
          path: ['root-wf', 'wf-1'],
        },
      }),
    );
    const save = log.find((l) => l.op === 'saveThreadState');
    expect(save).toBeDefined();
    const slice = save?.args[1] as PersistedThreadState | undefined;
    expect(slice?.actionLog?.entries.map((e) => e.id)).toEqual([
      'earlier-wf#1',
      'wf-1#1',
    ]);
  });

  it('pushes nothing up a relay in mode none', async () => {
    const push = vi.fn();
    const { stateManager } = await runEcho({
      actionLog: { kinds: ACTION_LOG_LIFECYCLE_KINDS },
      actionLogRelay: {
        mode: 'none',
        parentPath: ['root-wf'],
        push,
        flush: async () => undefined,
        flushOnFailure: async () => undefined,
        markDropped: () => undefined,
        bundle: () => undefined,
      },
    });

    expect(stateManager.actionLog.list().length).toBeGreaterThan(0);
    expect(push).not.toHaveBeenCalled();
  });

  it('consumes the same ids and issues the same thread operations with the log on or off', async () => {
    const silent = await runEcho({});
    const silentIds = idCounter;
    idCounter = 0;
    const recording = await runEcho({
      actionLog: { kinds: ACTION_LOG_LIFECYCLE_KINDS },
    });

    expect(idCounter).toBe(silentIds);
    expect(recording.log.map((l) => l.op)).toEqual(silent.log.map((l) => l.op));
  });
});

describe('createSession action log nested evictions', () => {
  it('forwards a child bundle’s eviction count up its own relay', async () => {
    const markDropped = vi.fn();
    let manager: ReturnType<typeof createAgentStateManager> | undefined;
    const relaying = defineTool({
      name: 'Echo' as const,
      description: 'relays a child bundle',
      schema: z.object({ text: z.string() }),
      handler: async (): Promise<ToolHandlerResponse<null>> => {
        manager?.actionLog.markDropped(7);
        return { toolResponse: 'ok', data: null };
      },
    });
    const { ops } = createMockThreadOps();
    const session = await createSession({
      systemPrompt: 't',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-nested' },
      runAgent: createScriptedRunAgent([
        {
          message: 'go',
          toolCalls: [{ id: 'tc-1', name: 'Echo', args: { text: 'x' } }],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Echo: relaying },
      buildContextMessage: () => 'go',
      actionLog: {},
      actionLogRelay: {
        mode: 'live',
        parentPath: ['root-wf'],
        push: () => undefined,
        flush: async () => undefined,
        flushOnFailure: async () => undefined,
        markDropped,
        bundle: () => undefined,
      },
    });
    manager = createAgentStateManager({});

    await session.runSession({ stateManager: manager });

    expect(markDropped).toHaveBeenCalledWith(7);
    expect(manager.actionLog.dropped()).toBe(7);
  });
});

it("reports the final response's text as the answer, and none for an empty one", async () => {
  const run = async (text: string) => {
    const { ops } = createMockThreadOps();
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-1' },
      runAgent: async () => ({ message: 'done', text, rawToolCalls: [] }),
      threadOps: ops,
      buildContextMessage: () => 'hi',
    });
    return session.runSession({ stateManager: createAgentStateManager({}) });
  };
  expect((await run('the answer')).answerText).toBe('the answer');
  expect(await run('')).not.toHaveProperty('answerText');
});

it('does not schedule an append activity for a response saved by the model activity', async () => {
  const { ops, log } = createMockThreadOps();
  const session = await createSession({
    systemPrompt: 'test',
    agentName: 'TestAgent',
    thread: { mode: 'new', threadId: 'thread-1' },
    runAgent: async () => ({
      message: 'done',
      rawToolCalls: [],
      resultAppended: true,
    }),
    threadOps: ops,
    buildContextMessage: () => 'hi',
  });
  const result = await session.runSession({
    stateManager: createAgentStateManager({}),
  });
  expect(result.finalMessage).toBe('done');
  expect(log.filter((entry) => entry.op === 'appendAgentMessage')).toEqual([]);
});

describe('createSession sendMessage', () => {
  beforeEach(() => {
    idCounter = 0;
  });

  type Session = Awaited<ReturnType<typeof createSession<ToolMap>>>;

  /** The thread as the ops wrote it: who said what, in order. */
  function transcriptOf(
    log: ReturnType<typeof createMockThreadOps>['log'],
  ): string[] {
    return log.flatMap((entry) => {
      if (entry.op === 'appendHumanMessage') return [`human: ${entry.args[2]}`];
      if (entry.op === 'appendAgentMessage') return [`agent: ${entry.args[2]}`];
      if (entry.op === 'appendToolResult') return ['tool result'];
      return [];
    });
  }

  /** A tool that hands the session messages while it runs. */
  function sendingTool(
    session: () => Session,
    messages: { text: string; delivery: 'queue' | 'interrupt' }[],
  ) {
    return defineTool({
      name: 'Send' as const,
      description: 'sends messages while it runs',
      schema: z.object({}),
      handler: async (): Promise<ToolHandlerResponse<null>> => {
        for (const { text, delivery } of messages) {
          session().sendMessage(text, { delivery });
        }
        return { toolResponse: 'sent', data: null };
      },
    });
  }

  const newStateManager = () => createAgentStateManager({});

  it('answers a queued message once the answer before it is finished, in the same session', async () => {
    const { ops, log } = createMockThreadOps();
    let session!: Session;
    let call = 0;
    session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-queue' },
      threadOps: ops,
      buildContextMessage: () => 'go',
      runAgent: async () => {
        call += 1;
        if (call === 1) {
          expect(session.sendMessage('and then?')).toBe(true);
          expect(session.pendingMessages()).toBe(1);
          return { message: 'first answer', rawToolCalls: [] };
        }
        return { message: 'second answer', rawToolCalls: [] };
      },
    });

    const result = await session.runSession({
      stateManager: newStateManager(),
    });

    expect(transcriptOf(log)).toEqual([
      'human: go',
      'agent: first answer',
      'human: and then?',
      'agent: second answer',
    ]);
    expect(result).toEqual(
      expect.objectContaining({
        exitReason: 'completed',
        finalMessage: 'second answer',
        undeliveredMessages: [],
      }),
    );
  });

  it('delivers a message sent to interrupt after the running tools, before the next model call, and keeps a queued one for the end of the answer', async () => {
    const { ops, log } = createMockThreadOps();
    let session!: Session;
    session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-interrupt' },
      threadOps: ops,
      buildContextMessage: () => 'go',
      tools: {
        Send: sendingTool(
          () => session,
          [
            { text: 'later', delivery: 'queue' },
            { text: 'now', delivery: 'interrupt' },
          ],
        ),
      },
      runAgent: createScriptedRunAgent([
        {
          message: 'calling Send',
          toolCalls: [{ id: 'tc-1', name: 'Send', args: {} }],
        },
        { message: 'answered now', toolCalls: [] },
        { message: 'answered later', toolCalls: [] },
      ]),
    });

    const result = await session.runSession({
      stateManager: newStateManager(),
    });

    expect(transcriptOf(log)).toEqual([
      'human: go',
      'agent: calling Send',
      'tool result',
      'human: now',
      'agent: answered now',
      'human: later',
      'agent: answered later',
    ]);
    expect(result.finalMessage).toBe('answered later');
  });

  it('hands back what it never delivered, and takes nothing once it has ended', async () => {
    const { ops } = createMockThreadOps();
    let session!: Session;
    session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-undelivered' },
      threadOps: ops,
      buildContextMessage: () => 'go',
      maxTurns: 1,
      runAgent: async () => {
        session.sendMessage('one more');
        return { message: 'answer', rawToolCalls: [] };
      },
    });

    const result = await session.runSession({
      stateManager: newStateManager(),
    });

    expect(result.exitReason).toBe('max_turns');
    expect(result.undeliveredMessages).toEqual([{ message: 'one more' }]);
    expect(session.sendMessage('too late')).toBe(false);
    expect(session.pendingMessages()).toBe(0);
  });

  it('gives each message it takes its own turns with turnsPerMessage', async () => {
    const { ops, log } = createMockThreadOps();
    let session!: Session;
    let call = 0;
    session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-budget' },
      threadOps: ops,
      buildContextMessage: () => 'go',
      maxTurns: 1,
      turnsPerMessage: 1,
      runAgent: async () => {
        call += 1;
        if (call === 1) session.sendMessage('one more');
        return { message: `answer ${call}`, rawToolCalls: [] };
      },
    });

    const result = await session.runSession({
      stateManager: newStateManager(),
    });

    expect(result.exitReason).toBe('completed');
    expect(transcriptOf(log)).toEqual([
      'human: go',
      'agent: answer 1',
      'human: one more',
      'agent: answer 2',
    ]);
  });

  it('adds no turns for a message sent with ownTurns false', async () => {
    const { ops, log } = createMockThreadOps();
    let session!: Session;
    let call = 0;
    session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-no-own-turns' },
      threadOps: ops,
      buildContextMessage: () => 'go',
      maxTurns: 1,
      turnsPerMessage: 1,
      runAgent: async () => {
        call += 1;
        if (call === 1) session.sendMessage('a notice', { ownTurns: false });
        return { message: `answer ${call}`, rawToolCalls: [] };
      },
    });

    const result = await session.runSession({
      stateManager: newStateManager(),
    });

    expect(transcriptOf(log)).toEqual(['human: go', 'agent: answer 1']);
    expect(result.undeliveredMessages).toEqual([]);
  });
});

describe('thread lineage ledger', () => {
  async function run(
    thread:
      | { mode: 'new'; threadId: string }
      | { mode: 'continue'; threadId: string }
      | { mode: 'fork'; threadId: string },
    stateStore?: Map<string, PersistedThreadState>,
  ) {
    const mock = createMockThreadOps();
    if (stateStore) {
      for (const [key, value] of stateStore) mock.stateStore.set(key, value);
    }
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread,
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      threadOps: mock.ops,
      buildContextMessage: () => 'go',
    });
    const stateManager = createAgentStateManager({});
    const result = await session.runSession({ stateManager });
    return { result, saved: mock.stateStore, log: mock.log };
  }

  it('records the execution as the opener of a new thread and closes it on exit', async () => {
    const { saved } = await run({ mode: 'new', threadId: 't-new' });
    const ledger = saved.get('t-new')?.lineage;
    expect(ledger).toMatchObject({
      v: 1,
      dropped: 0,
      writers: [
        {
          execution: { workflowId: 'wf-1', runId: 'wf-1-run' },
          workflowType: 'TestWorkflow',
          agentName: 'TestAgent',
          mode: 'new',
          sessions: 1,
          exitReason: 'completed',
          status: 'COMPLETED',
          groupRunId: 'wf-1-run',
          groupRelation: 'group-root',
        },
      ],
    });
    expect(ledger).not.toHaveProperty('source');
    const writer = ledger?.writers[0];
    expect(writer?.endedAt).toBeDefined();
    expect(writer?.assistantMessageIds?.first).toBe(
      writer?.assistantMessageIds?.last,
    );
  });

  it('keeps the system prompt and tools its turns were sent with, named by its writer', async () => {
    const { saved } = await run({ mode: 'new', threadId: 't-prefix' });
    const state = saved.get('t-prefix');
    const fingerprint = state?.lineage?.writers[0]?.requestPrefix;
    expect(fingerprint).toBeDefined();
    expect(state?.requestPrefixes).toEqual({
      [fingerprint as string]: { systemPrompt: 'test', tools: [] },
    });
  });

  it('extends the ledger a continued thread carries and counts the session', async () => {
    const first = await run({ mode: 'new', threadId: 't-cont' });
    const second = await run(
      { mode: 'continue', threadId: 't-cont' },
      first.saved,
    );
    const ledger = second.saved.get('t-cont')?.lineage;
    expect(ledger?.writers).toHaveLength(1);
    expect(ledger?.writers[0]).toMatchObject({ mode: 'new', sessions: 2 });
    expect(ledger?.writers[0]?.assistantMessageIds?.first).toBe(
      first.saved.get('t-cont')?.lineage?.writers[0]?.assistantMessageIds
        ?.first,
    );
  });

  it("records the run's turn range before a save mid-run, not only at exit", async () => {
    const { ops, log } = createMockThreadOps();
    const persistTool = defineTool({
      name: 'Persist' as const,
      description: 'calls persistThreadState',
      schema: z.object({}),
      handler: async (_args: Record<string, never>, ctx: RouterContext) => {
        await ctx.persistThreadState?.();
        return { toolResponse: 'ok', data: null };
      },
    });
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 't-mid' },
      runAgent: createScriptedRunAgent([
        {
          message: 'save',
          toolCalls: [{ id: 'tc-1', name: 'Persist', args: {} }],
        },
        { message: 'done', toolCalls: [] },
      ]),
      threadOps: ops,
      tools: { Persist: persistTool },
      buildContextMessage: () => 'go',
    });

    await session.runSession({
      stateManager: createAgentStateManager({}),
    });

    const firstAssistant = log.find(
      (entry) => entry.op === 'appendAgentMessage',
    )?.args[1];
    const midRun = log.find((entry) => entry.op === 'saveThreadState')
      ?.args[1] as PersistedThreadState | undefined;
    expect(firstAssistant).toBeDefined();
    expect(midRun?.lineage?.writers[0]?.assistantMessageIds).toEqual({
      first: firstAssistant,
      last: firstAssistant,
    });
    expect(midRun?.lineage?.writers[0]?.endedAt).toBeUndefined();
  });

  it('starts a fork on its own ledger that points at the source', async () => {
    const source = await run({ mode: 'new', threadId: 't-src' });
    const { result, saved } = await run(
      { mode: 'fork', threadId: 't-src' },
      source.saved,
    );
    const ledger = saved.get(result.threadId)?.lineage;
    expect(ledger?.source).toMatchObject({
      threadKey: 'messages',
      threadId: 't-src',
      byExecution: { workflowId: 'wf-1', runId: 'wf-1-run' },
    });
    expect(ledger?.writers).toHaveLength(1);
    expect(ledger?.writers[0]).toMatchObject({ mode: 'fork', sessions: 1 });
  });

  describe('run group search attribute', () => {
    beforeEach(() => {
      runGroup.searchAttributes = {};
      runGroup.upserts = [];
      runGroup.starter = undefined;
    });

    async function runGrouped(lineage?: LineageInit) {
      const mock = createMockThreadOps();
      const session = await createSession({
        systemPrompt: 'test',
        agentName: 'TestAgent',
        thread: { mode: 'new', threadId: 't-group' },
        groupSearchAttribute: 'runGroup',
        ...(lineage && { lineage }),
        runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
        threadOps: mock.ops,
        buildContextMessage: () => 'go',
      });
      await session.runSession({
        stateManager: createAgentStateManager({}),
      });
      return mock.stateStore.get('t-group')?.lineage?.writers[0];
    }

    it('publishes the group a new execution opens', async () => {
      const writer = await runGrouped();
      expect(writer).toMatchObject({
        groupRunId: 'wf-1-run',
        groupRelation: 'group-root',
      });
      expect(runGroup.upserts).toEqual([{ runGroup: ['wf-1-run'] }]);
    });

    it('joins the group it inherited without setting it again', async () => {
      runGroup.searchAttributes = { runGroup: ['parent-run'] };
      const writer = await runGrouped();
      expect(writer).toMatchObject({
        groupRunId: 'parent-run',
        groupRelation: 'continuation',
      });
      expect(runGroup.upserts).toEqual([]);
    });

    it('opens its own group when a plain workflow started it and asked', async () => {
      runGroup.starter = {
        workflowId: 'coordinator',
        runId: 'coordinator-run',
      };

      expect(await runGrouped()).toMatchObject({
        groupRunId: 'coordinator-run',
        groupRelation: 'child',
      });
      runGroup.upserts = [];
      const writer = await runGrouped({ group: 'new' });
      expect(writer).toMatchObject({
        groupRunId: 'wf-1-run',
        groupRelation: 'group-root',
        parent: { workflowId: 'coordinator', runId: 'coordinator-run' },
      });
      expect(runGroup.upserts).toEqual([{ runGroup: ['wf-1-run'] }]);
    });

    it('keeps the group it published before the session, once', async () => {
      runGroup.starter = {
        workflowId: 'coordinator',
        runId: 'coordinator-run',
      };
      runGroup.searchAttributes = { runGroup: ['wf-1-run'] };

      expect(await runGrouped({ group: 'new' })).toMatchObject({
        groupRunId: 'wf-1-run',
        groupRelation: 'group-root',
      });
      expect(runGroup.upserts).toEqual([]);
    });
  });
});

describe('sidecar analyser', () => {
  type SidecarCall = Parameters<SidecarActivity>[0];
  const finalAnswer = JSON.stringify({
    summary: {
      abstract: 'Asked to echo; echoed.',
      outcome: 'Done.',
      phases: [{ kind: 'act', fromTurn: 1, toTurn: 2, text: 'Echoed twice.' }],
    },
    findings: [
      {
        category: 'wasted_effort',
        severity: 'low',
        summary: 'Echoed the same text twice.',
        evidence: [{ turn: 2, quote: 'Echo: again' }],
        confidence: 0.5,
      },
    ],
    reviewNotes: [
      {
        severity: 'medium',
        summary: 'The echoed text was never checked against the ask.',
        evidence: [{ turn: 1 }],
      },
    ],
  });
  const usage: TokenUsage = { inputTokens: 100, outputTokens: 5 };

  /**
   * Answers like the real activity: `turns` counts the assistant messages
   * the mock thread holds through `throughMessageId` (all of them without it).
   */
  type SidecarReply =
    string | { text: string; toolCall: { name: string; input: unknown } };

  function fakeSidecar(
    respond: (
      call: SidecarCall,
      index: number,
    ) => Promise<SidecarReply> | SidecarReply,
    threadLog: { current: { op: string; args: unknown[] }[] } = { current: [] },
  ) {
    const calls: SidecarCall[] = [];
    const turnsThrough = (
      throughMessageId: string | undefined,
      fromMessageId: string | undefined,
    ): number => {
      const appended = threadLog.current.filter(
        (entry) => entry.op === 'appendAgentMessage',
      );
      const appendedIndex = appended.findIndex(
        (entry) => entry.args[1] === throughMessageId,
      );
      const from = appended.findIndex(
        (entry) => entry.args[1] === fromMessageId,
      );
      const end = appendedIndex === -1 ? appended.length : appendedIndex + 1;
      return end - Math.max(0, from);
    };
    const run: SidecarActivity = async (input) => {
      calls.push(input);
      const reply = await respond(input, calls.length - 1);
      return {
        ...(typeof reply === 'string' ? { text: reply } : reply),
        turns: turnsThrough(input.throughMessageId, input.scope?.first),
        model: 'bedrock:cheap',
        usage,
        ...(input.withMap && {
          map: {
            v: 1 as const,
            threadId: input.threadId,
            turns: [],
            turnsTotal: 2,
            phases: [],
            tools: [],
            errors: [],
            fingerprints: [],
            identifiers: [],
            stats: {
              chars: 0,
              truncated: false,
              identifiersTotal: 0,
              turnsKept: 0,
            },
          },
          counts: {
            turns: 2,
            messages: 5,
            toolCalls: 2,
            toolErrorHints: 0,
            toolCallsByTool: { Echo: 2 },
            toolErrorHintsByTool: {},
            repeatedCalls: [],
            unknownToolCalls: 0,
            assistantTurnsWithoutTools: 1,
          },
        }),
      };
    };
    return { run, calls, threadLog };
  }

  const twoToolTurns = (): TurnScript[] => [
    {
      message: 'first',
      toolCalls: [{ id: 'tc-1', name: 'Echo', args: { text: 'once' } }],
    },
    {
      message: 'second',
      toolCalls: [{ id: 'tc-2', name: 'Echo', args: { text: 'again' } }],
    },
    { message: 'done', toolCalls: [] },
  ];

  async function runWith(
    sidecar: SidecarConfig | undefined,
    options: {
      thread?: { mode: 'new' | 'continue' | 'fork'; threadId: string };
      echo?: ReturnType<typeof createEchoTool>;
      sidecarGuidance?: SidecarGuidance;
      stateStore?: Map<string, PersistedThreadState>;
      turns?: TurnScript[];
      /** The fake sidecar's view of the thread; filled from the mock's log. */
      threadLog?: { current: { op: string; args: unknown[] }[] };
      /** Entries a continued thread already holds, as its log would show them. */
      priorLog?: { op: string; args: unknown[] }[];
    } = {},
  ) {
    const mock = createMockThreadOps();
    if (options.threadLog) {
      // A continued thread's earlier messages come first, as in Redis.
      mock.log.push(...(options.priorLog ?? []));
      options.threadLog.current = mock.log;
    }
    if (options.stateStore) {
      for (const [key, value] of options.stateStore) {
        mock.stateStore.set(key, value);
      }
    }
    const exits: unknown[] = [];
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: options.thread ?? { mode: 'new', threadId: 't-sidecar' },
      runAgent: createScriptedRunAgent(options.turns ?? twoToolTurns()),
      threadOps: mock.ops,
      tools: { Echo: options.echo ?? createEchoTool() },
      buildContextMessage: () => 'go',
      ...(sidecar && { sidecar }),
      ...(options.sidecarGuidance && {
        sidecarGuidance: options.sidecarGuidance,
      }),
      onSessionExit: (exit) => void exits.push(exit),
    });
    const stateManager = createAgentStateManager({});
    const result = await session.runSession({ stateManager });
    return {
      result,
      saved: mock.stateStore,
      log: mock.log,
      exits,
      stateManager,
    };
  }

  const guidance: SidecarGuidance = {
    instructions: 'Hold every echo to the ask.',
    categories: [
      { id: 'off_script', definition: 'An echo says what it was not asked.' },
    ],
  };
  const echoWithCheck = () => ({
    ...createEchoTool(),
    sidecarContext: ({ args }: { args: { text: string } }) =>
      args.text === 'once' ? 'Was "once" what the user asked to echo?' : null,
  });

  it("sends a tool's check with its turn's note and the final call, and reads the agent's own categories", async () => {
    const { run, calls } = fakeSidecar((call) =>
      call.withMap
        ? {
            text: '',
            toolCall: {
              name: 'sidecar_submit_analysis',
              input: {
                ...JSON.parse(finalAnswer),
                findings: [
                  {
                    category: 'off_script',
                    severity: 'high',
                    summary: 'Echoed "once" unasked.',
                    evidence: [{ turn: 1 }],
                  },
                ],
              },
            },
          }
        : {
            text: '',
            toolCall: {
              name: 'sidecar_record_note',
              input: {
                text: 'Echoed.',
                kind: 'act',
                problems: [
                  {
                    category: 'off_script',
                    severity: 'high',
                    summary: 'Echoed "once" unasked.',
                  },
                ],
              },
            },
          },
    );
    const { saved, result } = await runWith(
      { run },
      { echo: echoWithCheck(), sidecarGuidance: guidance },
    );

    const check = '<check>\nWas "once" what the user asked to echo?\n</check>';
    expect(calls[0]?.instruction).toContain(check);
    expect(calls[0]?.instruction).toContain(
      'off_script (An echo says what it was not asked.)',
    );
    expect(calls[0]?.instruction).toContain('Hold every echo to the ask.');
    expect(calls[1]?.instruction).not.toContain('<check>');
    const final = calls.find((call) => call.withMap);
    expect(final?.instruction).toContain(check);
    expect(final?.instruction).toContain(
      '- off_script: An echo says what it was not asked.',
    );
    expect(calls.every((call) => call.categories?.includes('off_script'))).toBe(
      true,
    );

    const record = saved.get('t-sidecar')?.sidecar;
    expect(record?.entries[0]?.problems).toEqual([
      expect.objectContaining({ category: 'off_script' }),
    ]);
    expect(sidecarContextsFor(record)).toEqual([
      'Was "once" what the user asked to echo?',
    ]);
    expect(result.analysis?.findings).toEqual([
      expect.objectContaining({ category: 'off_script' }),
    ]);
  });

  it('keeps the checks and the guidance on the thread with no sidecar running, for an analysis after the run', async () => {
    const { saved } = await runWith(undefined, {
      echo: echoWithCheck(),
      sidecarGuidance: guidance,
    });
    const state = saved.get('t-sidecar');
    expect(sidecarContextsFor(state?.sidecar)).toEqual([
      'Was "once" what the user asked to echo?',
    ]);
    expect(state?.sidecar?.entries).toEqual([]);
    expect(
      Object.values(state?.requestPrefixes ?? {}).map(
        (prefix) => prefix.sidecar,
      ),
    ).toEqual([guidance]);
  });

  it('leaves the final call to the host with finalAfterRun', async () => {
    const { run, calls } = fakeSidecar(() => 'Noted.');
    const { result, exits, saved } = await runWith({
      run,
      finalAfterRun: true,
    });

    expect(calls.length).toBeGreaterThan(0);
    expect(calls.some((call) => call.withMap)).toBe(false);
    expect(result.analysis).toBeUndefined();
    expect(result.analysisDeferred).toBe(true);
    expect(exits).toEqual([
      expect.objectContaining({ analysisDeferred: true }),
    ]);
    expect(saved.get('t-sidecar')?.sidecar?.analysis).toBeUndefined();
  });

  it("keeps the run's whole thinking breakdown, across its sessions and past the notes the thread keeps, for the host's final call", async () => {
    const { run, calls, threadLog } = fakeSidecar(() => ({
      text: '',
      reasoningChars: 50,
      toolCall: {
        name: 'sidecar_record_note',
        input: { text: 'Echoed.', kind: 'act', thinking: 'computation 100' },
      },
    }));
    const sidecarGuidance: SidecarGuidance = {
      thinkingTopics: [
        { id: 'computation', definition: 'Working numbers out.' },
      ],
    };
    const sidecar = { run, finalAfterRun: true, maxEntries: 1 };
    const first = await runWith(sidecar, { sidecarGuidance, threadLog });
    const firstNotes = calls.length;
    // The same execution's next session on the thread.
    const second = await runWith(sidecar, {
      sidecarGuidance,
      thread: { mode: 'continue', threadId: 't-sidecar' },
      stateStore: first.saved,
      threadLog,
      priorLog: first.log,
    });

    const record = second.saved.get('t-sidecar')?.sidecar;
    expect(firstNotes).toBeGreaterThan(1);
    expect(calls.length).toBeGreaterThan(firstNotes);
    expect(record?.entries).toHaveLength(1);
    expect(record?.thinking).toEqual({
      runId: expect.any(String),
      breakdown: {
        topics: [{ topic: 'computation', chars: 50 * calls.length }],
        unlabelledChars: 0,
      },
    });
  });

  it('cancels a turn note still out rather than wait on it, with finalAfterRun', async () => {
    const { CancellationScope } = await import('@temporalio/workflow');
    const scope = CancellationScope as unknown as {
      current: { childRejects: Set<(error: unknown) => void> };
    };
    let cancelled = 0;
    const { run, calls } = fakeSidecar((_call, index) =>
      index === 0
        ? 'Noted.'
        : new Promise<string>((_resolve, reject) => {
            scope.current.childRejects.add((error) => {
              cancelled++;
              reject(error);
            });
          }),
    );
    const { result } = await runWith({ run, finalAfterRun: true });

    expect(cancelled).toBe(1);
    expect(calls).toHaveLength(2);
    expect(result.analysisDeferred).toBe(true);
  });

  it("asks for a turn's note as its call's sidecarTurn says, and the session's own for the next turn and the final call", async () => {
    const { run, calls } = fakeSidecar(() => 'Noted.');
    await runWith(
      { run, turnSettings: { effort: 'low' } },
      {
        echo: {
          ...createEchoTool(),
          sidecarTurn: ({
            args,
          }: {
            args: { text: string };
            result: unknown;
          }) =>
            args.text === 'once'
              ? { effort: 'high', maxTokens: 4_096 }
              : undefined,
        },
      },
    );

    expect(calls[0]).toMatchObject({ effort: 'high', maxTokens: 4_096 });
    expect(calls[1]?.effort).toBe('low');
    expect(calls[1]?.maxTokens).toBeUndefined();
    const final = calls.find((call) => call.withMap);
    expect(final?.effort).toBeUndefined();
  });

  it('records the structured note and analysis the sidecar submits through its tools', async () => {
    const { run } = fakeSidecar((call) =>
      call.withMap
        ? {
            text: '',
            toolCall: {
              name: 'sidecar_submit_analysis',
              input: JSON.parse(finalAnswer),
            },
          }
        : {
            text: 'Recording.',
            toolCall: {
              name: 'sidecar_record_note',
              input: {
                text: 'Echoed the text.',
                kind: 'act',
                tools: ['Echo'],
                refs: ['tc-1'],
                problems: [],
              },
            },
          },
    );
    const { result } = await runWith({ run });
    expect(result.analysis?.entries[0]).toMatchObject({
      text: 'Echoed the text.',
      kind: 'act',
      tools: ['Echo'],
      refs: ['tc-1'],
    });
    expect(result.analysis?.entries[0]).not.toHaveProperty('problems');
    expect(result.analysis).toMatchObject({
      analysisStatus: 'complete',
      summary: { abstract: 'Asked to echo; echoed.' },
    });
    expect(result.analysis).not.toHaveProperty('finalIssues');
  });

  it('keeps the submitted tool input as the final text when it still cannot be read', async () => {
    const rejected = {
      summary: { abstract: '', outcome: 'Done.', phases: [] },
    };
    const { run, calls } = fakeSidecar((call) =>
      call.withMap || call.instruction.includes('did not fit')
        ? {
            text: '',
            toolCall: { name: 'sidecar_submit_analysis', input: rejected },
          }
        : 'delta',
    );
    const { result } = await runWith({ run });
    expect(calls[calls.length - 1]?.instruction).toContain('did not fit');
    expect(result.analysis).toMatchObject({
      analysisStatus: 'no_final',
      finalText: JSON.stringify(rejected),
    });
    expect(result.analysis?.finalIssues).toContain('summary.abstract');
  });

  it('calls after each committed turn, then once more for the analysis, and records it everywhere', async () => {
    const entries: unknown[] = [];
    const { run, calls, threadLog } = fakeSidecar((call, index) =>
      call.withMap ? finalAnswer : `delta ${index + 1}`,
    );
    const { result, saved, exits, stateManager, log } = await runWith(
      { run, onEntry: (entry) => void entries.push(entry) },
      { threadLog },
    );

    expect(
      calls.map((call) => [call.instruction, call.withMap ?? false]),
    ).toEqual([
      [expect.stringContaining("the assistant's latest turn ("), false],
      [expect.stringContaining("the assistant's latest turn ("), false],
      [expect.stringContaining("the assistant's latest turn ("), false],
      [expect.stringContaining('has now finished'), true],
    ]);
    // Each call ends at the turn that scheduled it; the final one at the last.
    const appended = log
      .filter((entry) => entry.op === 'appendAgentMessage')
      .map((entry) => entry.args[1]);
    expect(calls.map((call) => call.throughMessageId)).toEqual([
      appended[0],
      appended[1],
      appended[2],
      appended[2],
    ]);
    expect(calls.map((call) => call.reasoningTurns)).toEqual([
      1,
      1,
      1,
      undefined,
    ]);
    expect(calls.map((call) => call.numberTurns)).toEqual([
      undefined,
      undefined,
      undefined,
      true,
    ]);
    expect(calls[3]?.instruction).toContain(
      '<notes>\nt1: delta 1\nt2: delta 2\nt3: delta 3\n</notes>',
    );
    expect(calls[3]).not.toHaveProperty('scope');
    expect(calls[0]).toMatchObject({
      threadId: 't-sidecar',
      agentName: 'TestAgent',
    });
    expect(calls[0]).not.toHaveProperty('state');
    const record = saved.get('t-sidecar')?.sidecar;
    expect(
      record?.entries.map((entry) => [
        entry.fromTurn,
        entry.toTurn,
        entry.text,
      ]),
    ).toEqual([
      [1, 1, 'delta 1'],
      [2, 2, 'delta 2'],
      [3, 3, 'delta 3'],
    ]);
    expect(entries).toHaveLength(3);
    const analysis = record?.analysis;
    expect(analysis).toMatchObject({
      v: 2,
      execution: { workflowId: 'wf-1', runId: 'wf-1-run' },
      thread: { threadKey: 'messages', threadId: 't-sidecar' },
      agentName: 'TestAgent',
      workflowType: 'TestWorkflow',
      threadMode: 'new',
      status: 'COMPLETED',
      exitReason: 'completed',
      turns: 3,
      summary: {
        abstract: 'Asked to echo; echoed.',
        model: 'bedrock:cheap',
        promptVersion: SIDECAR_PROMPT_VERSION,
      },
      findings: [
        {
          category: 'wasted_effort',
          evidence: [{ turn: 2, quote: 'Echo: again' }],
        },
      ],
      reviewNotes: [{ severity: 'medium', evidence: [{ turn: 1 }] }],
      entriesDropped: 0,
      counts: { turns: 2 },
      map: { turnsTotal: 2 },
      analysisStatus: 'complete',
      model: 'bedrock:cheap',
      usage: { inputTokens: 400, outputTokens: 20 },
    });
    expect(analysis?.entries).toHaveLength(3);
    expect(result.analysis).toEqual(analysis);
    expect(exits[0]).toMatchObject({ analysis });
    expect(stateManager.getTotalUsage().byModel['bedrock:cheap']).toMatchObject(
      {
        inputTokens: 400,
        outputTokens: 20,
      },
    );
    // The final call lands before the state is saved and the thread flushed.
    const saveIdx = log.findIndex(
      (l) =>
        l.op === 'saveThreadState' &&
        (l.args[1] as PersistedThreadState).sidecar?.analysis,
    );
    expect(saveIdx).toBeGreaterThan(-1);
  });

  it('keeps one call in flight and covers the turns that landed meanwhile with the next', async () => {
    let release: (() => void) | undefined;
    const { run, calls, threadLog } = fakeSidecar((call, index) => {
      if (call.withMap) return finalAnswer;
      if (index === 0) {
        return new Promise<string>((resolve) => {
          release = () => resolve('delta 1');
        });
      }
      return `delta ${index + 1}`;
    });
    const releasing: TurnScript[] = twoToolTurns();
    const runAgent = createScriptedRunAgent(releasing);
    const mock = createMockThreadOps();
    threadLog.current = mock.log;
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 't-coalesce' },
      runAgent: async (config) => {
        const response = await runAgent(config);
        // The first sidecar call is still running when turns 2 and 3 commit.
        if (calls.length === 1 && release && releasing.length === 0) release();
        return response;
      },
      threadOps: mock.ops,
      tools: { Echo: createEchoTool() },
      buildContextMessage: () => 'go',
      sidecar: { run },
    });
    const stateManager = createAgentStateManager({});
    const running = session.runSession({ stateManager });
    // Let the loop reach the end of its turns, then release the first call.
    await new Promise((resolve) => setTimeout(resolve, 0));
    release?.();
    const result = await running;
    expect(
      result.analysis?.entries.map((entry) => [entry.fromTurn, entry.toTurn]),
    ).toEqual([
      [1, 1],
      [2, 3],
    ]);
    expect(calls.filter((call) => !call.withMap)).toHaveLength(2);
    expect(calls[1]?.instruction).toContain("the assistant's latest 2 turns");
  });

  it("gives a note over queued turns the highest of each turn's settings, the session's where a turn asked none", async () => {
    let release: (() => void) | undefined;
    const { run, calls, threadLog } = fakeSidecar((call, index) => {
      if (call.withMap) return finalAnswer;
      if (index === 0) {
        return new Promise<string>((resolve) => {
          release = () => resolve('delta 1');
        });
      }
      return `delta ${index + 1}`;
    });
    const mock = createMockThreadOps();
    threadLog.current = mock.log;
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 't-coalesce-settings' },
      runAgent: createScriptedRunAgent(twoToolTurns()),
      threadOps: mock.ops,
      tools: {
        Echo: {
          ...createEchoTool(),
          sidecarTurn: ({
            args,
          }: {
            args: { text: string };
            result: unknown;
          }) =>
            args.text === 'again'
              ? { effort: 'low', maxTokens: 1_024 }
              : undefined,
        },
      },
      buildContextMessage: () => 'go',
      sidecar: { run, turnSettings: { effort: 'high', maxTokens: 8_192 } },
    });
    const stateManager = createAgentStateManager({});
    const running = session.runSession({ stateManager });
    // Turns 2 and 3 commit while the first call runs.
    await new Promise((resolve) => setTimeout(resolve, 0));
    release?.();
    await running;

    const notes = calls.filter((call) => !call.withMap);
    expect(notes).toHaveLength(2);
    expect(notes[1]).toMatchObject({ effort: 'high', maxTokens: 8_192 });
  });

  it('waits for a call queued behind the one in flight before the final call', async () => {
    const order: string[] = [];
    let release: (() => void) | undefined;
    const { run, calls, threadLog } = fakeSidecar((call, index) => {
      if (call.withMap) {
        order.push('final');
        return finalAnswer;
      }
      if (index === 0) {
        return new Promise<string>((resolve) => {
          release = () => resolve('delta 1');
        });
      }
      return new Promise<string>((resolve) =>
        setTimeout(() => {
          order.push(`delta ${index + 1}`);
          resolve(`delta ${index + 1}`);
        }, 5),
      );
    });
    const releasing: TurnScript[] = twoToolTurns();
    const runAgent = createScriptedRunAgent(releasing);
    const mock = createMockThreadOps();
    threadLog.current = mock.log;
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 't-drain' },
      runAgent: async (config) => {
        const response = await runAgent(config);
        if (calls.length === 1 && release && releasing.length === 0) release();
        return response;
      },
      threadOps: mock.ops,
      tools: { Echo: createEchoTool() },
      buildContextMessage: () => 'go',
      sidecar: { run },
    });
    const stateManager = createAgentStateManager({});
    const running = session.runSession({ stateManager });
    await new Promise((resolve) => setTimeout(resolve, 0));
    release?.();
    const result = await running;
    expect(order).toEqual(['delta 2', 'final']);
    expect(
      result.analysis?.entries.map((entry) => [entry.fromTurn, entry.toTurn]),
    ).toEqual([
      [1, 1],
      [2, 3],
    ]);
  });

  it('hands each turn call the note before it', async () => {
    const ranges: SidecarTurnRange[] = [];
    const { run } = fakeSidecar((call, index) =>
      call.withMap ? finalAnswer : `delta ${index + 1}`,
    );
    await runWith({
      run,
      turnInstruction: (range) => {
        ranges.push(range);
        return 'describe';
      },
    });
    expect(ranges.map((range) => range.previous)).toEqual([
      undefined,
      'delta 1',
      'delta 2',
    ]);
  });

  it('logs a turn instruction that throws like a failed call', async () => {
    LOG_WARN.mockClear();
    const { run } = fakeSidecar((call) =>
      call.withMap ? finalAnswer : 'delta',
    );
    const { result } = await runWith({
      run,
      turnInstruction: () => {
        throw new Error('no instruction');
      },
    });
    expect(result.exitReason).toBe('completed');
    expect(result.analysis?.entries).toEqual([]);
    expect(LOG_WARN).toHaveBeenCalledWith(
      'sidecar call failed',
      expect.objectContaining({ turns: 1 }),
    );
  });

  it('logs a failed call and keeps the run and the final analysis', async () => {
    LOG_WARN.mockClear();
    const { run, threadLog } = fakeSidecar((call, index) => {
      if (call.withMap) return finalAnswer;
      if (index === 1) throw new Error('sidecar down');
      return `delta ${index + 1}`;
    });
    const { result } = await runWith({ run }, { threadLog });
    expect(result.exitReason).toBe('completed');
    // The failed call's turn has no note; the next entry covers its own.
    expect(
      result.analysis?.entries.map((entry) => [entry.fromTurn, entry.toTurn]),
    ).toEqual([
      [1, 1],
      [3, 3],
    ]);
    expect(LOG_WARN).toHaveBeenCalledWith(
      'sidecar call failed',
      expect.objectContaining({ turns: 1 }),
    );
  });

  it('keeps a problem a turn note recorded that the final report does not carry', async () => {
    const problem = {
      category: 'insufficient_verification',
      subject: 'attribute C',
      severity: 'high',
      summary: 'Concluded without opening the sample.',
    };
    const { run, threadLog } = fakeSidecar((call, index) => {
      if (call.withMap) return finalAnswer;
      return {
        text: '',
        toolCall: {
          name: SIDECAR_NOTE_TOOL,
          input: {
            text: `delta ${index + 1}`,
            kind: 'act',
            problems: index === 2 ? [problem] : [],
          },
        },
      };
    });
    const { result } = await runWith({ run }, { threadLog });

    expect(result.analysis?.analysisStatus).toBe('complete');
    expect(result.analysis?.findings).toEqual([
      expect.objectContaining({ summary: 'Echoed the same text twice.' }),
      {
        ...problem,
        evidence: [{ turn: 3 }],
        standing: 'unknown',
        origin: 'turn_note',
      },
    ]);
    expect(result.analysis?.dismissed).toBeUndefined();
  });

  it('leaves out a turn note’s problem the final report dismissed, and keeps the dismissal', async () => {
    const dismissal = {
      turn: 3,
      category: 'insufficient_verification',
      reason: 'The sample was opened in turn 1.',
    };
    const { run, threadLog } = fakeSidecar((call, index) => {
      if (call.withMap) {
        return JSON.stringify({
          ...JSON.parse(finalAnswer),
          dismissed: [dismissal],
        });
      }
      return {
        text: '',
        toolCall: {
          name: SIDECAR_NOTE_TOOL,
          input: {
            text: `delta ${index + 1}`,
            kind: 'act',
            problems:
              index === 2
                ? [
                    {
                      category: 'insufficient_verification',
                      severity: 'high',
                      summary: 'Concluded without opening the sample.',
                    },
                  ]
                : [],
          },
        },
      };
    });
    const { result } = await runWith({ run }, { threadLog });

    expect(result.analysis?.findings.map((finding) => finding.summary)).toEqual(
      ['Echoed the same text twice.'],
    );
    expect(result.analysis?.dismissed).toEqual([dismissal]);
  });

  it('asks once more when the final answer does not parse, then keeps the text as no_final', async () => {
    const { run, calls } = fakeSidecar((call) =>
      call.withMap
        ? 'not json at all'
        : call.instruction.includes('could not be read')
          ? 'still not json'
          : 'delta',
    );
    const { result } = await runWith({ run });
    expect(calls[calls.length - 1]?.instruction).toContain(
      'could not be read as JSON',
    );
    expect(result.analysis).toMatchObject({
      analysisStatus: 'no_final',
      finalText: 'still not json',
      findings: [],
    });
    expect(result.analysis).not.toHaveProperty('summary');
  });

  it('gives the final call, its retry and the attempt that requires the tool their own output tokens, and turn notes none', async () => {
    const { run, calls } = fakeSidecar((call) =>
      call.withMap
        ? ''
        : call.instruction.includes('could not be read')
          ? ''
          : 'delta',
    );
    const { result } = await runWith({ run });
    const final = calls.filter(
      (call) => call.withMap || call.instruction.includes('could not be read'),
    );
    expect(final.map((call) => call.maxTokens)).toEqual([
      DEFAULT_SIDECAR_FINAL_MAX_TOKENS,
      DEFAULT_SIDECAR_FINAL_MAX_TOKENS,
      DEFAULT_SIDECAR_FINAL_MAX_TOKENS,
    ]);
    expect(final.map((call) => call.requireTool)).toEqual([
      undefined,
      undefined,
      SIDECAR_ANALYSIS_TOOL,
    ]);
    expect(
      calls
        .filter((call) => !final.includes(call))
        .map((call) => call.maxTokens),
    ).toEqual([undefined, undefined, undefined]);
    // An answer cut off before any text is kept as empty, not dropped.
    expect(result.analysis).toMatchObject({
      analysisStatus: 'no_final',
      finalText: '',
    });

    const custom = fakeSidecar((call) =>
      call.withMap ? finalAnswer : 'delta',
    );
    await runWith({ run: custom.run, finalMaxTokens: 2_000 });
    expect(custom.calls.find((call) => call.withMap)?.maxTokens).toBe(2_000);
  });

  it('skips the final call when the session parks for input, and keeps its turn notes', async () => {
    const { run, calls, threadLog } = fakeSidecar((call) =>
      call.withMap ? finalAnswer : 'delta',
    );
    const mock = createMockThreadOps();
    threadLog.current = mock.log;
    const stateManager = createAgentStateManager({});
    const ask = defineTool({
      name: 'Ask' as const,
      description: 'asks the user and waits for the answer',
      schema: z.object({}),
      handler: async (): Promise<ToolHandlerResponse<null>> => {
        stateManager.waitForInput();
        return { toolResponse: 'asked', data: null };
      },
    });
    const session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 't-sidecar-ask' },
      runAgent: createScriptedRunAgent([
        { message: '', toolCalls: [{ id: 'tc-ask', name: 'Ask', args: {} }] },
      ]),
      threadOps: mock.ops,
      tools: { Ask: ask },
      buildContextMessage: () => 'go',
      sidecar: { run },
    });

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('waiting_for_input');
    expect(calls.some((call) => call.withMap)).toBe(false);
    expect(result.analysis).toBeUndefined();
    expect(mock.stateStore.get('t-sidecar-ask')?.sidecar?.entries).toEqual([
      expect.objectContaining({ fromTurn: 1, toTurn: 1, text: 'delta' }),
    ]);
  });

  it('skips the final call when told to, and still records the entries', async () => {
    const { run, calls, threadLog } = fakeSidecar(() => 'delta');
    const { result } = await runWith(
      { run, finalInstruction: false },
      { threadLog },
    );
    expect(calls.every((call) => !call.withMap)).toBe(true);
    expect(result.analysis).toMatchObject({
      analysisStatus: 'no_final',
      entries: [{ fromTurn: 1 }, { fromTurn: 2 }, { fromTurn: 3 }],
    });
  });

  it('extends the record on continue, starts empty on fork, and bounds the entries', async () => {
    const { run, calls, threadLog } = fakeSidecar((call) =>
      call.withMap ? finalAnswer : 'delta',
    );
    const first = await runWith({ run, maxEntries: 4 }, { threadLog });
    const second = await runWith(
      { run, maxEntries: 4 },
      {
        thread: { mode: 'continue', threadId: 't-sidecar' },
        stateStore: first.saved,
        threadLog,
        priorLog: first.log,
      },
    );
    const continued = second.saved.get('t-sidecar')?.sidecar;
    expect(
      continued?.entries.map((entry) => [entry.fromTurn, entry.toTurn]),
    ).toEqual([
      [3, 3],
      [4, 4],
      [5, 5],
      [6, 6],
    ]);
    expect(continued?.dropped).toBe(2);
    expect(continued?.analysis?.turns).toBe(3);

    const forked = await runWith(
      { run },
      {
        thread: { mode: 'fork', threadId: 't-sidecar' },
        stateStore: second.saved,
        threadLog,
        priorLog: second.log,
      },
    );
    const forkRecord = forked.saved.get(forked.result.threadId)?.sidecar;
    // The fork's thread holds the source's six turns first, but its own are
    // numbered from one, as the inspection tools cut and number it.
    expect(
      forkRecord?.entries.map((entry) => [entry.fromTurn, entry.toTurn]),
    ).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
    ]);
    expect(forkRecord?.dropped).toBe(0);
    const forkCalls = calls.filter(
      (call) => call.threadId === forked.result.threadId,
    );
    const forkFirst = forked.log.filter(
      (entry) => entry.op === 'appendAgentMessage',
    )[6]?.args[1];
    expect(forkCalls.map((call) => call.scope?.first)).toEqual(
      Array.from({ length: 4 }, () => forkFirst),
    );
    expect(forkCalls[3]).toMatchObject({ withMap: true });
  });

  it("leaves an earlier session's notes on a continued thread out of the final call and the findings", async () => {
    const summary = 'Concluded without opening the sample.';
    const { run, calls, threadLog } = fakeSidecar((call, index) => {
      if (call.withMap) return finalAnswer;
      return {
        text: '',
        toolCall: {
          name: SIDECAR_NOTE_TOOL,
          input: {
            text: `delta ${index + 1}`,
            kind: 'act',
            problems:
              index === 2
                ? [
                    {
                      category: 'insufficient_verification',
                      severity: 'high',
                      summary,
                    },
                  ]
                : [],
          },
        },
      };
    });
    const first = await runWith({ run }, { threadLog });
    expect(first.result.analysis?.findings).toContainEqual(
      expect.objectContaining({ summary, origin: 'turn_note' }),
    );
    const second = await runWith(
      { run },
      {
        thread: { mode: 'continue', threadId: 't-sidecar' },
        stateStore: first.saved,
        threadLog,
        priorLog: first.log,
      },
    );

    expect(calls.at(-1)?.instruction).not.toContain(summary);
    expect(
      second.result.analysis?.findings.map((finding) => finding.summary),
    ).toEqual(['Echoed the same text twice.']);
  });

  it('numbers a continued thread from its stored turns, a lost note left as a gap', async () => {
    const { run, threadLog } = fakeSidecar((call, index) => {
      if (call.withMap) return finalAnswer;
      // The first session's last note fails.
      if (index === 2) throw new Error('sidecar down');
      return 'delta';
    });
    const first = await runWith({ run }, { threadLog });
    expect(first.result.analysis?.entries.map((e) => e.toTurn)).toEqual([1, 2]);
    const second = await runWith(
      { run },
      {
        thread: { mode: 'continue', threadId: 't-sidecar' },
        stateStore: first.saved,
        threadLog,
        priorLog: first.log,
      },
    );
    expect(
      second.result.analysis?.entries.map((entry) => [
        entry.fromTurn,
        entry.toTurn,
      ]),
    ).toEqual([
      [1, 1],
      [2, 2],
      [4, 4],
      [5, 5],
      [6, 6],
    ]);
  });
});

describe('createSession stop', () => {
  it.each([
    ['stays parked when a message wakes the session after a stop', 3, 2],
    [
      'stays parked when the waking message lands on its last allowed turn',
      1,
      1,
    ],
  ])('%s', async (_case, maxTurns, turns) => {
    const { ops } = createMockThreadOps();
    const stateManager = createAgentStateManager({});
    let session!: Awaited<ReturnType<typeof createSession<ToolMap>>>;
    const stopping = defineTool({
      name: 'Stop' as const,
      description: 'stops the session, then a message arrives',
      schema: z.object({}),
      handler: async (): Promise<ToolHandlerResponse<null>> => {
        session.stop();
        // What the workflow's message update does: append, then run.
        session.sendMessage('after stop');
        stateManager.run();
        return { toolResponse: 'stopped', data: null };
      },
    });
    session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-stop' },
      threadOps: ops,
      buildContextMessage: () => 'go',
      maxTurns,
      tools: { Stop: stopping },
      runAgent: createScriptedRunAgent([
        { message: '', toolCalls: [{ id: 'tc-stop', name: 'Stop', args: {} }] },
      ]),
    });

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('waiting_for_input');
    expect(stateManager.getTurns()).toBe(turns);
  });

  it('skips a call the stop finds not yet started', async () => {
    const { ops, log } = createMockThreadOps();
    let session!: Awaited<ReturnType<typeof createSession<ToolMap>>>;
    const ran: string[] = [];
    const tool = (name: string, stop: boolean) =>
      defineTool({
        name,
        description: name,
        schema: z.object({}),
        handler: async (): Promise<ToolHandlerResponse<null>> => {
          ran.push(name);
          if (stop) session.stop();
          return { toolResponse: 'done', data: null };
        },
      });
    session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-stop-pending' },
      threadOps: ops,
      buildContextMessage: () => 'go',
      processToolsInParallel: false,
      tools: { First: tool('First', true), Second: tool('Second', false) },
      runAgent: createScriptedRunAgent([
        {
          message: '',
          toolCalls: [
            { id: 'tc-first', name: 'First', args: {} },
            { id: 'tc-second', name: 'Second', args: {} },
          ],
        },
      ]),
    });

    const result = await session.runSession({
      stateManager: createAgentStateManager({}),
    });

    expect(ran).toEqual(['First']);
    expect(session.isStopped()).toBe(true);
    expect(result.exitReason).toBe('waiting_for_input');
    const second = log
      .filter((entry) => entry.op === 'appendToolResult')
      .map((entry) => entry.args[1] as ToolResultConfig)
      .find((config) => config.toolCallId === 'tc-second');
    expect(JSON.parse(String(second?.content))).toEqual({
      skipped: true,
      reason: STOPPED_CALL_REASON,
    });
  });

  it('completes an answer that arrived before the stop without asking onBeforeComplete', async () => {
    const { ops } = createMockThreadOps();
    let session!: Awaited<ReturnType<typeof createSession<ToolMap>>>;
    const onBeforeComplete = vi.fn(() => ({ continueWith: 'carry on' }));
    session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-stop-before-complete' },
      threadOps: ops,
      buildContextMessage: () => 'go',
      runAgent: createScriptedRunAgent([{ message: 'done', toolCalls: [] }]),
      hooks: {
        onTurnComplete: () => {
          session.stop();
        },
        onBeforeComplete,
      },
    });

    const result = await session.runSession({
      stateManager: createAgentStateManager({}),
    });

    expect(onBeforeComplete).not.toHaveBeenCalled();
    expect(result.exitReason).toBe('completed');
  });

  it('stops nothing while a queued message is handed over after an answer, and answers it', async () => {
    const { ops, log } = createMockThreadOps();
    let session!: Awaited<ReturnType<typeof createSession<ToolMap>>>;
    const stops: boolean[] = [];
    let call = 0;
    session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-stop-handover' },
      threadOps: ops,
      buildContextMessage: () => 'go',
      runAgent: async () => {
        call += 1;
        if (call === 1) session.sendMessage('and then?');
        return { message: `answer ${call}`, rawToolCalls: [] };
      },
      hooks: {
        onPreHumanMessageAppend: ({ message }) => {
          if (message === 'and then?') stops.push(session.stop());
        },
      },
    });

    const result = await session.runSession({
      stateManager: createAgentStateManager({}),
    });

    expect(stops).toEqual([false]);
    expect(result).toEqual(
      expect.objectContaining({
        exitReason: 'completed',
        finalMessage: 'answer 2',
        undeliveredMessages: [],
      }),
    );
    expect(
      log
        .filter((entry) => entry.op === 'appendHumanMessage')
        .map((entry) => entry.args[2]),
    ).toEqual(['go', 'and then?']);
  });

  it('leaves a message sent to interrupt a stopped session for whoever answers next', async () => {
    const { ops, log } = createMockThreadOps();
    const stateManager = createAgentStateManager({});
    let session!: Awaited<ReturnType<typeof createSession<ToolMap>>>;
    const stopping = defineTool({
      name: 'Stop' as const,
      description: 'stops the session, then a message wakes it',
      schema: z.object({}),
      handler: async (): Promise<ToolHandlerResponse<null>> => {
        expect(session.stop()).toBe(true);
        session.sendMessage('after stop', { delivery: 'interrupt' });
        stateManager.run();
        return { toolResponse: 'stopped', data: null };
      },
    });
    session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-stop-interrupt' },
      threadOps: ops,
      buildContextMessage: () => 'go',
      maxTurns: 3,
      tools: { Stop: stopping },
      runAgent: createScriptedRunAgent([
        { message: '', toolCalls: [{ id: 'tc-stop', name: 'Stop', args: {} }] },
      ]),
    });

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('waiting_for_input');
    expect(result.undeliveredMessages).toEqual([{ message: 'after stop' }]);
    expect(
      log
        .filter((entry) => entry.op === 'appendHumanMessage')
        .map((entry) => entry.args[2]),
    ).toEqual(['go']);
  });

  it('drops a rewound turn a stop lands in, so the parked thread holds no call without its result', async () => {
    const { ops, log, stateStore } = createMockThreadOps();
    const exit = vi.fn();
    const stateManager = createAgentStateManager({});
    let session!: Awaited<ReturnType<typeof createSession<ToolMap>>>;
    const rewinding = defineTool({
      name: 'Stop' as const,
      description: 'stops the session, then asks for a rewind',
      schema: z.object({}),
      handler: async (): Promise<ToolHandlerResponse<null>> => {
        session.stop();
        return { toolResponse: 'again', data: null, rewind: true };
      },
    });
    session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-stop-rewind' },
      threadOps: ops,
      buildContextMessage: () => 'go',
      maxTurns: 3,
      tools: { Stop: rewinding },
      runAgent: createScriptedRunAgent([
        { message: '', toolCalls: [{ id: 'tc-stop', name: 'Stop', args: {} }] },
      ]),
      onSessionExit: exit,
    });

    const result = await session.runSession({ stateManager });

    expect(result.exitReason).toBe('waiting_for_input');
    expect(log.filter((entry) => entry.op === 'discardMessage')).toHaveLength(
      1,
    );
    // The run kept no turn, so nothing bounds its range.
    expect(exit.mock.calls[0]?.[0]).not.toHaveProperty('assistantMessageIds');
    expect(
      stateStore.get('thread-stop-rewind')?.lineage?.writers[0],
    ).not.toHaveProperty('assistantMessageIds');
  });

  it('keeps the range of the turns before one a stop drops', async () => {
    const { ops, stateStore } = createMockThreadOps();
    const exit = vi.fn();
    const stateManager = createAgentStateManager({});
    let session!: Awaited<ReturnType<typeof createSession<ToolMap>>>;
    const rewinding = defineTool({
      name: 'Stop' as const,
      description: 'stops the session, then asks for a rewind',
      schema: z.object({}),
      handler: async (): Promise<ToolHandlerResponse<null>> => {
        session.stop();
        return { toolResponse: 'again', data: null, rewind: true };
      },
    });
    session = await createSession({
      systemPrompt: 'test',
      agentName: 'TestAgent',
      thread: { mode: 'new', threadId: 'thread-stop-rewind-range' },
      threadOps: ops,
      buildContextMessage: () => 'go',
      maxTurns: 3,
      tools: { Echo: createEchoTool(), Stop: rewinding },
      runAgent: createScriptedRunAgent([
        {
          message: 'call echo',
          toolCalls: [{ id: 'tc-1', name: 'Echo', args: { text: 'hi' } }],
        },
        { message: '', toolCalls: [{ id: 'tc-stop', name: 'Stop', args: {} }] },
      ]),
      onSessionExit: exit,
    });

    await session.runSession({ stateManager });

    const { assistantMessageIds } = exit.mock.calls[0]?.[0] ?? {};
    expect(assistantMessageIds).toEqual({
      first: expect.any(String),
      last: expect.any(String),
    });
    expect(assistantMessageIds.first).toBe(assistantMessageIds.last);
    expect(
      stateStore.get('thread-stop-rewind-range')?.lineage?.writers[0]
        ?.assistantMessageIds,
    ).toEqual(assistantMessageIds);
  });
});
