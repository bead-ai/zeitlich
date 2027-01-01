import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from 'vitest';
import { z } from 'zod';

const last = <T>(arr: readonly T[]): T | undefined => arr[arr.length - 1];

/** Each child stays unresolved until a test settles it. */
const backgroundChildren = new Map<
  string,
  {
    resolve: (value: unknown) => void;
    reject: (err: unknown) => void;
    promise: Promise<unknown>;
  }
>();

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

async function settleBackgroundChild(
  taskId: string,
  value: unknown,
): Promise<void> {
  const child = backgroundChildren.get(taskId);
  if (!child) throw new Error(`no background child started for ${taskId}`);
  child.resolve(value);
  await flushMicrotasks();
}

async function failBackgroundChild(
  taskId: string,
  err: unknown,
): Promise<void> {
  const child = backgroundChildren.get(taskId);
  if (!child) throw new Error(`no background child started for ${taskId}`);
  child.reject(err);
  await flushMicrotasks();
}

let nextStartChildResult: ((prompt: string | undefined) => unknown) | null =
  null;

vi.mock('@temporalio/workflow', () => {
  let counter = 0;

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

  class MockCancelledFailure extends Error {}

  return {
    upsertSearchAttributes: vi.fn(),
    CancelledFailure: MockCancelledFailure,
    // Mirrors the real helper: cancellation is often wrapped by the time it
    // reaches a caller, so the whole cause chain is inspected.
    isCancellation: (error: unknown): boolean => {
      let cursor: unknown = error;
      while (cursor instanceof Error) {
        if (cursor instanceof MockCancelledFailure) return true;
        cursor = (cursor as { cause?: unknown }).cause;
      }
      return false;
    },
    workflowInfo: () => ({
      taskQueue: 'default-queue',
      workflowId: 'child-wf-1',
      parent: { workflowId: 'parent-wf-1' },
      searchAttributes: { Team: ['parent-team'], Env: ['prod'] },
    }),
    defineSignal: vi.fn((name: string) => ({ __signal: true, name })),
    setHandler: vi.fn(),
    condition: vi.fn(async (fn: () => boolean) => {
      if (fn()) return;
      // The state this waits on is set by promise continuations (a child
      // settling), so drain the microtask queue before giving up.
      for (let i = 0; i < 200; i++) {
        await Promise.resolve();
        if (fn()) return;
      }
      throw new Error('condition predicate was not satisfied');
    }),
    startChild: vi.fn(
      async (_workflow: unknown, opts: { workflowId: string }) => {
        let resolve!: (value: unknown) => void;
        let reject!: (err: unknown) => void;
        const promise = new Promise<unknown>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        backgroundChildren.set(opts.workflowId, { resolve, reject, promise });
        return {
          workflowId: opts.workflowId,
          firstExecutionRunId: `${opts.workflowId}-run`,
          result: () => promise,
        };
      },
    ),
    CancellationScope: class MockCancellationScope {
      cancelled = false;
      static lastInstance: MockCancellationScope | undefined;
      constructor(_opts?: { cancellable?: boolean }) {
        MockCancellationScope.lastInstance = this;
      }
      async run<T>(fn: () => Promise<T>): Promise<T> {
        return fn();
      }
      cancel(): void {
        this.cancelled = true;
      }
      static nonCancellable<T>(fn: () => Promise<T>): Promise<T> {
        return fn();
      }
    },
    executeChild: vi.fn(
      async (
        _workflow: unknown,
        opts: { workflowId: string; args: unknown[] },
      ) => {
        const prompt = (opts.args as [string | undefined])[0];
        const result = nextStartChildResult
          ? nextStartChildResult(prompt)
          : {
              toolResponse: `Response to: ${prompt}`,
              data: { result: 'child-data' },
              threadId: 'child-thread-1',
              usage: { inputTokens: 100, outputTokens: 50 },
            };

        return result;
      },
    ),
    getExternalWorkflowHandle: vi.fn((_id: string) => ({
      signal: vi.fn(),
    })),
    ApplicationFailure: MockApplicationFailure,
    uuid4: () => {
      counter++;
      const bytes = Array.from({ length: 16 }, (_, i) =>
        ((counter * 31 + i * 7) & 0xff).toString(16).padStart(2, '0'),
      ).join('');
      return `${bytes.slice(0, 8)}-${bytes.slice(8, 12)}-${bytes.slice(12, 16)}-${bytes.slice(16, 20)}-${bytes.slice(20, 32)}`;
    },
    log: {
      trace: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  };
});

import type {
  ActionLogDescribeContext,
  ActionLogDraft,
  ActionLogEntry,
} from '../action-log/types.ts';
import type { AgentRunFacts } from '../agent-run.ts';
import { createToolRouter } from '../tool-router/router.ts';
import type { AppendToolResultFn } from '../tool-router/types.ts';
import { defineSubagent } from './define.ts';
import { createSubagentHandler } from './handler.ts';
import { buildSubagentRegistration } from './register.ts';
import { createSubagentAgentTool, type SubagentArgs } from './tool.ts';
import type {
  SubagentArgsFor,
  SubagentConfig,
  SubagentSessionInput,
  SubagentWorkflow,
  SubagentWorkflowInput,
} from './types.ts';
import { createSubagentWaitHandler } from './wait-tool.ts';
import { defineSubagentWorkflow } from './workflow.ts';

afterEach(() => {
  nextStartChildResult = null;
  backgroundChildren.clear();
});

function mockWorkflow(name?: string): SubagentWorkflow {
  const fn = async () => ({
    toolResponse: 'ok',
    data: null,
    threadId: 't-1',
  });
  if (name) Object.defineProperty(fn, 'name', { value: name });
  return fn;
}

function makeMockSandboxOps() {
  return {
    createSandbox: vi.fn(),
    destroySandbox: vi.fn(),
    pauseSandbox: vi.fn(),
    resumeSandbox: vi.fn(),
    snapshotSandbox: vi.fn(),
    restoreSandbox: vi.fn(),
    deleteSandboxSnapshot: vi.fn(),
    forkSandbox: vi.fn(),
  };
}

/**
 * Default no-op sandbox proxy factory — satisfies the runtime check that
 * every sandbox-using subagent must declare `sandbox.proxy`. Tests that
 * need to assert on destroy/cleanup create their own mock ops and wire
 * them through `sandbox: { ..., proxy: () => opsMock }`.
 */
const noopSandboxProxy = () => makeMockSandboxOps();

const EXECUTION = {
  execution: { workflowId: 'child-wf-1', runId: 'child-run-1' },
  workflowType: 'ChildWorkflow',
  agentName: 'child-agent',
};

// ---------------------------------------------------------------------------
// createSubagentAgentTool
// ---------------------------------------------------------------------------

describe('createSubagentAgentTool', () => {
  it('names the tool after the agent and uses a top-level object schema', () => {
    const tool = createSubagentAgentTool({
      agentName: 'ImageAnalystAgent',
      description: 'Reads details from images',
      workflow: mockWorkflow(),
    });

    expect(tool.name).toBe('ImageAnalystAgent');
    expect(tool.description).toContain('Reads details from images');

    const jsonSchema = z.toJSONSchema(tool.schema) as {
      type?: string;
      required?: string[];
      properties?: Record<string, unknown>;
    };
    expect(jsonSchema.type).toBe('object');
    expect(jsonSchema.required).toContain('description');
    expect(jsonSchema.required).toContain('prompt');
    expect(jsonSchema.properties).not.toHaveProperty('subagent');
  });

  it('keeps paramsSchema requiredness as declared', () => {
    const tool = createSubagentAgentTool({
      agentName: 'sheets',
      description: 'Reads spreadsheets',
      workflow: mockWorkflow(),
      paramsSchema: z.object({
        filePaths: z.array(z.string()).min(1),
      }),
    });

    expect(
      tool.schema.safeParse({ description: 'd', prompt: 'p' }).success,
    ).toBe(false);
    expect(
      tool.schema.safeParse({
        description: 'd',
        prompt: 'p',
        filePaths: ['/a.xlsx'],
      }).success,
    ).toBe(true);

    const jsonSchema = z.toJSONSchema(tool.schema) as {
      type?: string;
      required?: string[];
    };
    expect(jsonSchema.type).toBe('object');
    expect(jsonSchema.required).toContain('filePaths');
  });

  it('includes threadId only when continuation is enabled', () => {
    const plain = createSubagentAgentTool({
      agentName: 'plain',
      description: 'No continuation',
      workflow: mockWorkflow(),
    });
    const forked = createSubagentAgentTool({
      agentName: 'forked',
      description: 'Forks threads',
      workflow: mockWorkflow(),
      thread: 'fork',
    });

    const plainParsed = plain.schema.safeParse({
      description: 'd',
      prompt: 'p',
      threadId: 'should-strip',
    });
    expect(plainParsed.success).toBe(true);
    if (plainParsed.success) {
      expect(plainParsed.data).not.toHaveProperty('threadId');
    }

    expect(
      forked.schema.safeParse({
        description: 'd',
        prompt: 'p',
        threadId: 't-1',
      }).success,
    ).toBe(true);
    expect(
      forked.schema.safeParse({ description: 'd', prompt: 'p', threadId: null })
        .success,
    ).toBe(true);
    expect(
      forked.schema.safeParse({ description: 'd', prompt: 'p' }).success,
    ).toBe(true);
    expect(forked.description).toContain('thread continuation');
  });

  it('leaves prompt out of the schema when requirePrompt is false', () => {
    const tool = createSubagentAgentTool({
      agentName: 'param-only',
      description: 'Runs from params',
      workflow: mockWorkflow(),
      requirePrompt: false,
    });

    const omitted = tool.schema.safeParse({ description: 'd' });
    expect(omitted.success).toBe(true);
    if (omitted.success) {
      expect((omitted.data as { prompt?: string }).prompt).toBeUndefined();
    }

    const jsonSchema = z.toJSONSchema(tool.schema) as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(jsonSchema.properties).not.toHaveProperty('prompt');
    expect(jsonSchema.required).not.toContain('prompt');
  });

  it('requires prompt when requirePrompt is unset', () => {
    const tool = createSubagentAgentTool({
      agentName: 'researcher',
      description: 'Researches',
      workflow: mockWorkflow(),
    });

    expect(tool.schema.safeParse({ description: 'd' }).success).toBe(false);
    expect(
      tool.schema.safeParse({ description: 'd', prompt: 'p' }).success,
    ).toBe(true);
  });

  it('allows two agents to share a params key', () => {
    const schema = z.object({ path: z.string() });
    expect(() =>
      createSubagentAgentTool({
        agentName: 'a',
        description: 'A',
        workflow: mockWorkflow(),
        paramsSchema: schema,
      }),
    ).not.toThrow();
    expect(() =>
      createSubagentAgentTool({
        agentName: 'b',
        description: 'B',
        workflow: mockWorkflow(),
        paramsSchema: schema,
      }),
    ).not.toThrow();
  });

  it('throws when paramsSchema uses a reserved field', () => {
    expect(() =>
      createSubagentAgentTool({
        agentName: 'sheets',
        description: 'sheets',
        workflow: mockWorkflow(),
        paramsSchema: z.object({ prompt: z.string() }),
      }),
    ).toThrow('collides with a reserved Subagent tool field');
  });
});

// ---------------------------------------------------------------------------
// createSubagentHandler
// ---------------------------------------------------------------------------

describe('createSubagentHandler', () => {
  const basicSubagent: SubagentConfig = {
    agentName: 'researcher',
    description: 'Researches topics',
    workflow: mockWorkflow('researcherWorkflow'),
  };

  it('executes child workflow and returns response', async () => {
    const { handler } = createSubagentHandler([basicSubagent]);

    const result = await handler(
      { subagent: 'researcher', description: 'test', prompt: 'Find info' },
      { threadId: 'parent-thread', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    expect(result.toolResponse).toContain('Response to: Find info');
    expect(result.data).toEqual({ result: 'child-data' });
  });

  it('includes available subagent names in error message', async () => {
    const { handler } = createSubagentHandler([
      basicSubagent,
      {
        agentName: 'writer',
        description: 'Writes',
        workflow: mockWorkflow('writerWorkflow'),
      },
    ]);

    await expect(
      handler(
        { subagent: 'bad', description: 'test', prompt: 'test' },
        { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
      ),
    ).rejects.toThrow(/Unknown subagent: bad.*researcher.*writer/);
  });

  it('validates result against resultSchema', async () => {
    nextStartChildResult = () => ({
      toolResponse: 'result',
      data: { invalid: 'data' },
      threadId: 'child-t',
    });

    const validatedSubagent: SubagentConfig = {
      agentName: 'validated',
      description: 'Has validation',
      workflow: mockWorkflow(),
      resultSchema: z.object({ expected: z.string() }),
    };

    const { handler } = createSubagentHandler([validatedSubagent]);

    const result = await handler(
      { subagent: 'validated', description: 'test', prompt: 'test' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    expect(result.toolResponse).toContain('invalid data');
    expect(result.data).toBeNull();
  });

  it('appends thread ID when thread is fork', async () => {
    nextStartChildResult = () => ({
      toolResponse: 'Some response',
      data: null,
      threadId: 'child-thread-99',
    });

    const contSubagent: SubagentConfig = {
      agentName: 'cont',
      description: 'Continues threads',
      workflow: mockWorkflow(),
      thread: 'fork',
    };

    const { handler } = createSubagentHandler([contSubagent]);

    const result = await handler(
      { subagent: 'cont', description: 'test', prompt: 'test' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    expect(result.toolResponse).toContain('Thread ID: child-thread-99');
  });

  it('returns fallback when child workflow returns no toolResponse', async () => {
    nextStartChildResult = () => ({
      toolResponse: null,
      data: null,
      threadId: 'child-t',
    });

    const { handler } = createSubagentHandler([basicSubagent]);

    const result = await handler(
      { subagent: 'researcher', description: 'test', prompt: 'test' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    expect(result.toolResponse).toContain('no response');
    expect(result.data).toBeNull();
  });

  it('passes sandbox inherit to child when sandbox is inherit', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const inheritSubagent: SubagentConfig = {
      agentName: 'inherit-agent',
      description: 'Inherits sandbox',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'inherit',
        continuation: 'continue',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([inheritSubagent]);

    await handler(
      { subagent: 'inherit-agent', description: 'test', prompt: 'test' },
      {
        threadId: 't',
        toolCallId: 'tc',
        toolName: 'named-tool',
        sandboxId: 'parent-sb',
      },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.sandbox).toEqual({
      mode: 'inherit',
      sandboxId: 'parent-sb',
    });
  });

  it('forwards validated params to the child as workflowInput.params', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const paramsSubagent: SubagentConfig = {
      agentName: 'sheets',
      description: 'Reads spreadsheets',
      workflow: mockWorkflow(),
      paramsSchema: z.object({ filePaths: z.array(z.string()).min(1) }),
    };

    const { handler } = createSubagentHandler([paramsSubagent]);

    await handler(
      {
        subagent: 'sheets',
        description: 'test',
        prompt: 'test',
        filePaths: ['/a.xlsx', '/b.csv'],
      },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.params).toEqual({
      filePaths: ['/a.xlsx', '/b.csv'],
    });
  });

  it('forwards undefined prompt when the tool call omits prompt', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const optionalPromptSubagent: SubagentConfig = {
      agentName: 'param-only',
      description: 'Runs from params alone',
      workflow: mockWorkflow(),
      requirePrompt: false,
    };

    const { handler } = createSubagentHandler([optionalPromptSubagent]);

    await handler(
      { subagent: 'param-only', description: 'test' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    expect(lastCall[1].args[0]).toBeUndefined();
  });

  it('omits params from workflowInput when the agent declares none', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const { handler } = createSubagentHandler([basicSubagent]);

    await handler(
      { subagent: 'researcher', description: 'test', prompt: 'test' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.params).toBeUndefined();
  });

  it('throws when sandbox is inherit but parent has no sandbox', async () => {
    const inheritSubagent: SubagentConfig = {
      agentName: 'inherit-agent',
      description: 'Inherits sandbox',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'inherit',
        continuation: 'continue',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([inheritSubagent]);

    await expect(
      handler(
        { subagent: 'inherit-agent', description: 'test', prompt: 'test' },
        { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
      ),
    ).rejects.toThrow('sandbox: "inherit" but the parent has no sandbox');
  });

  it('does not pass sandboxId to child when sandbox is own (first call)', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const ownSubagent: SubagentConfig = {
      agentName: 'own-agent',
      description: 'Own sandbox',
      workflow: mockWorkflow(),
      sandbox: { source: 'own', continuation: 'fork', proxy: noopSandboxProxy },
    };

    const { handler } = createSubagentHandler([ownSubagent]);

    await handler(
      { subagent: 'own-agent', description: 'test', prompt: 'test' },
      {
        threadId: 't',
        toolCallId: 'tc',
        toolName: 'named-tool',
        sandboxId: 'parent-sb',
      },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.sandbox).toBeUndefined();
  });

  it('resolves context function at invocation time', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    let counter = 0;
    const dynamicSubagent: SubagentConfig = {
      agentName: 'dynamic-ctx',
      description: 'Dynamic context',
      workflow: mockWorkflow(),
      context: () => {
        counter++;
        return { invocation: counter };
      },
    };

    const { handler } = createSubagentHandler([dynamicSubagent]);

    await handler(
      { subagent: 'dynamic-ctx', description: 'test', prompt: 'test' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const context = lastCall[1].args[2] as Record<string, unknown>;
    expect(context).toEqual({ invocation: 1 });
  });

  it('passes static context unchanged', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const staticSubagent: SubagentConfig = {
      agentName: 'static-ctx',
      description: 'Static context',
      workflow: mockWorkflow(),
      context: { key: 'value' },
    };

    const { handler } = createSubagentHandler([staticSubagent]);

    await handler(
      { subagent: 'static-ctx', description: 'test', prompt: 'test' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const context = lastCall[1].args[2] as Record<string, unknown>;
    expect(context).toEqual({ key: 'value' });
  });

  // --- Thread mode ---

  it('passes thread fork when thread is fork and threadId provided', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const contSubagent: SubagentConfig = {
      agentName: 'cont',
      description: 'Continues',
      workflow: mockWorkflow(),
      thread: 'fork',
    };

    const { handler } = createSubagentHandler([contSubagent]);

    await handler(
      {
        subagent: 'cont',
        description: 'test',
        prompt: 'test',
        threadId: 'prev-thread-42',
      },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.thread).toEqual({
      mode: 'fork',
      threadId: 'prev-thread-42',
    });
  });

  it('passes thread continue when thread is continue', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const contSubagent: SubagentConfig = {
      agentName: 'cont-mode',
      description: 'Continue mode',
      workflow: mockWorkflow(),
      thread: 'continue',
    };

    const { handler } = createSubagentHandler([contSubagent]);

    await handler(
      {
        subagent: 'cont-mode',
        description: 'test',
        prompt: 'test',
        threadId: 'prev-thread-99',
      },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.thread).toEqual({
      mode: 'continue',
      threadId: 'prev-thread-99',
    });
  });

  it('does not pass thread when thread is new', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const noContSubagent: SubagentConfig = {
      agentName: 'no-cont',
      description: 'No continuation',
      workflow: mockWorkflow(),
    };

    const { handler } = createSubagentHandler([noContSubagent]);

    await handler(
      {
        subagent: 'no-cont',
        description: 'test',
        prompt: 'test',
        threadId: 'prev-thread',
      },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.thread).toBeUndefined();
  });

  // --- newThreadSource: "from-parent" ---

  it("uses the parent's threadId when fork + newThreadSource 'from-parent' and args.threadId is absent", async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const subagent: SubagentConfig = {
      agentName: 'parent-fork',
      description: 'Forks parent thread by default',
      workflow: mockWorkflow(),
      thread: 'fork',
      newThreadSource: 'from-parent',
    };

    const { handler } = createSubagentHandler([subagent]);

    await handler(
      { subagent: 'parent-fork', description: 'test', prompt: 'test' },
      {
        threadId: 'parent-t',
        toolCallId: 'tc',
        toolName: 'named-tool',
        assistantMessageId: 'parent-asst-msg-1',
      },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.thread).toEqual({
      mode: 'fork',
      threadId: 'parent-t',
      truncateAfterFork: { fromMessageId: 'parent-asst-msg-1' },
    });
  });

  it('omits truncateAfterFork on parent-fallback fork when assistantMessageId is absent from context', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const subagent: SubagentConfig = {
      agentName: 'parent-fork-no-asst',
      description: 'Forks parent thread by default',
      workflow: mockWorkflow(),
      thread: 'fork',
      newThreadSource: 'from-parent',
    };

    const { handler } = createSubagentHandler([subagent]);

    await handler(
      { subagent: 'parent-fork-no-asst', description: 'test', prompt: 'test' },
      { threadId: 'parent-t', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.thread).toEqual({
      mode: 'fork',
      threadId: 'parent-t',
    });
  });

  it("uses the parent's threadId when continue + newThreadSource 'from-parent' and args.threadId is absent", async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const subagent: SubagentConfig = {
      agentName: 'parent-continue',
      description: 'Continues parent thread by default',
      workflow: mockWorkflow(),
      thread: 'continue',
      newThreadSource: 'from-parent',
    };

    const { handler } = createSubagentHandler([subagent]);

    await handler(
      { subagent: 'parent-continue', description: 'test', prompt: 'test' },
      { threadId: 'parent-t', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.thread).toEqual({
      mode: 'continue',
      threadId: 'parent-t',
    });
  });

  it('prefers args.threadId over the parent source when both are available and skips truncateAfterFork', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const subagent: SubagentConfig = {
      agentName: 'parent-fork-explicit',
      description: 'Forks parent thread by default',
      workflow: mockWorkflow(),
      thread: 'fork',
      newThreadSource: 'from-parent',
    };

    const { handler } = createSubagentHandler([subagent]);

    await handler(
      {
        subagent: 'parent-fork-explicit',
        description: 'test',
        prompt: 'test',
        threadId: 'explicit-prev',
      },
      {
        threadId: 'parent-t',
        toolCallId: 'tc',
        toolName: 'named-tool',
        assistantMessageId: 'parent-asst-msg-1',
      },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.thread).toEqual({
      mode: 'fork',
      threadId: 'explicit-prev',
    });
  });

  it("ignores newThreadSource 'from-parent' when thread is new", async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const subagent: SubagentConfig = {
      agentName: 'new-with-source',
      description: 'Should still start fresh',
      workflow: mockWorkflow(),
      newThreadSource: 'from-parent',
    };

    const { handler } = createSubagentHandler([subagent]);

    await handler(
      { subagent: 'new-with-source', description: 'test', prompt: 'test' },
      { threadId: 'parent-t', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.thread).toBeUndefined();
  });

  it('preserves prior behavior when fork is set with default newThreadSource and args.threadId is absent', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const subagent: SubagentConfig = {
      agentName: 'fork-default-source',
      description: 'Fork with default new-thread source',
      workflow: mockWorkflow(),
      thread: 'fork',
    };

    const { handler } = createSubagentHandler([subagent]);

    await handler(
      { subagent: 'fork-default-source', description: 'test', prompt: 'test' },
      { threadId: 'parent-t', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.thread).toBeUndefined();
  });

  // --- persistThreadState: parent slice flush before child loads ---

  it("calls persistThreadState before executeChild when forking parent's thread", async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;
    const persistThreadState = vi.fn(async () => undefined);

    const subagent: SubagentConfig = {
      agentName: 'parent-fork-persist',
      description: 'Forks parent thread',
      workflow: mockWorkflow(),
      thread: 'fork',
      newThreadSource: 'from-parent',
    };

    const { handler } = createSubagentHandler([subagent]);

    await handler(
      {
        subagent: 'parent-fork-persist',
        description: 'test',
        prompt: 'test',
      },
      {
        threadId: 'parent-t',
        toolCallId: 'tc',
        toolName: 'named-tool',
        persistThreadState,
      },
    );

    expect(persistThreadState).toHaveBeenCalledTimes(1);
    const lastExecOrder =
      execMock.mock.invocationCallOrder[
        execMock.mock.invocationCallOrder.length - 1
      ] ?? Number.POSITIVE_INFINITY;
    expect(persistThreadState.mock.invocationCallOrder[0]).toBeLessThan(
      lastExecOrder,
    );
  });

  it("calls persistThreadState before executeChild when continuing parent's thread", async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;
    const persistThreadState = vi.fn(async () => undefined);

    const subagent: SubagentConfig = {
      agentName: 'parent-continue-persist',
      description: 'Continues parent thread',
      workflow: mockWorkflow(),
      thread: 'continue',
      newThreadSource: 'from-parent',
    };

    const { handler } = createSubagentHandler([subagent]);

    await handler(
      {
        subagent: 'parent-continue-persist',
        description: 'test',
        prompt: 'test',
      },
      {
        threadId: 'parent-t',
        toolCallId: 'tc',
        toolName: 'named-tool',
        persistThreadState,
      },
    );

    expect(persistThreadState).toHaveBeenCalledTimes(1);
    const lastExecOrder =
      execMock.mock.invocationCallOrder[
        execMock.mock.invocationCallOrder.length - 1
      ] ?? Number.POSITIVE_INFINITY;
    expect(persistThreadState.mock.invocationCallOrder[0]).toBeLessThan(
      lastExecOrder,
    );
  });

  it("calls persistThreadState when args.threadId points at the parent's thread", async () => {
    const persistThreadState = vi.fn(async () => undefined);

    const subagent: SubagentConfig = {
      agentName: 'explicit-parent',
      description: 'Explicit parent threadId',
      workflow: mockWorkflow(),
      thread: 'continue',
    };

    const { handler } = createSubagentHandler([subagent]);

    await handler(
      {
        subagent: 'explicit-parent',
        description: 'test',
        prompt: 'test',
        threadId: 'parent-t',
      },
      {
        threadId: 'parent-t',
        toolCallId: 'tc',
        toolName: 'named-tool',
        persistThreadState,
      },
    );

    expect(persistThreadState).toHaveBeenCalledTimes(1);
  });

  it('does not call persistThreadState when child thread is independent of the parent', async () => {
    const persistThreadState = vi.fn(async () => undefined);

    const subagent: SubagentConfig = {
      agentName: 'independent-thread',
      description: 'Continues a sibling thread',
      workflow: mockWorkflow(),
      thread: 'continue',
    };

    const { handler } = createSubagentHandler([subagent]);

    await handler(
      {
        subagent: 'independent-thread',
        description: 'test',
        prompt: 'test',
        threadId: 'sibling-thread',
      },
      {
        threadId: 'parent-t',
        toolCallId: 'tc',
        toolName: 'named-tool',
        persistThreadState,
      },
    );

    expect(persistThreadState).not.toHaveBeenCalled();
  });

  it('does not call persistThreadState when the child starts a fresh thread', async () => {
    const persistThreadState = vi.fn(async () => undefined);

    const subagent: SubagentConfig = {
      agentName: 'fresh-thread',
      description: 'Always starts fresh',
      workflow: mockWorkflow(),
    };

    const { handler } = createSubagentHandler([subagent]);

    await handler(
      { subagent: 'fresh-thread', description: 'test', prompt: 'test' },
      {
        threadId: 'parent-t',
        toolCallId: 'tc',
        toolName: 'named-tool',
        persistThreadState,
      },
    );

    expect(persistThreadState).not.toHaveBeenCalled();
  });

  it('still spawns the child when persistThreadState throws', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;
    const persistThreadState = vi.fn(async () => {
      throw new Error('redis down');
    });
    const callsBefore = execMock.mock.calls.length;

    const subagent: SubagentConfig = {
      agentName: 'persist-fails',
      description: 'Persist failure should not block child',
      workflow: mockWorkflow(),
      thread: 'fork',
      newThreadSource: 'from-parent',
    };

    const { handler } = createSubagentHandler([subagent]);

    await expect(
      handler(
        { subagent: 'persist-fails', description: 'test', prompt: 'test' },
        {
          threadId: 'parent-t',
          toolCallId: 'tc',
          toolName: 'named-tool',
          persistThreadState,
        },
      ),
    ).resolves.toBeDefined();

    expect(persistThreadState).toHaveBeenCalledTimes(1);
    expect(execMock.mock.calls.length).toBe(callsBefore + 1);
  });

  // --- Sandbox continuation ---

  it('does not pass sandbox when thread is fork (own sandbox)', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const contSandboxSubagent: SubagentConfig = {
      agentName: 'sb-cont',
      description: 'Sandbox continuation',
      workflow: mockWorkflow(),
      thread: 'fork',
    };

    const { handler } = createSubagentHandler([contSandboxSubagent]);

    await handler(
      { subagent: 'sb-cont', description: 'test', prompt: 'first run' },
      {
        threadId: 't',
        toolCallId: 'tc',
        toolName: 'named-tool',
        sandboxId: 'parent-sb',
      },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.sandbox).toBeUndefined();
  });

  it('tracks sandbox ID and passes sandbox fork on continuation', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    nextStartChildResult = () => ({
      toolResponse: 'first run done',
      data: null,
      threadId: 'child-thread-A',
      sandboxId: 'child-sb-1',
    });

    const contSandboxSubagent: SubagentConfig = {
      agentName: 'sb-cont',
      description: 'Sandbox continuation',
      workflow: mockWorkflow(),
      thread: 'fork',
      sandbox: { source: 'own', continuation: 'fork', proxy: noopSandboxProxy },
    };

    const { handler } = createSubagentHandler([contSandboxSubagent]);

    await handler(
      { subagent: 'sb-cont', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    nextStartChildResult = () => ({
      toolResponse: 'second run done',
      data: null,
      threadId: 'child-thread-B',
      sandboxId: 'child-sb-2',
    });

    await handler(
      {
        subagent: 'sb-cont',
        description: 'test',
        prompt: 'second',
        threadId: 'child-thread-A',
      },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    const secondCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!secondCall) throw new Error('expected second executeChild call');
    const workflowInput = secondCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.thread).toEqual({
      mode: 'fork',
      threadId: 'child-thread-A',
    });
    expect(workflowInput.sandbox).toEqual({
      mode: 'fork',
      sandboxId: 'child-sb-1',
    });
  });

  it('does not pass sandbox fork without thread continuation', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    nextStartChildResult = () => ({
      toolResponse: 'done',
      data: null,
      threadId: 'child-thread-A',
      sandboxId: 'child-sb-1',
    });

    const contSandboxSubagent: SubagentConfig = {
      agentName: 'sb-cont',
      description: 'Sandbox continuation',
      workflow: mockWorkflow(),
      thread: 'fork',
      sandbox: { source: 'own', continuation: 'fork', proxy: noopSandboxProxy },
    };

    const { handler } = createSubagentHandler([contSandboxSubagent]);

    await handler(
      { subagent: 'sb-cont', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    nextStartChildResult = () => ({
      toolResponse: 'new run',
      data: null,
      threadId: 'child-thread-B',
      sandboxId: 'child-sb-2',
    });

    await handler(
      { subagent: 'sb-cont', description: 'test', prompt: 'no continuation' },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    const secondCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!secondCall) throw new Error('expected executeChild call');
    const workflowInput = secondCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.sandbox).toBeUndefined();
    expect(workflowInput.thread).toBeUndefined();
  });

  it('does not destroy fork-mode subagent sandbox without pause-until-parent-close', async () => {
    const contSandboxSubagent: SubagentConfig = {
      agentName: 'sb-cont',
      description: 'Sandbox continuation',
      workflow: mockWorkflow(),
      thread: 'fork',
    };

    const { handler, destroySubagentSandboxes } = createSubagentHandler([
      contSandboxSubagent,
    ]);

    await handler(
      { subagent: 'sb-cont', description: 'test', prompt: 'run' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    await expect(destroySubagentSandboxes()).resolves.toBeUndefined();
  });

  it('does not destroy sandbox=own with default shutdown', async () => {
    const opsMock = makeMockSandboxOps();
    const ownSubagent: SubagentConfig = {
      agentName: 'own-agent',
      description: 'Own sandbox',
      workflow: mockWorkflow(),
      sandbox: { source: 'own', continuation: 'fork', proxy: () => opsMock },
    };

    const { handler, destroySubagentSandboxes } = createSubagentHandler([
      ownSubagent,
    ]);

    await handler(
      { subagent: 'own-agent', description: 'test', prompt: 'run' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    await destroySubagentSandboxes();

    expect(opsMock.destroySandbox).not.toHaveBeenCalled();
  });

  it('destroys sandbox via sandbox.proxy for own + pause-until-parent-close', async () => {
    nextStartChildResult = () => ({
      toolResponse: 'done',
      data: null,
      threadId: 'child-t',
      sandboxId: 'child-sb-99',
    });

    const opsMock = makeMockSandboxOps();
    const ownSubagent: SubagentConfig = {
      agentName: 'own-agent',
      description: 'Own sandbox',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'own',
        continuation: 'fork',
        shutdown: 'pause-until-parent-close',
        proxy: () => opsMock,
      },
    };

    const { handler, destroySubagentSandboxes } = createSubagentHandler([
      ownSubagent,
    ]);

    await handler(
      { subagent: 'own-agent', description: 'test', prompt: 'run' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    await destroySubagentSandboxes();

    expect(opsMock.destroySandbox).toHaveBeenCalledWith('child-sb-99');
  });

  it("does not destroy inherit subagents' sandbox", async () => {
    const opsMock = makeMockSandboxOps();
    const inheritSubagent: SubagentConfig = {
      agentName: 'inherit-agent',
      description: 'Inherits sandbox',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'inherit',
        continuation: 'continue',
        proxy: () => opsMock,
      },
    };

    const { handler, destroySubagentSandboxes } = createSubagentHandler([
      inheritSubagent,
    ]);

    await handler(
      { subagent: 'inherit-agent', description: 'test', prompt: 'run' },
      {
        threadId: 't',
        toolCallId: 'tc',
        toolName: 'named-tool',
        sandboxId: 'parent-sb',
      },
    );

    await destroySubagentSandboxes();

    expect(opsMock.destroySandbox).not.toHaveBeenCalled();
  });

  it('does not pass sandboxId when sandbox is none (default)', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const noneSubagent: SubagentConfig = {
      agentName: 'none-agent',
      description: 'No sandbox',
      workflow: mockWorkflow(),
    };

    const { handler } = createSubagentHandler([noneSubagent]);

    await handler(
      { subagent: 'none-agent', description: 'test', prompt: 'test' },
      {
        threadId: 't',
        toolCallId: 'tc',
        toolName: 'named-tool',
        sandboxId: 'parent-sb',
      },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.sandbox).toBeUndefined();
  });

  it('does not pass sandboxId when sandbox is explicitly none', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const noneSubagent: SubagentConfig = {
      agentName: 'none-agent',
      description: 'No sandbox',
      workflow: mockWorkflow(),
      sandbox: 'none',
    };

    const { handler } = createSubagentHandler([noneSubagent]);

    await handler(
      { subagent: 'none-agent', description: 'test', prompt: 'test' },
      {
        threadId: 't',
        toolCallId: 'tc',
        toolName: 'named-tool',
        sandboxId: 'parent-sb',
      },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.sandbox).toBeUndefined();
  });

  // --- inherit + continuation: fork ---

  it('forks from parent sandbox when inherit + continuation=fork', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const config: SubagentConfig = {
      agentName: 'inherit-fork',
      description: 'Inherit fork',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'inherit',
        continuation: 'fork',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([config]);

    await handler(
      { subagent: 'inherit-fork', description: 'test', prompt: 'test' },
      {
        threadId: 't',
        toolCallId: 'tc',
        toolName: 'named-tool',
        sandboxId: 'parent-sb',
      },
    );

    const lastCall = last(execMock.mock.calls);
    if (!lastCall) throw new Error('expected executeChild call');
    const workflowInput = lastCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.sandbox).toEqual({
      mode: 'fork',
      sandboxId: 'parent-sb',
    });
  });

  // --- own + continuation: continue ---

  it('passes sandbox continue on thread continuation with continuation=continue', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    nextStartChildResult = () => ({
      toolResponse: 'first',
      data: null,
      threadId: 'child-t-1',
      sandboxId: 'child-sb-1',
    });

    const config: SubagentConfig = {
      agentName: 'own-cont',
      description: 'Own continue',
      workflow: mockWorkflow(),
      thread: 'continue',
      sandbox: {
        source: 'own',
        continuation: 'continue',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([config]);

    await handler(
      { subagent: 'own-cont', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    nextStartChildResult = () => ({
      toolResponse: 'second',
      data: null,
      threadId: 'child-t-1',
      sandboxId: 'child-sb-1',
    });

    await handler(
      {
        subagent: 'own-cont',
        description: 'test',
        prompt: 'second',
        threadId: 'child-t-1',
      },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    const secondCall = last(execMock.mock.calls);
    if (!secondCall) throw new Error('expected executeChild call');
    const workflowInput = secondCall[1].args[1] as SubagentWorkflowInput;
    expect(workflowInput.sandbox).toEqual({
      mode: 'continue',
      sandboxId: 'child-sb-1',
    });
    expect(workflowInput.sandboxShutdown).toBe('pause');
  });

  // --- own + init: once + continuation: fork ---

  it('stores sandbox on first call and forks from it on second call (init=once, continuation=fork)', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    nextStartChildResult = () => ({
      toolResponse: 'first',
      data: null,
      threadId: 'child-t-1',
      sandboxId: 'persistent-sb',
    });

    const config: SubagentConfig = {
      agentName: 'lazy-fork',
      description: 'Lazy fork',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'fork',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([config]);

    await handler(
      { subagent: 'lazy-fork', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    // First call: no sandbox init (child creates fresh), forced pause-until-parent-close
    const firstCall = last(execMock.mock.calls);
    if (!firstCall) throw new Error('expected executeChild call');
    const firstInput = firstCall[1].args[1] as SubagentWorkflowInput;
    expect(firstInput.sandbox).toBeUndefined();
    expect(firstInput.sandboxShutdown).toBe('pause-until-parent-close');

    nextStartChildResult = () => ({
      toolResponse: 'second',
      data: null,
      threadId: 'child-t-2',
      sandboxId: 'forked-sb',
    });

    // Second call WITHOUT threadId — should still fork from persistent sandbox
    await handler(
      { subagent: 'lazy-fork', description: 'test', prompt: 'second' },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    const secondCall = last(execMock.mock.calls);
    if (!secondCall) throw new Error('expected executeChild call');
    const secondInput = secondCall[1].args[1] as SubagentWorkflowInput;
    expect(secondInput.sandbox).toEqual({
      mode: 'fork',
      sandboxId: 'persistent-sb',
    });
  });

  // --- own + init: once + continuation: continue ---

  it('stores sandbox on first call and continues it on second call (init=once, continuation=continue)', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    nextStartChildResult = () => ({
      toolResponse: 'first',
      data: null,
      threadId: 'child-t-1',
      sandboxId: 'persistent-sb',
    });

    const config: SubagentConfig = {
      agentName: 'lazy-cont',
      description: 'Lazy continue',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'continue',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([config]);

    await handler(
      { subagent: 'lazy-cont', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    nextStartChildResult = () => ({
      toolResponse: 'second',
      data: null,
      threadId: 'child-t-2',
      sandboxId: 'persistent-sb',
    });

    await handler(
      { subagent: 'lazy-cont', description: 'test', prompt: 'second' },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    const secondCall = last(execMock.mock.calls);
    if (!secondCall) throw new Error('expected executeChild call');
    const secondInput = secondCall[1].args[1] as SubagentWorkflowInput;
    expect(secondInput.sandbox).toEqual({
      mode: 'continue',
      sandboxId: 'persistent-sb',
    });
    expect(secondInput.sandboxShutdown).toBe('pause');
  });

  // --- init: once cleanup ---

  it('destroys the persistent sandbox for init=once at parent shutdown', async () => {
    nextStartChildResult = () => ({
      toolResponse: 'done',
      data: null,
      threadId: 'child-t-1',
      sandboxId: 'persistent-sb',
    });

    const opsMock = makeMockSandboxOps();
    const config: SubagentConfig = {
      agentName: 'lazy-cleanup',
      description: 'Lazy cleanup',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'fork',
        proxy: () => opsMock,
      },
    };

    const { handler, destroySubagentSandboxes } = createSubagentHandler([
      config,
    ]);

    await handler(
      { subagent: 'lazy-cleanup', description: 'test', prompt: 'run' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    await destroySubagentSandboxes();

    expect(opsMock.destroySandbox).toHaveBeenCalledWith('persistent-sb');
  });

  it('destroys the persistent sandbox once however many calls reused it', async () => {
    nextStartChildResult = () => ({
      toolResponse: 'done',
      data: null,
      threadId: 'child-t-1',
      sandboxId: 'persistent-sb',
    });

    const opsMock = makeMockSandboxOps();
    const config: SubagentConfig = {
      agentName: 'lazy-reuse',
      description: 'Lazy reuse',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'continue',
        shutdown: 'keep-until-parent-close',
        proxy: () => opsMock,
      },
    };

    const { handler, destroySubagentSandboxes } = createSubagentHandler([
      config,
    ]);

    for (const toolCallId of ['tc-1', 'tc-2', 'tc-3']) {
      await handler(
        { subagent: 'lazy-reuse', description: 'test', prompt: 'run' },
        { threadId: 't', toolCallId, toolName: 'named-tool' },
      );
    }

    await destroySubagentSandboxes();

    expect(opsMock.destroySandbox).toHaveBeenCalledTimes(1);
    expect(opsMock.destroySandbox).toHaveBeenCalledWith('persistent-sb');
  });

  it('returns sandboxId in response when child creates a sandbox', async () => {
    nextStartChildResult = () => ({
      toolResponse: 'done',
      data: null,
      threadId: 'child-t',
      sandboxId: 'child-sb-42',
    });

    const ownSubagent: SubagentConfig = {
      agentName: 'own-agent',
      description: 'Own sandbox',
      workflow: mockWorkflow(),
      sandbox: { source: 'own', continuation: 'fork', proxy: noopSandboxProxy },
    };

    const { handler } = createSubagentHandler([ownSubagent]);

    const result = await handler(
      { subagent: 'own-agent', description: 'test', prompt: 'test' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    expect(result.sandboxId).toBe('child-sb-42');
  });

  it('does not include sandboxId in response when child has none', async () => {
    nextStartChildResult = () => ({
      toolResponse: 'done',
      data: null,
      threadId: 'child-t',
    });

    const { handler } = createSubagentHandler([basicSubagent]);

    const result = await handler(
      { subagent: 'researcher', description: 'test', prompt: 'test' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    expect(result.sandboxId).toBeUndefined();
  });

  it('passes metadata through on success', async () => {
    nextStartChildResult = () => ({
      toolResponse: 'result',
      data: { result: 'ok' },
      threadId: 'child-t',
      metadata: { jobId: 'j-123', env: 'staging' },
    });

    const { handler } = createSubagentHandler([basicSubagent]);

    const result = await handler(
      { subagent: 'researcher', description: 'test', prompt: 'test' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    expect(result.metadata).toEqual({ jobId: 'j-123', env: 'staging' });
  });

  it('passes metadata through when toolResponse is null', async () => {
    nextStartChildResult = () => ({
      toolResponse: null,
      data: null,
      threadId: 'child-t',
      metadata: { state: 'pending' },
      stateUpdate: { queue: 'worker-2' },
      status: 'FAILED',
    });

    const { handler } = createSubagentHandler([basicSubagent]);

    const result = await handler(
      { subagent: 'researcher', description: 'test', prompt: 'test' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    expect(result.toolResponse).toContain('no response');
    expect(result.metadata).toEqual({ state: 'pending' });
    expect(result.stateUpdate).toEqual({ queue: 'worker-2' });
  });

  it('passes metadata through when validation fails', async () => {
    nextStartChildResult = () => ({
      toolResponse: 'result',
      data: { wrong: 'shape' },
      threadId: 'child-t',
      metadata: { deployId: 'd-456' },
      stateUpdate: { queue: 'worker-3' },
    });

    const validatedSubagent: SubagentConfig = {
      agentName: 'validated',
      description: 'Has validation',
      workflow: mockWorkflow(),
      resultSchema: z.object({ expected: z.string() }),
    };

    const { handler } = createSubagentHandler([validatedSubagent]);

    const result = await handler(
      { subagent: 'validated', description: 'test', prompt: 'test' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    expect(result.toolResponse).toContain('invalid data');
    expect(result.data).toBeNull();
    expect(result.metadata).toEqual({ deployId: 'd-456' });
    expect(result.stateUpdate).toEqual({ queue: 'worker-3' });
  });

  it('omits metadata when child does not return it', async () => {
    nextStartChildResult = () => ({
      toolResponse: 'result',
      data: null,
      threadId: 'child-t',
    });

    const { handler } = createSubagentHandler([basicSubagent]);

    const result = await handler(
      { subagent: 'researcher', description: 'test', prompt: 'test' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    expect(result.metadata).toBeUndefined();
  });

  // --- keep-until-parent-close ---

  it('destroys sandbox for own + keep-until-parent-close', async () => {
    nextStartChildResult = () => ({
      toolResponse: 'done',
      data: null,
      threadId: 'child-t',
      sandboxId: 'child-sb-77',
    });

    const opsMock = makeMockSandboxOps();
    const ownSubagent: SubagentConfig = {
      agentName: 'own-keep',
      description: 'Own sandbox kept',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'own',
        continuation: 'fork',
        shutdown: 'keep-until-parent-close',
        proxy: () => opsMock,
      },
    };

    const { handler, destroySubagentSandboxes } = createSubagentHandler([
      ownSubagent,
    ]);

    await handler(
      { subagent: 'own-keep', description: 'test', prompt: 'run' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    await destroySubagentSandboxes();

    expect(opsMock.destroySandbox).toHaveBeenCalledWith('child-sb-77');
  });

  it('does not destroy sandbox for own + keep (without parent-close)', async () => {
    const opsMock = makeMockSandboxOps();
    const ownSubagent: SubagentConfig = {
      agentName: 'own-keep-plain',
      description: 'Own sandbox keep',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'own',
        continuation: 'fork',
        shutdown: 'keep',
        proxy: () => opsMock,
      },
    };

    const { handler, destroySubagentSandboxes } = createSubagentHandler([
      ownSubagent,
    ]);

    await handler(
      { subagent: 'own-keep-plain', description: 'test', prompt: 'run' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    await destroySubagentSandboxes();

    expect(opsMock.destroySandbox).not.toHaveBeenCalled();
  });

  // --- mustSurvive does not override user shutdown ---

  it('does not override keep-until-parent-close with pause-until-parent-close for init=once', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    nextStartChildResult = () => ({
      toolResponse: 'first',
      data: null,
      threadId: 'child-t-1',
      sandboxId: 'persistent-sb',
    });

    const config: SubagentConfig = {
      agentName: 'lazy-keep',
      description: 'Lazy keep',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'fork',
        shutdown: 'keep-until-parent-close',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([config]);

    await handler(
      { subagent: 'lazy-keep', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    const firstCall = last(execMock.mock.calls);
    if (!firstCall) throw new Error('expected executeChild call');
    const firstInput = firstCall[1].args[1] as SubagentWorkflowInput;
    expect(firstInput.sandboxShutdown).toBe('keep-until-parent-close');
  });

  it('does not override pause with pause-until-parent-close for init=once', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    nextStartChildResult = () => ({
      toolResponse: 'first',
      data: null,
      threadId: 'child-t-1',
      sandboxId: 'persistent-sb',
    });

    const config: SubagentConfig = {
      agentName: 'lazy-pause',
      description: 'Lazy pause',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'fork',
        shutdown: 'pause',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([config]);

    await handler(
      { subagent: 'lazy-pause', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    const firstCall = last(execMock.mock.calls);
    if (!firstCall) throw new Error('expected executeChild call');
    const firstInput = firstCall[1].args[1] as SubagentWorkflowInput;
    expect(firstInput.sandboxShutdown).toBe('pause');
  });

  it('does not override keep with pause for continuation=continue', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    nextStartChildResult = () => ({
      toolResponse: 'first',
      data: null,
      threadId: 'child-t-1',
      sandboxId: 'child-sb-1',
    });

    const config: SubagentConfig = {
      agentName: 'cont-keep',
      description: 'Continue keep',
      workflow: mockWorkflow(),
      thread: 'continue',
      sandbox: {
        source: 'own',
        continuation: 'continue',
        shutdown: 'keep',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([config]);

    await handler(
      { subagent: 'cont-keep', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    const firstCall = last(execMock.mock.calls);
    if (!firstCall) throw new Error('expected executeChild call');
    const firstInput = firstCall[1].args[1] as SubagentWorkflowInput;
    expect(firstInput.sandboxShutdown).toBe('keep');
  });

  it('still overrides destroy with pause for continuation=continue', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    nextStartChildResult = () => ({
      toolResponse: 'first',
      data: null,
      threadId: 'child-t-1',
      sandboxId: 'child-sb-1',
    });

    const config: SubagentConfig = {
      agentName: 'cont-destroy',
      description: 'Continue destroy',
      workflow: mockWorkflow(),
      thread: 'continue',
      sandbox: {
        source: 'own',
        continuation: 'continue',
        shutdown: 'destroy',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([config]);

    await handler(
      { subagent: 'cont-destroy', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    const firstCall = last(execMock.mock.calls);
    if (!firstCall) throw new Error('expected executeChild call');
    const firstInput = firstCall[1].args[1] as SubagentWorkflowInput;
    expect(firstInput.sandboxShutdown).toBe('pause');
  });

  // --- snapshot continuation ---

  it('forces sandboxShutdown=snapshot and passes no sandbox on first call (continuation=snapshot)', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    nextStartChildResult = () => ({
      toolResponse: 'first',
      data: null,
      threadId: 'child-snap-1',
      baseSnapshot: {
        sandboxId: 'sb-first',
        providerId: 'test',
        data: { tag: 'base' },
        createdAt: new Date().toISOString(),
      },
      snapshot: {
        sandboxId: 'sb-first',
        providerId: 'test',
        data: { tag: 'exit-1' },
        createdAt: new Date().toISOString(),
      },
    });

    const config: SubagentConfig = {
      agentName: 'snap-agent',
      description: 'Snapshot-driven',
      workflow: mockWorkflow(),
      thread: 'continue',
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'snapshot',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([config]);

    await handler(
      { subagent: 'snap-agent', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    const firstCall = last(execMock.mock.calls);
    if (!firstCall) throw new Error('expected executeChild call');
    const firstInput = firstCall[1].args[1] as SubagentWorkflowInput;
    expect(firstInput.sandbox).toBeUndefined();
    expect(firstInput.sandboxShutdown).toBe('snapshot');
  });

  it('boots follow-up from stored thread snapshot on continuation=snapshot', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    nextStartChildResult = () => ({
      toolResponse: 'first',
      data: null,
      threadId: 'child-snap-2',
      baseSnapshot: {
        sandboxId: 'sb-first',
        providerId: 'test',
        data: { tag: 'base' },
        createdAt: new Date().toISOString(),
      },
      snapshot: {
        sandboxId: 'sb-first',
        providerId: 'test',
        data: { tag: 'exit-1' },
        createdAt: new Date().toISOString(),
      },
    });

    const config: SubagentConfig = {
      agentName: 'snap-agent',
      description: 'Snapshot-driven',
      workflow: mockWorkflow(),
      thread: 'continue',
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'snapshot',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([config]);

    await handler(
      { subagent: 'snap-agent', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    nextStartChildResult = () => ({
      toolResponse: 'second',
      data: null,
      threadId: 'child-snap-2', // same thread — continuation
      snapshot: {
        sandboxId: 'sb-second',
        providerId: 'test',
        data: { tag: 'exit-2' },
        createdAt: new Date().toISOString(),
      },
    });

    await handler(
      {
        subagent: 'snap-agent',
        description: 'test',
        prompt: 'second',
        threadId: 'child-snap-2',
      },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    const secondCall = last(execMock.mock.calls);
    if (!secondCall) throw new Error('expected executeChild call');
    const secondInput = secondCall[1].args[1] as SubagentWorkflowInput;
    expect(secondInput.sandbox).toEqual({
      mode: 'from-snapshot',
      snapshot: expect.objectContaining({ data: { tag: 'exit-1' } }),
    });
    expect(secondInput.sandboxShutdown).toBe('snapshot');
  });

  it('uses per-agent base snapshot for a new thread when init=once + continuation=snapshot', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    // First call — establishes base snapshot.
    nextStartChildResult = () => ({
      toolResponse: 'first',
      data: null,
      threadId: 'child-snap-A',
      baseSnapshot: {
        sandboxId: 'sb-first',
        providerId: 'test',
        data: { tag: 'base' },
        createdAt: new Date().toISOString(),
      },
      snapshot: {
        sandboxId: 'sb-first',
        providerId: 'test',
        data: { tag: 'exit-A' },
        createdAt: new Date().toISOString(),
      },
    });

    const config: SubagentConfig = {
      agentName: 'snap-agent',
      description: 'Snapshot-driven',
      workflow: mockWorkflow(),
      thread: 'continue',
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'snapshot',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([config]);

    await handler(
      { subagent: 'snap-agent', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    // Third call: different thread → should use base snapshot.
    nextStartChildResult = () => ({
      toolResponse: 'new-thread',
      data: null,
      threadId: 'child-snap-B',
      snapshot: {
        sandboxId: 'sb-B',
        providerId: 'test',
        data: { tag: 'exit-B' },
        createdAt: new Date().toISOString(),
      },
    });

    await handler(
      { subagent: 'snap-agent', description: 'test', prompt: 'new' },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    const secondCall = last(execMock.mock.calls);
    if (!secondCall) throw new Error('expected executeChild call');
    const secondInput = secondCall[1].args[1] as SubagentWorkflowInput;
    expect(secondInput.sandbox).toEqual({
      mode: 'from-snapshot',
      snapshot: expect.objectContaining({ data: { tag: 'base' } }),
    });
  });

  it('deletes every stored snapshot via sandbox.proxy during cleanup sweep', async () => {
    const opsMock = makeMockSandboxOps();
    const config: SubagentConfig = {
      agentName: 'snap-agent',
      description: 'Snapshot-driven',
      workflow: mockWorkflow(),
      thread: 'continue',
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'snapshot',
        proxy: () => opsMock,
      },
    };

    const { handler, cleanupSubagentSnapshots } = createSubagentHandler([
      config,
    ]);

    // Call 1 — produces base + exit-1.
    nextStartChildResult = () => ({
      toolResponse: 'first',
      data: null,
      threadId: 'child-t',
      baseSnapshot: {
        sandboxId: 'sb-first',
        providerId: 'test',
        data: { tag: 'base' },
        createdAt: new Date().toISOString(),
      },
      snapshot: {
        sandboxId: 'sb-first',
        providerId: 'test',
        data: { tag: 'exit-1' },
        createdAt: new Date().toISOString(),
      },
    });
    await handler(
      { subagent: 'snap-agent', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    // Call 2 — same thread, produces exit-2 (supersedes exit-1).
    nextStartChildResult = () => ({
      toolResponse: 'second',
      data: null,
      threadId: 'child-t',
      snapshot: {
        sandboxId: 'sb-second',
        providerId: 'test',
        data: { tag: 'exit-2' },
        createdAt: new Date().toISOString(),
      },
    });
    await handler(
      {
        subagent: 'snap-agent',
        description: 'test',
        prompt: 'second',
        threadId: 'child-t',
      },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    await cleanupSubagentSnapshots();

    // Parent should have deleted both the latest thread snapshot and the
    // per-agent base snapshot through the subagent's sandbox.proxy.
    const deletedTags = opsMock.deleteSandboxSnapshot.mock.calls.map(
      (call) => (call[0] as { data: { tag: string } }).data.tag,
    );
    expect(deletedTags.sort()).toEqual(['base', 'exit-2']);
  });

  it('publishes persistentBaseSnapshot from childSandboxReadySignal before child completes', async () => {
    const { setHandler, executeChild } = await import('@temporalio/workflow');
    const setHandlerMock = setHandler as ReturnType<typeof vi.fn>;
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const signalBase = {
      sandboxId: 'sb-signal',
      providerId: 'test',
      data: { tag: 'signal-base' },
      createdAt: new Date().toISOString(),
    };

    const config: SubagentConfig = {
      agentName: 'snap-agent',
      description: 'Snapshot-driven',
      workflow: mockWorkflow(),
      thread: 'continue',
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'snapshot',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([config]);

    // Fire the signal from inside executeChild so persistentBaseSnapshot is
    // set before the child's own result is returned. The child result itself
    // intentionally omits baseSnapshot — only the signal path can populate
    // the map for this call.
    execMock.mockImplementationOnce(
      async (_wf: unknown, opts: { workflowId: string; args: unknown[] }) => {
        const reg = last(
          setHandlerMock.mock.calls.filter(
            ([sig]) =>
              (sig as { name?: string } | undefined)?.name ===
              'childSandboxReady',
          ),
        );
        const signalHandler = reg?.[1] as
          | ((p: {
              childWorkflowId: string;
              sandboxId: string;
              baseSnapshot?: unknown;
            }) => void)
          | undefined;
        signalHandler?.({
          childWorkflowId: opts.workflowId,
          sandboxId: 'sb-signal',
          baseSnapshot: signalBase,
        });
        return {
          toolResponse: 'first',
          data: null,
          threadId: 'child-sig-1',
        };
      },
    );

    await handler(
      { subagent: 'snap-agent', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    // Second call on a new thread must boot from the signal-published base.
    nextStartChildResult = () => ({
      toolResponse: 'second',
      data: null,
      threadId: 'child-sig-2',
    });

    await handler(
      { subagent: 'snap-agent', description: 'test', prompt: 'second' },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    const secondCall = last(execMock.mock.calls);
    if (!secondCall) throw new Error('expected executeChild call');
    const secondInput = secondCall[1].args[1] as SubagentWorkflowInput;
    expect(secondInput.sandbox).toEqual({
      mode: 'from-snapshot',
      snapshot: expect.objectContaining({ data: { tag: 'signal-base' } }),
    });
  });

  it('ignores signal baseSnapshot for non-snapshot-base creators', async () => {
    const { setHandler, executeChild } = await import('@temporalio/workflow');
    const setHandlerMock = setHandler as ReturnType<typeof vi.fn>;
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const config: SubagentConfig = {
      agentName: 'lazy-fork-agent',
      description: 'Lazy fork (not snapshot)',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'fork',
        proxy: noopSandboxProxy,
      },
    };

    const { handler } = createSubagentHandler([config]);

    execMock.mockImplementationOnce(
      async (_wf: unknown, opts: { workflowId: string; args: unknown[] }) => {
        const reg = last(
          setHandlerMock.mock.calls.filter(
            ([sig]) =>
              (sig as { name?: string } | undefined)?.name ===
              'childSandboxReady',
          ),
        );
        const signalHandler = reg?.[1] as
          | ((p: {
              childWorkflowId: string;
              sandboxId: string;
              baseSnapshot?: unknown;
            }) => void)
          | undefined;
        // Stray baseSnapshot on a non-snapshot path must not land in
        // persistentBaseSnapshot, or it would corrupt a different agent's
        // snapshot flow.
        signalHandler?.({
          childWorkflowId: opts.workflowId,
          sandboxId: 'sb-lazy',
          baseSnapshot: {
            sandboxId: 'sb-lazy',
            providerId: 'test',
            data: { tag: 'should-be-ignored' },
            createdAt: new Date().toISOString(),
          },
        });
        return {
          toolResponse: 'first',
          data: null,
          threadId: 'child-lazy-1',
          sandboxId: 'sb-lazy',
        };
      },
    );

    await handler(
      { subagent: 'lazy-fork-agent', description: 'test', prompt: 'first' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    // Second call should fork from the lazy-published sandbox, not restore
    // from any snapshot.
    nextStartChildResult = () => ({
      toolResponse: 'second',
      data: null,
      threadId: 'child-lazy-2',
      sandboxId: 'sb-lazy',
    });

    await handler(
      { subagent: 'lazy-fork-agent', description: 'test', prompt: 'second' },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    const secondCall = last(execMock.mock.calls);
    if (!secondCall) throw new Error('expected executeChild call');
    const secondInput = secondCall[1].args[1] as SubagentWorkflowInput;
    expect(secondInput.sandbox).toEqual({
      mode: 'fork',
      sandboxId: 'sb-lazy',
    });
  });

  it('does not call deleteSandboxSnapshot for children that produced no snapshots', async () => {
    const opsMock = makeMockSandboxOps();
    const config: SubagentConfig = {
      agentName: 'snap-agent',
      description: 'Snapshot-driven',
      workflow: mockWorkflow(),
      thread: 'continue',
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'snapshot',
        proxy: () => opsMock,
      },
    };

    const { handler, cleanupSubagentSnapshots } = createSubagentHandler([
      config,
    ]);

    nextStartChildResult = () => ({
      toolResponse: 'no-snap',
      data: null,
      threadId: 'child-t',
    });
    await handler(
      { subagent: 'snap-agent', description: 'test', prompt: 'run' },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    await cleanupSubagentSnapshots();

    expect(opsMock.deleteSandboxSnapshot).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Child workflow failure propagation
  // -------------------------------------------------------------------------

  it('propagates executeChild failure to the caller instead of hanging', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;
    execMock.mockImplementationOnce(async () => {
      throw new Error('Child Workflow execution failed: timeout');
    });

    const { handler } = createSubagentHandler([
      {
        agentName: 'researcher',
        description: 'Researches topics',
        workflow: mockWorkflow('researcherWorkflow'),
      },
    ]);

    await expect(
      handler(
        { subagent: 'researcher', description: 'test', prompt: 'hi' },
        { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
      ),
    ).rejects.toThrow('Child Workflow execution failed: timeout');
  });

  it('applies a default workflowRunTimeout when workflowOptions is omitted', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const { DEFAULT_SUBAGENT_WORKFLOW_RUN_TIMEOUT } = await import(
      './handler.ts'
    );

    const { handler } = createSubagentHandler([
      {
        agentName: 'researcher',
        description: 'Researches topics',
        workflow: mockWorkflow('researcherWorkflow'),
      },
    ]);

    await handler(
      { subagent: 'researcher', description: 'test', prompt: 'hi' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    expect(lastCall[1].workflowRunTimeout).toBe(
      DEFAULT_SUBAGENT_WORKFLOW_RUN_TIMEOUT,
    );
  });

  it('lets workflowOptions.workflowRunTimeout override the default', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const { handler } = createSubagentHandler([
      {
        agentName: 'researcher',
        description: 'Researches topics',
        workflow: mockWorkflow('researcherWorkflow'),
        workflowOptions: { workflowRunTimeout: '30s' },
      },
    ]);

    await handler(
      { subagent: 'researcher', description: 'test', prompt: 'hi' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    expect(lastCall[1].workflowRunTimeout).toBe('30s');
  });

  it('forwards workflowOptions to executeChild', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const { handler } = createSubagentHandler([
      {
        agentName: 'researcher',
        description: 'Researches topics',
        workflow: mockWorkflow('researcherWorkflow'),
        workflowOptions: {
          workflowRunTimeout: '5m',
          workflowTaskTimeout: '30s',
          retry: { maximumAttempts: 1 },
        },
      },
    ]);

    await handler(
      { subagent: 'researcher', description: 'test', prompt: 'hi' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    expect(lastCall[1]).toMatchObject({
      workflowRunTimeout: '5m',
      workflowTaskTimeout: '30s',
      retry: { maximumAttempts: 1 },
    });
  });

  it('does not let workflowOptions override workflowId, taskQueue, or args', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const { handler } = createSubagentHandler([
      {
        agentName: 'researcher',
        description: 'Researches topics',
        workflow: mockWorkflow('researcherWorkflow'),
        taskQueue: 'my-queue',
        workflowOptions: {
          // Intentionally violates the public Omit<> type to prove the
          // handler still wins at runtime. Cast removes the type error.
          ...({
            workflowId: 'forbidden-id',
            taskQueue: 'forbidden-queue',
            args: ['forbidden'],
          } as Record<string, unknown>),
        },
      },
    ]);

    await handler(
      { subagent: 'researcher', description: 'test', prompt: 'hello' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    expect(lastCall[1].workflowId).not.toBe('forbidden-id');
    expect(lastCall[1].workflowId).toMatch(/^researcher-/);
    expect(lastCall[1].taskQueue).toBe('my-queue');
    expect(lastCall[1].args[0]).toBe('hello');
  });

  it("inherits the parent's search attributes by default", async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const { handler } = createSubagentHandler([
      {
        agentName: 'researcher',
        description: 'Researches topics',
        workflow: mockWorkflow('researcherWorkflow'),
      },
    ]);

    await handler(
      { subagent: 'researcher', description: 'test', prompt: 'hi' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    expect(lastCall[1].searchAttributes).toEqual({
      Team: ['parent-team'],
      Env: ['prod'],
    });
  });

  it('merges config.searchAttributes on top of inherited attributes', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const { handler } = createSubagentHandler([
      {
        agentName: 'researcher',
        description: 'Researches topics',
        workflow: mockWorkflow('researcherWorkflow'),
        searchAttributes: { Team: ['research'], Tier: ['premium'] },
      },
    ]);

    await handler(
      { subagent: 'researcher', description: 'test', prompt: 'hi' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    expect(lastCall[1].searchAttributes).toEqual({
      Team: ['research'],
      Env: ['prod'],
      Tier: ['premium'],
    });
  });

  it('lets config.searchAttributes win over workflowOptions.searchAttributes', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const { handler } = createSubagentHandler([
      {
        agentName: 'researcher',
        description: 'Researches topics',
        workflow: mockWorkflow('researcherWorkflow'),
        workflowOptions: { searchAttributes: { Tier: ['basic'] } },
        searchAttributes: { Tier: ['premium'] },
      },
    ]);

    await handler(
      { subagent: 'researcher', description: 'test', prompt: 'hi' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    expect(lastCall[1].searchAttributes).toEqual({
      Team: ['parent-team'],
      Env: ['prod'],
      Tier: ['premium'],
    });
  });

  it('does not inherit parent attributes when inheritSearchAttributes is false', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const { handler } = createSubagentHandler([
      {
        agentName: 'researcher',
        description: 'Researches topics',
        workflow: mockWorkflow('researcherWorkflow'),
        inheritSearchAttributes: false,
        searchAttributes: { Team: ['research'] },
      },
    ]);

    await handler(
      { subagent: 'researcher', description: 'test', prompt: 'hi' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    expect(lastCall[1].searchAttributes).toEqual({ Team: ['research'] });
  });

  it('omits searchAttributes when none are inherited or configured', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const { handler } = createSubagentHandler([
      {
        agentName: 'researcher',
        description: 'Researches topics',
        workflow: mockWorkflow('researcherWorkflow'),
        inheritSearchAttributes: false,
      },
    ]);

    await handler(
      { subagent: 'researcher', description: 'test', prompt: 'hi' },
      { threadId: 't', toolCallId: 'tc', toolName: 'named-tool' },
    );

    const lastCall = execMock.mock.calls[execMock.mock.calls.length - 1];
    if (!lastCall) throw new Error('expected executeChild call');
    expect(lastCall[1]).not.toHaveProperty('searchAttributes');
  });

  it('clears lazy-creator bookkeeping on failure so the next call can re-try', async () => {
    const opsMock = makeMockSandboxOps();
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const lazySubagent: SubagentConfig = {
      agentName: 'lazy',
      description: 'Lazy sandbox init',
      workflow: mockWorkflow(),
      sandbox: {
        source: 'own',
        init: 'once',
        continuation: 'fork',
        proxy: () => opsMock,
      },
    };

    const { handler } = createSubagentHandler([lazySubagent]);

    execMock.mockImplementationOnce(async () => {
      throw new Error('init failed');
    });

    await expect(
      handler(
        { subagent: 'lazy', description: 'test', prompt: 'first' },
        { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
      ),
    ).rejects.toThrow('init failed');

    // A second call must be able to take the creator role again (no stranded
    // "creating" flag) and succeed.
    nextStartChildResult = () => ({
      toolResponse: 'ok',
      data: null,
      threadId: 'child-t-2',
      sandboxId: 'child-sb-2',
    });

    const result = await handler(
      { subagent: 'lazy', description: 'test', prompt: 'second' },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    expect(result.toolResponse).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// createSubagentHandler — keyed browser lifecycle (init: "once-per-key")
// ---------------------------------------------------------------------------

function makeMockBrowserOps() {
  return {
    createBrowser: vi.fn(),
    destroyBrowser: vi.fn(),
    isBrowserAlive: vi.fn(async () => true),
  };
}

describe('createSubagentHandler browser lifecycle', () => {
  it('reuses the same browser session across two calls with the same key', async () => {
    const opsMock = makeMockBrowserOps();
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const config: SubagentConfig = {
      agentName: 'browser-agent',
      description: 'Uses a keyed browser',
      workflow: mockWorkflow(),
      paramsSchema: z.object({ system: z.string() }),
      browser: {
        source: 'own',
        init: 'once-per-key',
        key: (args) => args.system as string,
        shutdown: 'keep-until-parent-close',
        proxy: () => opsMock,
      },
    };

    const { handler } = createSubagentHandler([config]);

    nextStartChildResult = () => ({
      toolResponse: 'first',
      data: null,
      threadId: 'child-t-1',
      browserSessionId: 'br-jira-1',
    });

    await handler(
      {
        subagent: 'browser-agent',
        description: 'test',
        prompt: 'first',
        system: 'jira',
      },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    const firstCall = last(execMock.mock.calls);
    if (!firstCall) throw new Error('expected executeChild call');
    const firstInput = firstCall[1].args[1] as SubagentWorkflowInput;
    // First call for this key: no browser to continue from yet (child
    // creates fresh), forced to survive past the child's own exit.
    expect(firstInput.browser).toBeUndefined();
    expect(firstInput.browserShutdown).toBe('keep-until-parent-close');

    nextStartChildResult = () => ({
      toolResponse: 'second',
      data: null,
      threadId: 'child-t-2',
      browserSessionId: 'br-jira-1',
    });

    await handler(
      {
        subagent: 'browser-agent',
        description: 'test',
        prompt: 'second',
        system: 'jira',
      },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    const secondCall = last(execMock.mock.calls);
    if (!secondCall) throw new Error('expected executeChild call');
    const secondInput = secondCall[1].args[1] as SubagentWorkflowInput;
    expect(secondInput.browser).toEqual({
      mode: 'continue',
      browserSessionId: 'br-jira-1',
    });
    expect(secondInput.browserShutdown).toBe('keep-until-parent-close');
  });

  it('continues the replacement when a child exits with a different browser session', async () => {
    const opsMock = makeMockBrowserOps();
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const config: SubagentConfig = {
      agentName: 'browser-agent',
      description: 'Uses a keyed browser',
      workflow: mockWorkflow(),
      paramsSchema: z.object({ system: z.string() }),
      browser: {
        source: 'own',
        init: 'once-per-key',
        key: (args) => args.system as string,
        shutdown: 'keep-until-parent-close',
        proxy: () => opsMock,
      },
    };

    const { handler, destroySubagentBrowsers } = createSubagentHandler([
      config,
    ]);
    const launch = async (browserSessionId: string, toolCallId: string) => {
      nextStartChildResult = () => ({
        toolResponse: 'ok',
        data: null,
        threadId: `child-${toolCallId}`,
        browserSessionId,
      });
      await handler(
        {
          subagent: 'browser-agent',
          description: 'test',
          prompt: 'go',
          system: 'jira',
        },
        { threadId: 't', toolCallId, toolName: 'named-tool' },
      );
      const call = last(execMock.mock.calls);
      if (!call) throw new Error('expected executeChild call');
      return call[1].args[1] as SubagentWorkflowInput;
    };

    await launch('br-jira-1', 'tc-1');
    // The provider reclaimed br-jira-1, so this child came back on a new one.
    await launch('br-jira-2', 'tc-2');
    const thirdInput = await launch('br-jira-2', 'tc-3');

    expect(thirdInput.browser).toEqual({
      mode: 'continue',
      browserSessionId: 'br-jira-2',
    });

    await destroySubagentBrowsers();
    expect(opsMock.destroyBrowser).toHaveBeenCalledExactlyOnceWith('br-jira-2');
  });

  it('keeps the replacement when an overlapping child returns on the old browser session', async () => {
    const opsMock = makeMockBrowserOps();
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const config: SubagentConfig = {
      agentName: 'browser-agent',
      description: 'Uses a keyed browser',
      workflow: mockWorkflow(),
      paramsSchema: z.object({ system: z.string() }),
      browser: {
        source: 'own',
        init: 'once-per-key',
        key: (args) => args.system as string,
        shutdown: 'keep-until-parent-close',
        proxy: () => opsMock,
      },
    };

    const { handler } = createSubagentHandler([config]);
    const result = (browserSessionId: string) => ({
      toolResponse: 'ok',
      data: null,
      threadId: 'child-t',
      browserSessionId,
    });
    const launch = (toolCallId: string) =>
      handler(
        {
          subagent: 'browser-agent',
          description: 'test',
          prompt: 'go',
          system: 'jira',
        },
        { threadId: 't', toolCallId, toolName: 'named-tool' },
      );

    nextStartChildResult = () => result('br-jira-1');
    await launch('tc-1');

    // While this child is still returning on br-jira-1, another replaces it.
    nextStartChildResult = async () => {
      nextStartChildResult = () => result('br-jira-2');
      await launch('tc-3');
      return result('br-jira-1');
    };
    await launch('tc-2');

    nextStartChildResult = () => result('br-jira-2');
    await launch('tc-4');
    const call = last(execMock.mock.calls);
    if (!call) throw new Error('expected executeChild call');
    expect((call[1].args[1] as SubagentWorkflowInput).browser).toEqual({
      mode: 'continue',
      browserSessionId: 'br-jira-2',
    });
  });

  it('creates separate browser sessions for different keys', async () => {
    const opsMock = makeMockBrowserOps();
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const config: SubagentConfig = {
      agentName: 'browser-agent',
      description: 'Uses a keyed browser',
      workflow: mockWorkflow(),
      paramsSchema: z.object({ system: z.string() }),
      browser: {
        source: 'own',
        init: 'once-per-key',
        key: (args) => args.system as string,
        shutdown: 'keep-until-parent-close',
        proxy: () => opsMock,
      },
    };

    const { handler } = createSubagentHandler([config]);
    const callsBefore = execMock.mock.calls.length;

    nextStartChildResult = () => ({
      toolResponse: 'jira-response',
      data: null,
      threadId: 'child-t-1',
      browserSessionId: 'br-jira',
    });
    await handler(
      {
        subagent: 'browser-agent',
        description: 'test',
        prompt: 'jira task',
        system: 'jira',
      },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    nextStartChildResult = () => ({
      toolResponse: 'github-response',
      data: null,
      threadId: 'child-t-2',
      browserSessionId: 'br-github',
    });
    await handler(
      {
        subagent: 'browser-agent',
        description: 'test',
        prompt: 'github task',
        system: 'github',
      },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    // Neither call should have been told to continue an existing session —
    // each key is brand new to this handler instance.
    const callsForThisTest = execMock.mock.calls.slice(callsBefore);
    expect(callsForThisTest).toHaveLength(2);
    for (const call of callsForThisTest) {
      const input = call[1].args[1] as SubagentWorkflowInput;
      expect(input.browser).toBeUndefined();
    }
  });

  it('destroys every held browser session at parent shutdown', async () => {
    const opsMock = makeMockBrowserOps();

    const config: SubagentConfig = {
      agentName: 'browser-agent',
      description: 'Uses a keyed browser',
      workflow: mockWorkflow(),
      paramsSchema: z.object({ system: z.string() }),
      browser: {
        source: 'own',
        init: 'once-per-key',
        key: (args) => args.system as string,
        shutdown: 'keep-until-parent-close',
        proxy: () => opsMock,
      },
    };

    const { handler, destroySubagentBrowsers } = createSubagentHandler([
      config,
    ]);

    nextStartChildResult = () => ({
      toolResponse: 'jira-response',
      data: null,
      threadId: 'child-t-1',
      browserSessionId: 'br-jira',
    });
    await handler(
      {
        subagent: 'browser-agent',
        description: 'test',
        prompt: 'jira task',
        system: 'jira',
      },
      { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    nextStartChildResult = () => ({
      toolResponse: 'github-response',
      data: null,
      threadId: 'child-t-2',
      browserSessionId: 'br-github',
    });
    await handler(
      {
        subagent: 'browser-agent',
        description: 'test',
        prompt: 'github task',
        system: 'github',
      },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    await destroySubagentBrowsers();

    expect(opsMock.destroyBrowser).toHaveBeenCalledWith('br-jira');
    expect(opsMock.destroyBrowser).toHaveBeenCalledWith('br-github');
    expect(opsMock.destroyBrowser).toHaveBeenCalledTimes(2);
  });

  it('does not strand concurrent waiters when the lazy browser creator fails', async () => {
    const opsMock = makeMockBrowserOps();
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const config: SubagentConfig = {
      agentName: 'browser-agent',
      description: 'Uses a keyed browser',
      workflow: mockWorkflow(),
      paramsSchema: z.object({ system: z.string() }),
      browser: {
        source: 'own',
        init: 'once-per-key',
        key: (args) => args.system as string,
        shutdown: 'keep-until-parent-close',
        proxy: () => opsMock,
      },
    };

    const { handler } = createSubagentHandler([config]);

    execMock.mockImplementationOnce(async () => {
      throw new Error('browser creation failed');
    });

    await expect(
      handler(
        {
          subagent: 'browser-agent',
          description: 'test',
          prompt: 'first',
          system: 'jira',
        },
        { threadId: 't', toolCallId: 'tc-1', toolName: 'named-tool' },
      ),
    ).rejects.toThrow('browser creation failed');

    // A second call for the same key must be able to claim the creator
    // role again (no stranded "creating" flag) and succeed.
    nextStartChildResult = () => ({
      toolResponse: 'ok',
      data: null,
      threadId: 'child-t-2',
      browserSessionId: 'br-jira-retry',
    });

    const result = await handler(
      {
        subagent: 'browser-agent',
        description: 'test',
        prompt: 'second',
        system: 'jira',
      },
      { threadId: 't', toolCallId: 'tc-2', toolName: 'named-tool' },
    );

    expect(result.toolResponse).toBe('ok');
    expect(result.browserSessionId).toBe('br-jira-retry');
  });
});

// ---------------------------------------------------------------------------
// buildSubagentRegistration
// ---------------------------------------------------------------------------

describe('buildSubagentRegistration', () => {
  it('returns null for empty array', () => {
    expect(buildSubagentRegistration([])).toBeNull();
  });

  it('disabled when all subagents are disabled', () => {
    const reg = buildSubagentRegistration([
      {
        agentName: 'off',
        description: 'Disabled',
        workflow: mockWorkflow(),
        enabled: false,
      },
    ]);

    if (!reg) throw new Error('expected a registration');
    const named = reg.toolRegistrations[0];
    if (!named) throw new Error('expected a named tool');
    expect((named.enabled as () => boolean)()).toBe(false);
  });

  it('includes hooks when subagents have hooks configured', () => {
    const hookSpy = vi.fn(async () => ({}));

    const reg = buildSubagentRegistration([
      {
        agentName: 'hooked',
        description: 'Has hooks',
        workflow: mockWorkflow(),
        hooks: {
          onPreExecution: hookSpy,
        },
      },
    ]);

    if (!reg) throw new Error('expected a registration');
    expect(reg.toolRegistrations[0]?.hooks).toBeDefined();
    expect(reg.toolRegistrations[0]?.hooks?.onPreToolUse).toBeDefined();
  });

  it('does not include hooks when no subagents have hooks', () => {
    const reg = buildSubagentRegistration([
      {
        agentName: 'plain',
        description: 'No hooks',
        workflow: mockWorkflow(),
      },
    ]);

    if (!reg) throw new Error('expected a registration');
    expect(reg.toolRegistrations[0]?.hooks).toBeUndefined();
  });

  it('returns one named tool per configured agent', () => {
    const result = buildSubagentRegistration([
      {
        agentName: 'researcher',
        description: 'Researches',
        workflow: mockWorkflow(),
      },
      {
        agentName: 'writer',
        description: 'Writes',
        workflow: mockWorkflow(),
      },
    ]);

    expect(result).not.toBeNull();
    if (!result) return;
    expect(result.toolRegistrations.map((t) => t.name)).toEqual([
      'researcher',
      'writer',
    ]);
  });

  it('routes named tools through the subagent handler', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const result = buildSubagentRegistration([
      {
        agentName: 'researcher',
        description: 'Researches',
        workflow: mockWorkflow(),
        paramsSchema: z.object({ topic: z.string() }),
      },
    ]);
    if (!result) throw new Error('expected a registration');
    const named = result.toolRegistrations[0];
    if (!named) throw new Error('expected a named tool');

    const callsBefore = execMock.mock.calls.length;
    await named.handler(
      { description: 'd', prompt: 'from-named', topic: 'y' },
      { threadId: 't', toolCallId: 'tc', toolName: 'researcher' },
    );

    const callsForThisTest = execMock.mock.calls.slice(callsBefore);
    expect(callsForThisTest).toHaveLength(1);
    expect(callsForThisTest[0]?.[1].args[0]).toBe('from-named');
    const namedInput = callsForThisTest[0]?.[1]
      .args[1] as SubagentWorkflowInput;
    expect(namedInput.params).toEqual({ topic: 'y' });
  });

  it('forwards undefined prompt from the optional-prompt tool', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    const execMock = executeChild as ReturnType<typeof vi.fn>;

    const result = buildSubagentRegistration([
      {
        agentName: 'param-only',
        description: 'Runs from params',
        workflow: mockWorkflow(),
        requirePrompt: false,
      },
    ]);
    if (!result) throw new Error('expected a registration');
    const named = result.toolRegistrations[0];
    if (!named) throw new Error('expected a named tool');

    const schema =
      typeof named.schema === 'function' ? named.schema() : named.schema;
    const parsed = schema.safeParse({ description: 'd' });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect((parsed.data as { prompt?: string }).prompt).toBeUndefined();
    }

    await named.handler(
      { description: 'd' },
      { threadId: 't', toolCallId: 'tc', toolName: 'param-only' },
    );
    const lastCall = last(execMock.mock.calls);
    expect(lastCall?.[1].args[0]).toBeUndefined();
  });

  it('disables named tools when the agent is disabled', () => {
    let flag = true;
    const result = buildSubagentRegistration([
      {
        agentName: 'toggle',
        description: 'Toggleable',
        workflow: mockWorkflow(),
        enabled: () => flag,
      },
    ]);
    if (!result) throw new Error('expected a registration');
    const named = result.toolRegistrations[0];
    if (!named) throw new Error('expected a named tool');

    expect((named.enabled as () => boolean)()).toBe(true);
    flag = false;
    expect((named.enabled as () => boolean)()).toBe(false);
  });

  it('drops maxDepth-filtered agents from the named tools', () => {
    const result = buildSubagentRegistration(
      [
        {
          agentName: 'deep',
          description: 'Deep',
          workflow: mockWorkflow(),
          maxDepth: 1,
        },
        {
          agentName: 'plain',
          description: 'Plain',
          workflow: mockWorkflow(),
        },
      ],
      { forkDepths: { deep: 1 } },
    );

    expect(result).not.toBeNull();
    if (!result) return;
    expect(result.toolRegistrations.map((t) => t.name)).toEqual(['plain']);
  });

  it('throws when two agents share an agentName', () => {
    expect(() =>
      buildSubagentRegistration([
        {
          agentName: 'dup',
          description: 'first',
          workflow: mockWorkflow(),
        },
        {
          agentName: 'dup',
          description: 'second',
          workflow: mockWorkflow(),
        },
      ]),
    ).toThrow('must have a unique name');
  });

  it('injects subagent into named-tool hook args', async () => {
    const seen: unknown[] = [];
    const result = buildSubagentRegistration([
      {
        agentName: 'researcher',
        description: 'Researches',
        workflow: mockWorkflow(),
        hooks: {
          onPreExecution: (ctx) => {
            seen.push(ctx.args);
            return {};
          },
        },
      },
    ]);
    if (!result) throw new Error('expected a registration');
    const named = result.toolRegistrations[0];
    if (!named?.hooks?.onPreToolUse) {
      throw new Error('expected named-tool pre hook');
    }

    await named.hooks.onPreToolUse({
      args: { description: 'd', prompt: 'p' },
      threadId: 't',
      turn: 1,
    });

    expect(seen).toEqual([
      { description: 'd', prompt: 'p', subagent: 'researcher' },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Subagent hook lanes — which callback a child failure reaches
// ---------------------------------------------------------------------------

describe('subagent post-execution hooks', () => {
  interface LaneSpy {
    postExecution: unknown[];
    executionFailure: string[];
  }

  async function runSubagentCall(): Promise<LaneSpy> {
    const spy: LaneSpy = { postExecution: [], executionFailure: [] };

    const reg = buildSubagentRegistration([
      {
        agentName: 'child',
        description: 'A child agent',
        workflow: mockWorkflow('childWorkflow'),
        hooks: {
          onPostExecutionSuccess: ({ result }) => {
            spy.postExecution.push(result);
          },
          onExecutionFailure: ({ error }) => {
            spy.executionFailure.push(error.message);
            return {};
          },
        },
      },
    ]);
    if (!reg) throw new Error('expected a registration');

    const appendToolResult = Object.assign(async () => undefined, {
      executeWithOptions: async () => undefined,
    }) as unknown as AppendToolResultFn;

    const router = createToolRouter({
      tools: {},
      threadId: 'parent-thread',
      appendToolResult,
      parallel: false,
      plugins: reg.toolRegistrations,
    });

    await router.processToolCalls(
      [
        {
          id: 'tc-1',
          name: 'child',
          args: {
            description: 'do the thing',
            prompt: 'do the thing',
          },
        },
      ] as never,
      { turn: 1 },
    );

    return spy;
  }

  it('sends a terminally failed child to onExecutionFailure only', async () => {
    nextStartChildResult = () => {
      throw new Error('child died');
    };

    const spy = await runSubagentCall();

    expect(spy.postExecution).toEqual([]);
    expect(spy.executionFailure).toEqual(['child died']);
  });

  it('still runs onPostExecutionSuccess for a child that returns status FAILED', async () => {
    // An agent may report a failure this way: a normal return that
    // carries the data the parent needs, with a FAILED status alongside.
    nextStartChildResult = () => ({
      toolResponse: 'could not access the system',
      data: { authRequired: { systemId: 'some-system' } },
      threadId: 'child-thread-1',
      status: 'FAILED' as const,
    });

    const spy = await runSubagentCall();

    expect(spy.postExecution).toEqual([
      { authRequired: { systemId: 'some-system' } },
    ]);
    expect(spy.executionFailure).toEqual([]);
  });

  it('runs onPostExecutionSuccess with null when the child returns no response', async () => {
    nextStartChildResult = () => ({
      toolResponse: undefined,
      data: null,
      threadId: 'child-thread-1',
    });

    const spy = await runSubagentCall();

    expect(spy.postExecution).toEqual([null]);
    expect(spy.executionFailure).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// subagent stateUpdate derivation
// ---------------------------------------------------------------------------

describe('subagent stateUpdate derivation', () => {
  it('merges a registration-site derivation with the child’s own stateUpdate', async () => {
    nextStartChildResult = () => ({
      toolResponse: 'ok',
      data: { queue: 'discovered-queue' },
      threadId: 'child-thread-1',
      // A child can report a key of its own (e.g. a discovered resource) —
      // this must survive alongside whatever the parent derives below.
      stateUpdate: { spreadsheetQueue: 'discovered-queue', shared: 'child' },
    });

    const reg = buildSubagentRegistration([
      {
        agentName: 'child',
        description: 'A child agent',
        workflow: mockWorkflow('childWorkflow'),
        resultSchema: z.object({ queue: z.string() }).nullable(),
        // Maps the child's own result shape into the parent's state shape —
        // the reason this derivation can't live in the child itself. `result`
        // is typed against `buildSubagentRegistration`'s non-generic
        // `SubagentConfig[]` parameter here (unlike `defineSubagent`, it
        // can't infer `TResult` per array element), so narrow it by hand.
        stateUpdate: ({ result }) => {
          const typed = result as { queue: string } | null;
          return {
            extractedValues: typed ? [{ valueId: typed.queue }] : [],
            shared: 'derivation',
          };
        },
      },
    ]);
    if (!reg) throw new Error('expected a registration');

    const applyStateUpdate = vi.fn();
    const appendToolResult = Object.assign(async () => undefined, {
      executeWithOptions: async () => undefined,
    }) as unknown as AppendToolResultFn;

    const router = createToolRouter({
      tools: {},
      threadId: 'parent-thread',
      appendToolResult,
      parallel: false,
      plugins: reg.toolRegistrations,
      applyStateUpdate,
    });

    await router.processToolCalls(
      [
        {
          id: 'tc-1',
          name: 'child',
          args: {
            description: 'do the thing',
            prompt: 'do the thing',
          },
        },
      ] as never,
      { turn: 1 },
    );

    // Derivation wins on the shared key; the child's own key survives
    // alongside it.
    expect(applyStateUpdate).toHaveBeenCalledWith({
      spreadsheetQueue: 'discovered-queue',
      extractedValues: [{ valueId: 'discovered-queue' }],
      shared: 'derivation',
    });
  });

  it('does not run the derivation for a terminally failed child', async () => {
    const stateUpdate = vi.fn(() => ({ shouldNotApply: true }));
    nextStartChildResult = () => {
      throw new Error('child died');
    };

    const reg = buildSubagentRegistration([
      {
        agentName: 'child',
        description: 'A child agent',
        workflow: mockWorkflow('childWorkflow'),
        stateUpdate,
      },
    ]);
    if (!reg) throw new Error('expected a registration');

    const applyStateUpdate = vi.fn();
    const appendToolResult = Object.assign(async () => undefined, {
      executeWithOptions: async () => undefined,
    }) as unknown as AppendToolResultFn;

    const router = createToolRouter({
      tools: {},
      threadId: 'parent-thread',
      appendToolResult,
      parallel: false,
      plugins: reg.toolRegistrations,
      applyStateUpdate,
    });

    await router.processToolCalls(
      [
        {
          id: 'tc-1',
          name: 'child',
          args: {
            description: 'do the thing',
            prompt: 'do the thing',
          },
        },
      ] as never,
      { turn: 1 },
    );

    expect(stateUpdate).not.toHaveBeenCalled();
    expect(applyStateUpdate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// defineSubagent
// ---------------------------------------------------------------------------

describe('defineSubagent', () => {
  const makeDef = (name: string) =>
    defineSubagentWorkflow(
      { name, description: `${name} agent` },
      async () => ({ toolResponse: 'ok', data: null, threadId: 't' }),
    );

  it('carries requirePrompt from the definition and allows registration override', () => {
    const optionalPromptDef = defineSubagentWorkflow(
      {
        name: 'OptionalPrompt',
        description: 'prompt not required',
        requirePrompt: false,
      },
      async () => ({ toolResponse: 'ok', data: null, threadId: 't' }),
    );
    expect(optionalPromptDef.requirePrompt).toBe(false);

    const fromDef = defineSubagent(optionalPromptDef, {});
    expect(fromDef.requirePrompt).toBe(false);

    const overridden = defineSubagent(optionalPromptDef, {
      requirePrompt: true,
    });
    expect(overridden.requirePrompt).toBe(true);

    const registrationOnly = defineSubagent(makeDef('reg'), {
      requirePrompt: false,
    });
    expect(registrationOnly.requirePrompt).toBe(false);
  });

  it('enabled function works through buildSubagentRegistration', () => {
    let flag = true;
    const config = defineSubagent(makeDef('dynamic'), {
      enabled: () => flag,
    });

    const reg = buildSubagentRegistration([config]);
    if (!reg) throw new Error('expected a registration');
    const named = reg.toolRegistrations[0];
    if (!named) throw new Error('expected a named tool');
    expect((named.enabled as () => boolean)()).toBe(true);

    flag = false;
    expect((named.enabled as () => boolean)()).toBe(false);
  });

  it('passes sandbox none through to config', () => {
    const config = defineSubagent(makeDef('no-sb'), {
      sandbox: 'none',
    });

    expect(config.sandbox).toBe('none');
  });

  it('defaults sandbox to undefined (none behavior)', () => {
    const config = defineSubagent(makeDef('default-sb'));

    expect(config.sandbox).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// defineSubagentWorkflow
// ---------------------------------------------------------------------------

describe('defineSubagentWorkflow', () => {
  it('infers prompt as string | undefined when requirePrompt is false', () => {
    defineSubagentWorkflow(
      { name: 'opt', description: 'optional prompt', requirePrompt: false },
      async (prompt) => {
        expectTypeOf(prompt).toEqualTypeOf<string | undefined>();
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );
    defineSubagentWorkflow(
      { name: 'req', description: 'required prompt' },
      async (prompt) => {
        expectTypeOf(prompt).toEqualTypeOf<string>();
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );
  });

  it('types sessionInput.params from the declared paramsSchema', () => {
    defineSubagentWorkflow(
      {
        name: 'typed-params',
        description: 'declares params',
        paramsSchema: z.object({ filePath: z.string() }),
      },
      async (_prompt, sessionInput) => {
        expectTypeOf(sessionInput.params).toEqualTypeOf<{ filePath: string }>();
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    defineSubagentWorkflow(
      { name: 'no-params', description: 'declares none' },
      async (_prompt, sessionInput) => {
        expectTypeOf(sessionInput.params).toEqualTypeOf<
          Record<string, unknown> | undefined
        >();
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );
  });

  it('validates params against the declared schema before the body runs', async () => {
    let ran = false;
    const workflow = defineSubagentWorkflow(
      {
        name: 'typed-params',
        description: 'declares params',
        paramsSchema: z.object({ filePaths: z.array(z.string()).min(1) }),
      },
      async (_prompt, sessionInput) => {
        ran = true;
        expect(sessionInput.params.filePaths).toEqual(['/a.xlsx']);
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    await workflow('go', { params: { filePaths: ['/a.xlsx'] } });
    expect(ran).toBe(true);
  });

  it('fails a child spawned without the params its schema requires', async () => {
    const workflow = defineSubagentWorkflow(
      {
        name: 'typed-params',
        description: 'declares params',
        paramsSchema: z.object({ filePath: z.string() }),
      },
      async () => ({ toolResponse: 'ok', data: null, threadId: 't' }),
    );

    await expect(workflow('go', {})).rejects.toThrow(
      /Subagent "typed-params" received invalid params/,
    );
  });

  it('keeps named-tool fields on SubagentArgsFor so SubagentArgs hooks still assign', () => {
    const _params = z.object({ system: z.string() });
    type WithParams = SubagentArgsFor<typeof _params, true>;
    expectTypeOf<WithParams>().toMatchTypeOf<SubagentArgs>();
    expectTypeOf<WithParams['prompt']>().toEqualTypeOf<string>();
    expectTypeOf<WithParams['system']>().toEqualTypeOf<string>();

    type OptionalPrompt = SubagentArgsFor<undefined, false>;
    expectTypeOf<OptionalPrompt['prompt']>().toEqualTypeOf<
      string | undefined
    >();

    const hook = (_ctx: { args: SubagentArgs }): void => undefined;
    const assigned: (ctx: {
      args: WithParams;
      threadId: string;
      turn: number;
    }) => void = hook;
    expectTypeOf(assigned).toBeFunction();
  });

  it('normalizes a running child to a failed terminal outcome', async () => {
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async () => ({
        toolResponse: 'partial findings',
        data: null,
        status: 'RUNNING',
      }),
    );
    const result = await workflow('go', {});
    expect(result.status).toBe('FAILED');
  });

  it('maps a null Temporal prompt to undefined when requirePrompt is false', async () => {
    let captured: string | undefined = 'sentinel';
    const workflow = defineSubagentWorkflow(
      { name: 'opt', description: 'optional prompt', requirePrompt: false },
      async (prompt) => {
        captured = prompt;
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    await workflow(null as unknown as string, {});
    expect(captured).toBeUndefined();

    await workflow('keep me', {});
    expect(captured).toBe('keep me');
  });

  it('maps sandbox inherit', async () => {
    let capturedSession: SubagentSessionInput | undefined;
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        capturedSession = sessionInput;
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    await workflow('go', { sandbox: { mode: 'inherit', sandboxId: 'sb-123' } });
    expect(capturedSession).toEqual({
      agentName: 'test',
      sandboxShutdown: 'destroy',
      sandbox: { mode: 'inherit', sandboxId: 'sb-123' },
      onBrowserReady: expect.any(Function),
      onSandboxReady: expect.any(Function),
      onSessionExit: expect.any(Function),
      reportBrowserSession: expect.any(Function),
      reportTask: expect.any(Function),
    });
  });

  it('maps thread fork and sandbox fork together', async () => {
    let capturedSession: SubagentSessionInput | undefined;
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        capturedSession = sessionInput;
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    await workflow('go', {
      thread: { mode: 'fork', threadId: 'prev-t' },
      sandbox: { mode: 'fork', sandboxId: 'prev-sb' },
    });
    expect(capturedSession).toEqual({
      agentName: 'test',
      sandboxShutdown: 'destroy',
      thread: { mode: 'fork', threadId: 'prev-t' },
      sandbox: { mode: 'fork', sandboxId: 'prev-sb' },
      onBrowserReady: expect.any(Function),
      onSandboxReady: expect.any(Function),
      onSessionExit: expect.any(Function),
      reportBrowserSession: expect.any(Function),
      reportTask: expect.any(Function),
    });
  });

  it('passes context as optional third argument', async () => {
    let capturedContext: Record<string, unknown> | undefined;
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, _sessionInput, context) => {
        capturedContext = context;
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    await workflow('go', {}, { key: 'val' });

    expect(capturedContext).toEqual({ key: 'val' });
  });

  it('attaches metadata to the returned workflow function', () => {
    const schema = z.object({ findings: z.string() });
    const workflow = defineSubagentWorkflow(
      {
        name: 'researcher',
        description: 'Researches topics',
        resultSchema: schema,
      },
      async () => ({ toolResponse: 'ok', data: null, threadId: 't' }),
    );

    expect(workflow.agentName).toBe('researcher');
    expect(workflow.description).toBe('Researches topics');
    expect(workflow.resultSchema).toBe(schema);
  });

  it('passes empty workflowInput fields as empty sessionInput', async () => {
    let capturedSession: SubagentSessionInput | undefined;
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        capturedSession = sessionInput;
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    await workflow('go', {});
    expect(capturedSession).toEqual({
      agentName: 'test',
      sandboxShutdown: 'destroy',
      onBrowserReady: expect.any(Function),
      onSandboxReady: expect.any(Function),
      onSessionExit: expect.any(Function),
      reportBrowserSession: expect.any(Function),
      reportTask: expect.any(Function),
    });
  });

  it('uses keep-until-parent-close from workflowInput override in sessionInput', async () => {
    let capturedSession: SubagentSessionInput | undefined;
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        capturedSession = sessionInput;
        return {
          toolResponse: 'ok',
          data: null,
          threadId: 't',
          sandboxId: 'sb-1',
        };
      },
    );

    await workflow('go', { sandboxShutdown: 'keep-until-parent-close' });

    expect(capturedSession?.sandboxShutdown).toBe('keep-until-parent-close');
  });

  // -------------------------------------------------------------------------
  // Auto-forwarding of session outputs + signal payload
  // -------------------------------------------------------------------------

  it('auto-forwards baseSnapshot captured via onSandboxReady', async () => {
    const baseSnapshot = {
      sandboxId: 'sb-1',
      providerId: 'test',
      data: { tag: 'base' },
      createdAt: new Date().toISOString(),
    };
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        sessionInput.onSandboxReady?.({ sandboxId: 'sb-1', baseSnapshot });
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    const result = await workflow('go', {});
    expect(result.baseSnapshot).toEqual(baseSnapshot);
  });

  it('auto-forwards sandboxId and snapshot captured via onSessionExit', async () => {
    const snapshot = {
      sandboxId: 'sb-1',
      providerId: 'test',
      data: { tag: 'exit' },
      createdAt: new Date().toISOString(),
    };
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        sessionInput.onSessionExit?.({
          ...EXECUTION,
          sandboxId: 'sb-1',
          snapshot,
          threadId: 't',
          threadMode: 'new',
          status: 'COMPLETED',
          usage: {
            totalInputTokens: 0,
            totalOutputTokens: 0,
            totalCachedWriteTokens: 0,
            totalCachedWrite1hTokens: 0,
            totalCachedReadTokens: 0,
            totalReasonTokens: 0,
            turns: 0,
            byModel: {},
            ownByModel: {},
          },
        });
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    const result = await workflow('go', {});
    expect(result.sandboxId).toBe('sb-1');
    expect(result.snapshot).toEqual(snapshot);
  });

  it('fn-explicit sandbox outputs win over captured session outputs', async () => {
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        sessionInput.onSessionExit?.({
          ...EXECUTION,
          sandboxId: 'session-sb',
          snapshot: {
            sandboxId: 'session-sb',
            providerId: 'test',
            data: { tag: 'session' },
            createdAt: new Date().toISOString(),
          },
          threadId: 't',
          threadMode: 'new',
          status: 'COMPLETED',
          usage: {
            totalInputTokens: 0,
            totalOutputTokens: 0,
            totalCachedWriteTokens: 0,
            totalCachedWrite1hTokens: 0,
            totalCachedReadTokens: 0,
            totalReasonTokens: 0,
            turns: 0,
            byModel: {},
            ownByModel: {},
          },
        });
        return {
          toolResponse: 'ok',
          data: null,
          threadId: 't',
          sandboxId: 'explicit-sb',
          snapshot: {
            sandboxId: 'explicit-sb',
            providerId: 'test',
            data: { tag: 'explicit' },
            createdAt: new Date().toISOString(),
          },
        };
      },
    );

    const result = await workflow('go', {});
    expect(result.sandboxId).toBe('explicit-sb');
    expect(
      (result.snapshot as { data: { tag: string } } | undefined)?.data,
    ).toEqual({ tag: 'explicit' });
  });

  it('signals parent with baseSnapshot via childSandboxReadySignal', async () => {
    const { getExternalWorkflowHandle } = await import('@temporalio/workflow');
    const ghMock = getExternalWorkflowHandle as ReturnType<typeof vi.fn>;
    const baseSnapshot = {
      sandboxId: 'sb-1',
      providerId: 'test',
      data: { tag: 'base' },
      createdAt: new Date().toISOString(),
    };

    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        sessionInput.onSandboxReady?.({ sandboxId: 'sb-1', baseSnapshot });
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    await workflow('go', {});

    const handle = last(ghMock.mock.results)?.value as {
      signal: ReturnType<typeof vi.fn>;
    };
    expect(handle.signal).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'childSandboxReady' }),
      expect.objectContaining({
        childWorkflowId: 'child-wf-1',
        sandboxId: 'sb-1',
        baseSnapshot,
      }),
    );
  });

  it('signals the parent of its first model response only when the parent waits for it', async () => {
    const { getExternalWorkflowHandle } = await import('@temporalio/workflow');
    const ghMock = getExternalWorkflowHandle as ReturnType<typeof vi.fn>;
    const signal = vi.fn().mockResolvedValue(undefined);
    ghMock.mockReturnValueOnce({ signal });
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        sessionInput.onFirstModelResponse?.();
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    await workflow('go', { promptCacheLead: true });

    expect(signal).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'childFirstModelResponse' }),
      { childWorkflowId: 'child-wf-1' },
    );

    const quiet = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        expect(sessionInput.onFirstModelResponse).toBeUndefined();
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );
    await quiet('go', {});
  });

  it('omits baseSnapshot from signal when session did not capture one', async () => {
    const { getExternalWorkflowHandle } = await import('@temporalio/workflow');
    const ghMock = getExternalWorkflowHandle as ReturnType<typeof vi.fn>;

    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        sessionInput.onSandboxReady?.({ sandboxId: 'sb-1' });
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    await workflow('go', {});

    const handle = last(ghMock.mock.results)?.value as {
      signal: ReturnType<typeof vi.fn>;
    };
    const payload = last(handle.signal.mock.calls)?.[1] as {
      childWorkflowId: string;
      sandboxId: string;
      baseSnapshot?: unknown;
    };
    expect(payload).toEqual({
      childWorkflowId: 'child-wf-1',
      sandboxId: 'sb-1',
    });
    expect(payload.baseSnapshot).toBeUndefined();
  });

  it('skips the signal when the sandbox is reused (continue mode)', async () => {
    const { getExternalWorkflowHandle } = await import('@temporalio/workflow');
    const ghMock = getExternalWorkflowHandle as ReturnType<typeof vi.fn>;

    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        sessionInput.onSandboxReady?.({ sandboxId: 'sb-1' });
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    await workflow('go', {
      sandbox: { mode: 'continue', sandboxId: 'sb-1' },
    });

    const handle = last(ghMock.mock.results)?.value as {
      signal: ReturnType<typeof vi.fn>;
    };
    expect(handle.signal).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// agentStatus search attribute
//
// Temporal never inherits `agentStatus` from a parent, so a subagent that
// doesn't upsert it is missing from every `agentStatus = ...` visibility query
// — which reads as healthy. The factory emits for all of them so an individual
// workflow can't silently omit it.
// ---------------------------------------------------------------------------

describe('defineSubagentWorkflow agentStatus search attribute', () => {
  it('forwards a turn-limit outcome and partial data, and records the failed run', async () => {
    const runs: AgentRunFacts[] = [];
    const workflow = defineSubagentWorkflow(
      {
        name: 'test',
        description: 'test agent',
        onRunComplete: async (run) => void runs.push(run),
      },
      async (_prompt, sessionInput) => {
        sessionInput.onSessionExit?.({
          ...EXECUTION,
          threadId: 'partial-thread',
          threadMode: 'new',
          status: 'FAILED',
          exitReason: 'max_turns',
          usage: {
            totalInputTokens: 1,
            totalOutputTokens: 2,
            totalCachedWriteTokens: 0,
            totalCachedWrite1hTokens: 0,
            totalCachedReadTokens: 0,
            totalReasonTokens: 0,
            turns: 3,
            byModel: {},
            ownByModel: {},
          },
        });
        return { toolResponse: 'partial findings', data: null };
      },
    );

    expect(await workflow('go', {})).toMatchObject({
      toolResponse: 'partial findings',
      threadId: 'partial-thread',
      status: 'FAILED',
      exitReason: 'max_turns',
      usage: { inputTokens: 1, outputTokens: 2 },
    });
    expect(runs).toEqual([
      expect.objectContaining({
        status: 'FAILED',
        exitReason: 'max_turns',
        usage: expect.objectContaining({ turns: 3 }),
      }),
    ]);
  });
  async function emittedStatuses(): Promise<string[][]> {
    const { upsertSearchAttributes } = await import('@temporalio/workflow');
    return (upsertSearchAttributes as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => (call[0] as { agentStatus: string[] }).agentStatus,
    );
  }

  beforeEach(async () => {
    const { upsertSearchAttributes } = await import('@temporalio/workflow');
    (upsertSearchAttributes as ReturnType<typeof vi.fn>).mockClear();
  });

  it('publishes the session status on the normal path', async () => {
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        sessionInput.onSessionExit?.({
          ...EXECUTION,
          threadId: 't',
          threadMode: 'new',
          status: 'COMPLETED',
          usage: {
            totalInputTokens: 0,
            totalOutputTokens: 0,
            totalCachedWriteTokens: 0,
            totalCachedWrite1hTokens: 0,
            totalCachedReadTokens: 0,
            totalReasonTokens: 0,
            turns: 0,
            byModel: {},
            ownByModel: {},
          },
        });
        return { toolResponse: 'ok', data: null };
      },
    );

    await workflow('go', {});

    expect(await emittedStatuses()).toEqual([['COMPLETED']]);
  });

  it('publishes FAILED when the fn explicitly reports it despite a completed session', async () => {
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        sessionInput.onSessionExit?.({
          ...EXECUTION,
          threadId: 't',
          threadMode: 'new',
          status: 'COMPLETED',
          usage: {
            totalInputTokens: 0,
            totalOutputTokens: 0,
            totalCachedWriteTokens: 0,
            totalCachedWrite1hTokens: 0,
            totalCachedReadTokens: 0,
            totalReasonTokens: 0,
            turns: 0,
            byModel: {},
            ownByModel: {},
          },
        });
        return {
          toolResponse: 'produced nothing',
          data: null,
          status: 'FAILED' as const,
        };
      },
    );

    const result = await workflow('go', {});

    expect(result.status).toBe('FAILED');
    expect(await emittedStatuses()).toEqual([['FAILED']]);
  });

  it('publishes FAILED when the session never left RUNNING (e.g. max turns)', async () => {
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async (_prompt, sessionInput) => {
        sessionInput.onSessionExit?.({
          ...EXECUTION,
          threadId: 't',
          threadMode: 'new',
          status: 'RUNNING',
          usage: {
            totalInputTokens: 0,
            totalOutputTokens: 0,
            totalCachedWriteTokens: 0,
            totalCachedWrite1hTokens: 0,
            totalCachedReadTokens: 0,
            totalReasonTokens: 0,
            turns: 50,
            byModel: {},
            ownByModel: {},
          },
        });
        return { toolResponse: 'ran out of turns', data: null };
      },
    );

    await workflow('go', {});

    expect(await emittedStatuses()).toEqual([['FAILED']]);
  });

  it('publishes FAILED when the fn returns before any session ran', async () => {
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async () => ({ toolResponse: 'no file to work on', data: null }),
    );

    await workflow('go', {});

    expect(await emittedStatuses()).toEqual([['FAILED']]);
  });

  it('reports the same resolved status to onRunComplete as it publishes', async () => {
    const runs: AgentRunFacts[] = [];
    const workflow = defineSubagentWorkflow(
      {
        name: 'test',
        description: 'test agent',
        onRunComplete: async (run) => void runs.push(run),
      },
      async (_prompt, sessionInput) => {
        sessionInput.onSessionExit?.({
          ...EXECUTION,
          threadId: 't',
          threadMode: 'fork',
          sourceThreadId: 't-parent',
          status: 'COMPLETED',
          usage: {
            totalInputTokens: 1,
            totalOutputTokens: 2,
            totalCachedWriteTokens: 0,
            totalCachedWrite1hTokens: 0,
            totalCachedReadTokens: 0,
            totalReasonTokens: 0,
            turns: 3,
            byModel: {},
            ownByModel: {},
          },
        });
        return {
          toolResponse: 'produced nothing',
          data: null,
          status: 'FAILED' as const,
        };
      },
    );

    await workflow('go', {});

    expect(await emittedStatuses()).toEqual([['FAILED']]);
    expect(runs).toEqual([
      {
        ...EXECUTION,
        threadId: 't',
        threadMode: 'fork',
        sourceThreadId: 't-parent',
        status: 'FAILED',
        usage: {
          inputTokens: 1,
          outputTokens: 2,
          cachedWriteTokens: 0,
          cachedWrite1hTokens: 0,
          cachedReadTokens: 0,
          reasonTokens: 0,
          byModel: {},
          ownByModel: {},
          turns: 3,
        },
      },
    ]);
  });

  it('does not report a run when the fn returned before any session ran', async () => {
    const onRunComplete = vi.fn(async () => undefined);
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent', onRunComplete },
      async () => ({ toolResponse: 'no file to work on', data: null }),
    );

    await workflow('go', {});

    expect(onRunComplete).not.toHaveBeenCalled();
  });

  it('publishes FAILED before a thrown error propagates', async () => {
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async () => {
        throw new Error('activity blew up');
      },
    );

    await expect(workflow('go', {})).rejects.toThrow('activity blew up');
    expect(await emittedStatuses()).toEqual([['FAILED']]);
  });

  it('publishes CANCELLED for a cancelled child, including a wrapped cancellation', async () => {
    const { CancelledFailure } = await import('@temporalio/workflow');
    const workflow = defineSubagentWorkflow(
      { name: 'test', description: 'test agent' },
      async () => {
        // The session wraps whatever it catches, so cancellation reaches the
        // factory nested inside another failure.
        const wrapped = new Error('session failed');
        (wrapped as { cause?: unknown }).cause = new CancelledFailure(
          'cancelled',
        );
        throw wrapped;
      },
    );

    await expect(workflow('go', {})).rejects.toThrow('session failed');
    expect(await emittedStatuses()).toEqual([['CANCELLED']]);
  });
});

describe('background subagents', () => {
  const backgroundAgent: SubagentConfig = {
    agentName: 'researcher',
    description: 'Researches things',
    workflow: mockWorkflow('researcherWorkflow'),
  };

  const ctx = {
    threadId: 'parent-thread',
    toolCallId: 'tc-1',
    toolName: 'Subagent',
    turn: 3,
  };

  it('returns a task id without waiting for the child', async () => {
    const { handler, backgroundSubagents } = createSubagentHandler([
      backgroundAgent,
    ]);

    const result = await handler(
      {
        subagent: 'researcher',
        description: 'look up pricing',
        prompt: 'go',
        background: true,
      },
      ctx,
    );

    // Resolved while the child is still running — that is the whole point.
    expect(backgroundSubagents.hasPending()).toBe(true);
    expect(result.data).toBeNull();
    const taskId = (result.metadata as { taskId: string }).taskId;
    expect(taskId).toMatch(/^researcher-/);
    expect(result.toolResponse).toContain(taskId);
    expect(result.metadata).toMatchObject({ background: true });

    await settleBackgroundChild(taskId, {
      toolResponse: 'pricing is $10',
      data: { price: 10 },
      threadId: 'child-thread-1',
    });

    expect(backgroundSubagents.hasPending()).toBe(false);
    const [entry] = backgroundSubagents.takeUnreported();
    expect(entry?.taskId).toBe(taskId);
    expect(entry?.status).toBe('completed');
    expect(entry?.toolResponse).toBe('pricing is $10');
  });

  it('uses startChild, not executeChild, for a background launch', async () => {
    const { handler } = createSubagentHandler([backgroundAgent]);
    const { executeChild, startChild } = await import('@temporalio/workflow');
    vi.mocked(executeChild).mockClear();
    vi.mocked(startChild).mockClear();

    await handler(
      {
        subagent: 'researcher',
        description: 'd',
        prompt: 'go',
        background: true,
      },
      ctx,
    );

    expect(startChild).toHaveBeenCalledTimes(1);
    expect(executeChild).not.toHaveBeenCalled();
  });

  it('reports a failed child inline and runs onExecutionFailure with the launch turn', async () => {
    const failures: { message: string; turn: number; background: unknown }[] =
      [];
    const { handler, backgroundSubagents } = createSubagentHandler([
      {
        ...backgroundAgent,
        hooks: {
          onExecutionFailure: ({ error, turn, args }) => {
            failures.push({
              message: error.message,
              turn,
              background: (args as { background?: boolean }).background,
            });
            return { fallbackContent: 'partial notes' };
          },
        },
      },
    ]);
    const launched = await handler(
      {
        subagent: 'researcher',
        description: 'd',
        prompt: 'go',
        background: true,
      },
      ctx,
    );
    await failBackgroundChild(
      (launched.metadata as { taskId: string }).taskId,
      new Error('child died'),
    );

    expect(failures).toEqual([
      { message: 'child died', turn: 3, background: true },
    ]);
    const [entry] = backgroundSubagents.takeUnreported();
    expect(entry?.status).toBe('failed');
    expect(entry?.error).toBe('child died');
    expect(entry?.toolResponse).toBe('partial notes');
  });

  it('reports returned exhaustion through waits while preserving partial data and result hooks', async () => {
    const completed = vi.fn();
    const failed = vi.fn();
    const { handler, backgroundSubagents } = createSubagentHandler([
      {
        ...backgroundAgent,
        thread: 'continue',
        hooks: {
          onPostExecutionSuccess: completed,
          onExecutionFailure: failed,
        },
      },
    ]);
    const launch = await handler(
      {
        subagent: 'researcher',
        description: 'd',
        prompt: 'go',
        background: true,
      },
      ctx,
    );
    const taskId = (launch.metadata as { taskId: string }).taskId;
    await settleBackgroundChild(taskId, {
      toolResponse: 'partial findings',
      data: { finding: 'useful' },
      threadId: 'partial-thread',
      status: 'FAILED',
      exitReason: 'max_turns',
      usage: { inputTokens: 7, outputTokens: 3 },
    });

    const result = await createSubagentWaitHandler(backgroundSubagents)({
      taskIds: [taskId],
    });
    expect(result.data).toEqual([
      expect.objectContaining({
        status: 'failed',
        agentStatus: 'FAILED',
        exitReason: 'max_turns',
        data: { finding: 'useful' },
      }),
    ]);
    expect(result.toolResponse).toContain('exit reason: max_turns');
    expect(result.toolResponse).toContain('partial findings');
    expect(result.toolResponse).toContain('Thread ID: partial-thread');
    expect(completed).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledWith(
      expect.objectContaining({ result: { finding: 'useful' } }),
    );
    expect(failed).not.toHaveBeenCalled();
  });

  it('runs onPostExecutionSuccess when the child finishes, not at launch', async () => {
    const calls: { result: unknown; turn: number }[] = [];
    const { handler } = createSubagentHandler([
      {
        ...backgroundAgent,
        hooks: {
          onPostExecutionSuccess: ({ result, turn }) => {
            calls.push({ result, turn });
          },
        },
      },
    ]);
    const launched = await handler(
      {
        subagent: 'researcher',
        description: 'd',
        prompt: 'go',
        background: true,
      },
      ctx,
    );
    expect(calls).toEqual([]);

    await settleBackgroundChild(
      (launched.metadata as { taskId: string }).taskId,
      {
        toolResponse: 'done',
        data: { found: true },
        threadId: 'child-thread-1',
      },
    );

    expect(calls).toEqual([{ result: { found: true }, turn: 3 }]);
  });

  it('relays the child usage and state update once it finishes', async () => {
    const usage: unknown[] = [];
    const stateUpdates: unknown[] = [];
    const { handler } = createSubagentHandler([backgroundAgent], {
      reportUsage: (u) => usage.push(u),
      applyStateUpdate: (u) => stateUpdates.push(u),
    });
    const launched = await handler(
      {
        subagent: 'researcher',
        description: 'd',
        prompt: 'go',
        background: true,
      },
      ctx,
    );
    expect(usage).toEqual([]);

    await settleBackgroundChild(
      (launched.metadata as { taskId: string }).taskId,
      {
        toolResponse: 'done',
        data: null,
        threadId: 'child-thread-1',
        usage: { inputTokens: 10, outputTokens: 5 },
        stateUpdate: { discovered: 'a-queue' },
      },
    );

    expect(usage).toEqual([{ inputTokens: 10, outputTokens: 5 }]);
    expect(stateUpdates).toEqual([{ discovered: 'a-queue' }]);
  });

  it('applies sandbox bookkeeping when a background child finishes', async () => {
    const destroySandbox = vi.fn(async () => undefined);
    const { handler, destroySubagentSandboxes, backgroundSubagents } =
      createSubagentHandler([
        {
          ...backgroundAgent,
          sandbox: {
            source: 'own',
            init: 'once',
            continuation: 'continue',
            shutdown: 'keep-until-parent-close',
            proxy: () => ({ destroySandbox }) as never,
          },
        },
      ]);
    const launched = await handler(
      {
        subagent: 'researcher',
        description: 'd',
        prompt: 'go',
        background: true,
      },
      ctx,
    );
    await settleBackgroundChild(
      (launched.metadata as { taskId: string }).taskId,
      {
        toolResponse: 'done',
        data: null,
        threadId: 'child-thread-1',
        sandboxId: 'sbx-1',
      },
    );

    expect(backgroundSubagents.hasPending()).toBe(false);
    // The parent owns this sandbox past the child's exit, so without the
    // continuation's bookkeeping it would leak.
    await destroySubagentSandboxes();
    expect(destroySandbox).toHaveBeenCalledWith('sbx-1');
  });

  it('fails a caller waiting on a background lazy creator that dies', async () => {
    const { handler } = createSubagentHandler([
      {
        ...backgroundAgent,
        sandbox: {
          source: 'own',
          init: 'once',
          continuation: 'continue',
          proxy: () => ({ destroySandbox: async () => undefined }) as never,
        },
      },
    ]);

    // The background launch claims the creator role for the shared sandbox.
    const launched = await handler(
      {
        subagent: 'researcher',
        description: 'd',
        prompt: 'go',
        background: true,
      },
      ctx,
    );

    // Arrives while that sandbox is still being created, so it parks on the
    // creator condition instead of creating its own.
    const waiter = handler(
      { subagent: 'researcher', description: 'd', prompt: 'go' },
      { ...ctx, toolCallId: 'tc-2' },
    );

    await failBackgroundChild(
      (launched.metadata as { taskId: string }).taskId,
      new Error('creator died'),
    );

    // Without the background continuation publishing the creator's failure,
    // this would hang on a condition that can never be satisfied.
    await expect(waiter).rejects.toThrow('creator died');
  });

  it('releases the creator claim when a background launch fails to start', async () => {
    const { startChild } = await import('@temporalio/workflow');
    const { handler } = createSubagentHandler([
      {
        ...backgroundAgent,
        sandbox: {
          source: 'own',
          init: 'once',
          continuation: 'continue',
          proxy: () => ({ destroySandbox: async () => undefined }) as never,
        },
      },
    ]);

    vi.mocked(startChild).mockRejectedValueOnce(new Error('start refused'));

    await expect(
      handler(
        {
          subagent: 'researcher',
          description: 'd',
          prompt: 'go',
          background: true,
        },
        ctx,
      ),
    ).rejects.toThrow('start refused');

    // The failed launch claimed the creator role for the shared sandbox. If it
    // did not release it, this call would park on a condition forever.
    const second = await handler(
      { subagent: 'researcher', description: 'd', prompt: 'go' },
      { ...ctx, toolCallId: 'tc-2' },
    );
    expect(second.toolResponse).toBeDefined();
  });

  it('releases the creator claim when the thread guard rejects the launch', async () => {
    const { handler } = createSubagentHandler([
      {
        ...backgroundAgent,
        thread: 'continue',
        newThreadSource: 'from-parent',
        sandbox: {
          source: 'own',
          init: 'once',
          continuation: 'continue',
          proxy: () => ({ destroySandbox: async () => undefined }) as never,
        },
      },
    ]);

    await expect(
      handler(
        {
          subagent: 'researcher',
          description: 'd',
          prompt: 'go',
          background: true,
        },
        ctx,
      ),
    ).rejects.toThrow(/cannot be launched in the background/);

    const second = await handler(
      { subagent: 'researcher', description: 'd', prompt: 'go' },
      { ...ctx, toolCallId: 'tc-2' },
    );
    expect(second.toolResponse).toBeDefined();
  });

  it('refuses to background a subagent that continues the parent thread', async () => {
    const { handler } = createSubagentHandler([
      {
        ...backgroundAgent,
        thread: 'continue',
        newThreadSource: 'from-parent',
      },
    ]);

    await expect(
      handler(
        {
          subagent: 'researcher',
          description: 'd',
          prompt: 'go',
          background: true,
        },
        ctx,
      ),
    ).rejects.toThrow(/cannot be launched in the background/);
  });

  it('allows backgrounding a subagent that forks the parent thread', async () => {
    const { handler, backgroundSubagents } = createSubagentHandler([
      { ...backgroundAgent, thread: 'fork', newThreadSource: 'from-parent' },
    ]);

    await handler(
      {
        subagent: 'researcher',
        description: 'd',
        prompt: 'go',
        background: true,
      },
      ctx,
    );

    expect(backgroundSubagents.hasPending()).toBe(true);
  });

  it('cancels outstanding children through its own scope, not the batch scope', async () => {
    const { handler, cancelBackgroundSubagents } = createSubagentHandler([
      backgroundAgent,
    ]);

    await handler(
      {
        subagent: 'researcher',
        description: 'd',
        prompt: 'go',
        background: true,
      },
      ctx,
    );

    const { CancellationScope } = await import('@temporalio/workflow');
    const scope = (
      CancellationScope as unknown as {
        lastInstance?: { cancelled: boolean };
      }
    ).lastInstance;
    expect(scope?.cancelled).toBe(false);

    cancelBackgroundSubagents();
    expect(scope?.cancelled).toBe(true);
  });

  /** Invokes the parent's handler for the last registration of a signal. */
  async function fireSignal(name: string, payload: unknown): Promise<void> {
    const { setHandler } = await import('@temporalio/workflow');
    const registration = last(
      (setHandler as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([signal]) => (signal as { name?: string } | undefined)?.name === name,
      ),
    );
    const signalHandler = registration?.[1] as
      | ((arg: unknown) => void)
      | undefined;
    if (!signalHandler) throw new Error(`no handler registered for ${name}`);
    signalHandler(payload);
  }

  async function launchBackground(
    handler: ReturnType<typeof createSubagentHandler>['handler'],
    args: Record<string, unknown> = {},
  ): Promise<string> {
    const result = await handler(
      {
        subagent: 'researcher',
        description: 'd',
        prompt: 'go',
        background: true,
        ...args,
      },
      ctx,
    );
    return (result.metadata as { taskId: string }).taskId;
  }

  describe('with promptCacheLead', () => {
    const leadAgent: SubagentConfig = {
      ...backgroundAgent,
      promptCacheLead: { key: () => 'shared' },
    };

    async function startedChildren(): Promise<unknown[][]> {
      const { startChild } = await import('@temporalio/workflow');
      return vi.mocked(startChild).mock.calls;
    }

    beforeEach(async () => {
      const { startChild } = await import('@temporalio/workflow');
      vi.mocked(startChild).mockClear();
    });

    it('starts one of the subagents launched together, and the others once its first model response is back', async () => {
      const { handler } = createSubagentHandler([leadAgent]);

      const ahead = await launchBackground(handler);
      const held = launchBackground(handler);
      await flushMicrotasks();
      expect(await startedChildren()).toHaveLength(1);

      await fireSignal('childFirstModelResponse', { childWorkflowId: ahead });
      await held;

      const started = await startedChildren();
      expect(started).toHaveLength(2);
      for (const [, opts] of started) {
        expect((opts as { args: unknown[] }).args[1]).toMatchObject({
          promptCacheLead: true,
        });
      }
    });

    it('holds none back once the cache is warm', async () => {
      const { handler } = createSubagentHandler([leadAgent]);
      const ahead = await launchBackground(handler);
      await fireSignal('childFirstModelResponse', { childWorkflowId: ahead });

      await launchBackground(handler);
      await launchBackground(handler);

      expect(await startedChildren()).toHaveLength(3);
    });

    it('takes the cache for cold after a subagent that returned without a model response', async () => {
      const { handler } = createSubagentHandler([leadAgent]);
      const silent = await launchBackground(handler);
      await settleBackgroundChild(silent, {
        toolResponse: 'nothing to do',
        data: null,
        threadId: 't-silent',
      });

      const ahead = await launchBackground(handler);
      const held = launchBackground(handler);
      await flushMicrotasks();
      expect(await startedChildren()).toHaveLength(2);

      await fireSignal('childFirstModelResponse', { childWorkflowId: ahead });
      await held;
      expect(await startedChildren()).toHaveLength(3);
    });

    it('holds none back after a subagent that answered has returned', async () => {
      const { handler } = createSubagentHandler([leadAgent]);
      const ahead = await launchBackground(handler);
      await fireSignal('childFirstModelResponse', { childWorkflowId: ahead });
      await settleBackgroundChild(ahead, {
        toolResponse: 'done',
        data: null,
        threadId: 't-ahead',
      });

      await launchBackground(handler);
      await launchBackground(handler);

      expect(await startedChildren()).toHaveLength(3);
    });

    it('starts the others when the one ahead fails before a model response', async () => {
      const { handler } = createSubagentHandler([leadAgent]);
      const ahead = await launchBackground(handler);
      const held = launchBackground(handler);
      await flushMicrotasks();

      await failBackgroundChild(ahead, new Error('boom'));
      await held;

      expect(await startedChildren()).toHaveLength(2);
    });

    it('holds a subagent back only for one of its own kind', async () => {
      const { handler } = createSubagentHandler([
        {
          ...backgroundAgent,
          promptCacheLead: { key: (args) => String(args.kind) },
        },
      ]);

      await launchBackground(handler, { kind: 'reader' });
      await launchBackground(handler, { kind: 'writer' });
      const held = launchBackground(handler, { kind: 'reader' });
      await flushMicrotasks();
      expect(await startedChildren()).toHaveLength(2);

      await failBackgroundChild(
        (await startedChildren()).map(
          ([, opts]) => (opts as { workflowId: string }).workflowId,
        )[0] ?? '',
        new Error('boom'),
      );
      await held;
    });

    it('does not start one still held back when its session is stopped', async () => {
      let stopped = false;
      const { handler } = createSubagentHandler([leadAgent], {
        isStopped: () => stopped,
      });
      await launchBackground(handler);
      const held = handler(
        { subagent: 'researcher', description: 'd', prompt: 'go' },
        ctx,
      );
      await flushMicrotasks();

      stopped = true;

      await expect(held).resolves.toMatchObject({
        data: null,
        skipped: { reason: 'Not started: the session was stopped.' },
      });
      expect(await startedChildren()).toHaveLength(1);
    });

    it('holds nothing back for a subagent that forks or continues a thread', async () => {
      const { handler } = createSubagentHandler([
        { ...leadAgent, thread: 'fork' },
      ]);

      await launchBackground(handler);
      await launchBackground(handler);

      const started = await startedChildren();
      expect(started).toHaveLength(2);
      for (const [, opts] of started) {
        expect((opts as { args: unknown[] }).args[1]).not.toHaveProperty(
          'promptCacheLead',
        );
      }
    });
  });

  it('destroys a cancelled child\'s "until-parent-close" sandbox', async () => {
    const opsMock = makeMockSandboxOps();
    const { handler, cancelBackgroundSubagents, destroySubagentSandboxes } =
      createSubagentHandler([
        {
          ...backgroundAgent,
          sandbox: {
            source: 'own',
            init: 'per-call',
            continuation: 'fork',
            shutdown: 'pause-until-parent-close',
            proxy: () => opsMock,
          },
        },
      ]);

    const taskId = await launchBackground(handler);
    await fireSignal('childSandboxReady', {
      childWorkflowId: taskId,
      sandboxId: 'sb-cancelled',
    });

    // The child never returns, so nothing hands the sandbox back: the
    // readiness signal is all the parent has to destroy it from.
    cancelBackgroundSubagents();
    await destroySubagentSandboxes();

    expect(opsMock.destroySandbox).toHaveBeenCalledWith('sb-cancelled');
  });

  it('leaves a cancelled child\'s "destroy" sandbox alone', async () => {
    const opsMock = makeMockSandboxOps();
    const { handler, cancelBackgroundSubagents, destroySubagentSandboxes } =
      createSubagentHandler([
        {
          ...backgroundAgent,
          sandbox: {
            source: 'own',
            init: 'per-call',
            continuation: 'fork',
            proxy: () => opsMock,
          },
        },
      ]);

    const taskId = await launchBackground(handler);
    await fireSignal('childSandboxReady', {
      childWorkflowId: taskId,
      sandboxId: 'sb-child-owned',
    });

    cancelBackgroundSubagents();
    await destroySubagentSandboxes();

    expect(opsMock.destroySandbox).not.toHaveBeenCalled();
  });

  it('destroys a cancelled child\'s "keep-until-parent-close" browser', async () => {
    const opsMock = makeMockBrowserOps();
    const { handler, cancelBackgroundSubagents, destroySubagentBrowsers } =
      createSubagentHandler([
        {
          ...backgroundAgent,
          paramsSchema: z.object({ system: z.string() }),
          browser: {
            source: 'own',
            init: 'once-per-key',
            key: (args) => args.system as string,
            shutdown: 'keep-until-parent-close',
            proxy: () => opsMock,
          },
        },
      ]);

    const taskId = await launchBackground(handler, { system: 'jira' });
    await fireSignal('childBrowserReady', {
      childWorkflowId: taskId,
      browserSessionId: 'br-cancelled',
    });

    cancelBackgroundSubagents();
    await destroySubagentBrowsers();

    expect(opsMock.destroyBrowser).toHaveBeenCalledWith('br-cancelled');
  });

  it("registers a settled child's sandbox once, not twice", async () => {
    const opsMock = makeMockSandboxOps();
    const { handler, cancelBackgroundSubagents, destroySubagentSandboxes } =
      createSubagentHandler([
        {
          ...backgroundAgent,
          sandbox: {
            source: 'own',
            init: 'per-call',
            continuation: 'fork',
            shutdown: 'pause-until-parent-close',
            proxy: () => opsMock,
          },
        },
      ]);

    const taskId = await launchBackground(handler);
    await fireSignal('childSandboxReady', {
      childWorkflowId: taskId,
      sandboxId: 'sb-settled',
    });
    await settleBackgroundChild(taskId, {
      toolResponse: 'done',
      data: null,
      threadId: 'child-thread-1',
      sandboxId: 'sb-settled',
    });

    cancelBackgroundSubagents();
    await destroySubagentSandboxes();

    expect(opsMock.destroySandbox).toHaveBeenCalledTimes(1);
    expect(opsMock.destroySandbox).toHaveBeenCalledWith('sb-settled');
  });
});

describe('SubagentWait tool', () => {
  const agent: SubagentConfig = {
    agentName: 'researcher',
    description: 'Researches things',
    workflow: mockWorkflow('researcherWorkflow'),
  };
  const ctx = {
    threadId: 'parent-thread',
    toolCallId: 'tc-1',
    toolName: 'Subagent',
    turn: 1,
  };

  async function launch(
    handler: ReturnType<typeof createSubagentHandler>['handler'],
    description: string,
    toolCallId: string,
  ): Promise<string> {
    const result = await handler(
      { subagent: 'researcher', description, prompt: 'go', background: true },
      { ...ctx, toolCallId },
    );
    return (result.metadata as { taskId: string }).taskId;
  }

  it('is registered only when the session opts into background launching', () => {
    expect(buildSubagentRegistration([agent])?.waitToolRegistration).toBeNull();
    expect(
      buildSubagentRegistration([agent], { background: true })
        ?.waitToolRegistration?.name,
    ).toBe('SubagentWait');
  });

  it('waits for the requested ids and returns them in the order asked', async () => {
    const { handler, backgroundSubagents } = createSubagentHandler([agent]);
    const wait = createSubagentWaitHandler(backgroundSubagents);

    const first = await launch(handler, 'first', 'tc-1');
    const second = await launch(handler, 'second', 'tc-2');

    const pending = wait({ taskIds: [second, first] });
    await settleBackgroundChild(first, {
      toolResponse: 'first done',
      data: null,
      threadId: 'rp-1',
    });
    await settleBackgroundChild(second, {
      toolResponse: 'second done',
      data: null,
      threadId: 'ct-2',
    });

    const result = await pending;
    expect(result.data.map((e) => e.taskId)).toEqual([second, first]);
    expect(result.toolResponse).toContain('second done');
    expect(result.toolResponse).toContain('first done');
  });

  it('waits for everything still running when given no ids', async () => {
    const { handler, backgroundSubagents } = createSubagentHandler([agent]);
    const wait = createSubagentWaitHandler(backgroundSubagents);
    const only = await launch(handler, 'only', 'tc-1');

    const pending = wait({});
    await settleBackgroundChild(only, {
      toolResponse: 'all done',
      data: null,
      threadId: 'rp-1',
    });

    const result = await pending;
    expect(result.data).toHaveLength(1);
    expect(result.toolResponse).toContain('all done');
  });

  it('says so when nothing is pending', async () => {
    const { backgroundSubagents } = createSubagentHandler([agent]);
    const wait = createSubagentWaitHandler(backgroundSubagents);

    const result = await wait({});
    expect(result.toolResponse).toBe('No background subagents are pending.');
    expect(result.data).toEqual([]);
  });

  it('reports an unknown id instead of failing the call', async () => {
    const { handler, backgroundSubagents } = createSubagentHandler([agent]);
    const wait = createSubagentWaitHandler(backgroundSubagents);
    const real = await launch(handler, 'real', 'tc-1');
    await settleBackgroundChild(real, {
      toolResponse: 'real done',
      data: null,
      threadId: 'rp-1',
    });

    const result = await wait({ taskIds: [real, 'made-up'] });
    expect(result.toolResponse).toContain('real done');
    expect(result.toolResponse).toContain('status: unknown');
    expect(result.data).toHaveLength(1);
  });

  it('reports a failed child as a result rather than failing the wait', async () => {
    const { handler, backgroundSubagents } = createSubagentHandler([agent]);
    const wait = createSubagentWaitHandler(backgroundSubagents);
    const ok = await launch(handler, 'ok', 'tc-1');
    const bad = await launch(handler, 'bad', 'tc-2');

    const pending = wait({});
    await settleBackgroundChild(ok, {
      toolResponse: 'ok done',
      data: null,
      threadId: 'rp-1',
    });
    await failBackgroundChild(bad, new Error('bad died'));

    const result = await pending;
    expect(result.toolResponse).toContain('ok done');
    expect(result.toolResponse).toContain('error: bad died');
  });

  it('skips already-notified results unless their ids are named', async () => {
    const { handler, backgroundSubagents } = createSubagentHandler([agent]);
    const wait = createSubagentWaitHandler(backgroundSubagents);
    const done = await launch(handler, 'done', 'tc-1');
    await settleBackgroundChild(done, {
      toolResponse: 'delivered',
      data: null,
      threadId: 'rp-1',
    });

    // Stands in for the session's notification injection.
    backgroundSubagents.takeUnreported();

    expect((await wait({})).toolResponse).toBe(
      'No background subagents are pending.',
    );
    const explicit = await wait({ taskIds: [done] });
    expect(explicit.toolResponse).toContain('delivered');
    expect(explicit.toolResponse).toContain('already reported');
  });
});

describe('background opt-in and tool surface', () => {
  const agent: SubagentConfig = {
    agentName: 'researcher',
    description: 'Researches things',
    workflow: mockWorkflow('researcherWorkflow'),
    thread: 'fork',
  };

  it('leaves a subagent tool untouched when background is off', () => {
    const off = createSubagentAgentTool(agent);
    const explicitlyOff = createSubagentAgentTool(agent, { background: false });
    const on = createSubagentAgentTool(agent, { background: true });

    // A forked session whose prompt prefix changed would lose the cache, so
    // the opted-out surface has to match a build without the feature exactly.
    expect(explicitlyOff.description).toBe(off.description);
    expect(z.toJSONSchema(explicitlyOff.schema)).toEqual(
      z.toJSONSchema(off.schema),
    );

    expect(on.description).toContain(off.description);
    expect(on.description).toContain('Background execution');
    expect(z.toJSONSchema(on.schema)).not.toEqual(z.toJSONSchema(off.schema));
  });

  it('exposes background as an optional boolean when enabled', () => {
    const schema = z.toJSONSchema(
      createSubagentAgentTool(agent, { background: true }).schema,
    ) as { properties: Record<string, unknown>; required?: string[] };

    expect(schema.properties.background).toMatchObject({ type: 'boolean' });
    expect(schema.required ?? []).not.toContain('background');
  });

  it('rejects a paramsSchema that claims the reserved background key', () => {
    const clashing: SubagentConfig = {
      ...agent,
      paramsSchema: z.object({ background: z.string() }),
    };

    // Reserved whether or not this session enables the feature: the key is
    // framework-owned either way.
    expect(() => createSubagentAgentTool(clashing)).toThrow(
      /collides with a reserved Subagent tool field/,
    );
  });
});

// ---------------------------------------------------------------------------
// Action log
// ---------------------------------------------------------------------------

const relayedEntry = (seq: number): ActionLogEntry => ({
  kind: 'note',
  id: `child-wf-1#${seq}`,
  seq,
  at: '2026-01-01T00:00:00.000Z',
  agent: {
    name: 'child',
    workflowId: 'child-wf-1',
    path: ['parent-wf-1', 'child-wf-1'],
  },
  label: `child note ${seq}`,
});

describe('defineSubagentWorkflow action log relay', () => {
  async function captureSignals() {
    const { getExternalWorkflowHandle } = await import('@temporalio/workflow');
    const signal = vi.fn(async (_def: unknown, _payload: unknown) => undefined);
    vi.mocked(getExternalWorkflowHandle).mockReturnValueOnce({
      signal,
    } as never);
    return signal;
  }

  it('relays a live child’s entries in one signal and flushes before completing', async () => {
    const signal = await captureSignals();
    const workflow = defineSubagentWorkflow(
      { name: 'child', description: 'd' },
      async (_prompt, sessionInput) => {
        sessionInput.actionLogRelay?.push(relayedEntry(1));
        sessionInput.actionLogRelay?.push(relayedEntry(2));
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    const result = await workflow('go', {
      actionLog: { mode: 'live', parentPath: ['parent-wf-1'] },
    });

    expect(signal).toHaveBeenCalledTimes(1);
    expect(signal).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'actionLogAppend' }),
      {
        childWorkflowId: 'child-wf-1',
        entries: [relayedEntry(1), relayedEntry(2)],
      },
    );
    expect(result).not.toHaveProperty('actionLog');
  });

  it('still flushes a live relay when the body throws', async () => {
    const signal = await captureSignals();
    const workflow = defineSubagentWorkflow(
      { name: 'child', description: 'd' },
      async (_prompt, sessionInput) => {
        sessionInput.actionLogRelay?.push(relayedEntry(1));
        throw new Error('child exploded');
      },
    );

    await expect(
      workflow('go', { actionLog: { mode: 'live', parentPath: [] } }),
    ).rejects.toThrow('child exploded');
    expect(signal).toHaveBeenCalledTimes(1);
  });

  it('returns an on-complete bundle with the result and sends no signal', async () => {
    const signal = await captureSignals();
    const workflow = defineSubagentWorkflow(
      { name: 'child', description: 'd' },
      async (_prompt, sessionInput) => {
        sessionInput.actionLogRelay?.push(relayedEntry(1));
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    const result = await workflow('go', {
      actionLog: { mode: 'on-complete', parentPath: ['parent-wf-1'] },
    });

    expect(signal).not.toHaveBeenCalled();
    expect(result.actionLog).toEqual({
      entries: [relayedEntry(1)],
      dropped: 0,
    });
  });

  it('builds a silent relay for mode none so the child still knows its ancestry', async () => {
    let captured: SubagentSessionInput | undefined;
    const workflow = defineSubagentWorkflow(
      { name: 'child', description: 'd' },
      async (_prompt, sessionInput) => {
        captured = sessionInput;
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    const result = await workflow('go', {
      actionLog: { mode: 'none', parentPath: ['parent-wf-1'] },
    });

    expect(captured?.actionLogRelay).toMatchObject({
      mode: 'none',
      parentPath: ['parent-wf-1'],
    });
    expect(result).not.toHaveProperty('actionLog');
  });

  it('leaves sessionInput and the result untouched when the parent sent no relay settings', async () => {
    let captured: SubagentSessionInput | undefined;
    const workflow = defineSubagentWorkflow(
      { name: 'child', description: 'd' },
      async (_prompt, sessionInput) => {
        captured = sessionInput;
        return { toolResponse: 'ok', data: null, threadId: 't' };
      },
    );

    const result = await workflow('go', {});

    expect(captured).not.toHaveProperty('actionLogRelay');
    expect(result).not.toHaveProperty('actionLog');
  });
});

describe('createSubagentHandler action log', () => {
  const ctx = {
    threadId: 'parent-thread',
    toolCallId: 'tc-7',
    toolName: 'researcher',
    turn: 4,
  };

  /** The `SubagentWorkflowInput` a mocked `executeChild` call was given. */
  const childInputOf = (call: unknown): SubagentWorkflowInput =>
    (call as [unknown, { args: [unknown, SubagentWorkflowInput] }])[1].args[1];

  function createRecorder() {
    const events: unknown[] = [];
    const recordAction = vi.fn(
      (
        draft: ActionLogDraft,
        _ctx: ActionLogDescribeContext,
        item: unknown,
      ) => {
        events.push({ record: draft, item });
        return undefined;
      },
    );
    const appendAction = vi.fn((entries: readonly ActionLogEntry[]) => {
      events.push({ append: entries.length });
    });
    return { events, recordAction, appendAction };
  }

  it.each(['RUNNING', 'FAILED'] as const)(
    'keeps rollout workers compatible and normalizes a child status of %s',
    async (reportedStatus) => {
      const { recordAction } = createRecorder();
      nextStartChildResult = () => ({
        toolResponse: 'partial findings',
        data: null,
        status: reportedStatus,
        ...(reportedStatus === 'FAILED' && { exitReason: 'max_turns' }),
        threadId: 'partial-thread',
      });
      const { handler } = createSubagentHandler(
        [
          {
            agentName: 'researcher',
            description: 'd',
            workflow: mockWorkflow('researcherWorkflow'),
            thread: 'continue',
          },
        ],
        { recordAction },
      );
      const result = await handler(
        { subagent: 'researcher', description: 'd', prompt: 'go' },
        ctx,
      );
      const { executeChild } = await import('@temporalio/workflow');
      const childInput = childInputOf(last(vi.mocked(executeChild).mock.calls));
      expect(childInput).not.toHaveProperty('sessionOutcomes');
      expect(result).toMatchObject({
        status: 'FAILED',
        threadId: 'partial-thread',
      });
      expect(result.toolResponse).toContain('Thread ID: partial-thread');
      expect(result.toolResponse).toContain('status: FAILED');
      expect(recordAction).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'failed', childStatus: 'FAILED' }),
        expect.any(Object),
        undefined,
      );
    },
  );

  it('reports foreground exhaustion as failed while retaining results, usage, continuation, and the action log', async () => {
    const { recordAction, appendAction } = createRecorder();
    nextStartChildResult = () => ({
      toolResponse: 'partial findings',
      data: { finding: 'useful' },
      status: 'FAILED',
      exitReason: 'max_turns',
      threadId: 'partial-thread',
      usage: { inputTokens: 7, outputTokens: 3 },
      actionLog: { entries: [], dropped: 0 },
    });
    const { handler } = createSubagentHandler(
      [
        {
          agentName: 'researcher',
          description: 'd',
          workflow: mockWorkflow('researcherWorkflow'),
          thread: 'continue',
        },
      ],
      { recordAction, appendAction },
    );
    const result = await handler(
      { subagent: 'researcher', description: 'd', prompt: 'go' },
      ctx,
    );

    expect(result).toMatchObject({
      data: { finding: 'useful' },
      status: 'FAILED',
      exitReason: 'max_turns',
      usage: { inputTokens: 7, outputTokens: 3 },
    });
    expect(result.toolResponse).toContain('exit reason: max_turns');
    expect(result.toolResponse).toContain('partial findings');
    expect(result.toolResponse).toContain('Thread ID: partial-thread');
    expect(appendAction).toHaveBeenCalledWith([], 0);
    expect(recordAction).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'subagent.end',
        status: 'failed',
        childStatus: 'FAILED',
        exitReason: 'max_turns',
      }),
      expect.objectContaining({ result: { finding: 'useful' } }),
      undefined,
    );
  });

  it.each(['missing response', 'invalid data'] as const)(
    'keeps the exhaustion reason and continuation id with %s',
    async (caseName) => {
      nextStartChildResult = () => ({
        toolResponse:
          caseName === 'missing response' ? null : 'partial findings',
        data: null,
        status: 'FAILED',
        exitReason: 'max_turns',
        threadId: 'partial-thread',
      });
      const { handler } = createSubagentHandler([
        {
          agentName: 'researcher',
          description: 'd',
          workflow: mockWorkflow('researcherWorkflow'),
          thread: 'continue',
          resultSchema: z.object({ finding: z.string() }),
        },
      ]);
      const result = await handler(
        { subagent: 'researcher', description: 'd', prompt: 'go' },
        ctx,
      );

      expect(result).toMatchObject({
        data: null,
        status: 'FAILED',
        exitReason: 'max_turns',
        threadId: 'partial-thread',
      });
      expect(result.toolResponse).toContain('exit reason: max_turns');
      expect(result.toolResponse).toContain('Thread ID: partial-thread');
      expect(result.toolResponse).toContain(
        caseName === 'missing response' ? 'no response' : 'invalid data',
      );
    },
  );

  it('records a start/end pair for a foreground child and forwards relay settings', async () => {
    const { events, recordAction } = createRecorder();
    const actionLog = {
      relay: 'live' as const,
      kinds: ['subagent.start', 'subagent.end'] as const,
    };
    const config: SubagentConfig = {
      agentName: 'researcher',
      description: 'd',
      workflow: mockWorkflow('researcherWorkflow'),
      actionLog,
    };
    const { executeChild } = await import('@temporalio/workflow');
    vi.mocked(executeChild).mockClear();
    const { handler } = createSubagentHandler([config], {
      recordAction,
      getAgentPath: () => ['root-wf'],
    });

    await handler(
      { subagent: 'researcher', description: 'dig', prompt: 'go' },
      ctx,
    );

    expect(events).toEqual([
      {
        record: {
          kind: 'subagent.start',
          subagent: 'researcher',
          toolCallId: 'tc-7',
          childWorkflowId: expect.stringMatching(/^researcher-/),
          background: false,
          description: 'dig',
          actionLog: 'live',
          turn: 4,
        },
        item: actionLog,
      },
      {
        record: {
          kind: 'subagent.end',
          subagent: 'researcher',
          toolCallId: 'tc-7',
          childWorkflowId: expect.stringMatching(/^researcher-/),
          background: false,
          status: 'completed',
          durationMs: expect.any(Number),
          turn: 4,
        },
        item: actionLog,
      },
    ]);
    expect(
      childInputOf(vi.mocked(executeChild).mock.calls[0]).actionLog,
    ).toEqual({ mode: 'live', parentPath: ['root-wf'] });
  });

  it('omits actionLog from the child input when the parent neither records nor relays', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    vi.mocked(executeChild).mockClear();
    const { handler } = createSubagentHandler([
      {
        agentName: 'researcher',
        description: 'd',
        workflow: mockWorkflow('researcherWorkflow'),
      },
    ]);

    await handler(
      { subagent: 'researcher', description: 'd', prompt: 'go' },
      ctx,
    );

    expect(
      childInputOf(vi.mocked(executeChild).mock.calls[0]),
    ).not.toHaveProperty('actionLog');
  });

  it('sends mode none with the path when only the parent records, and for an opted-out subagent', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    vi.mocked(executeChild).mockClear();
    const { recordAction } = createRecorder();
    const { handler } = createSubagentHandler(
      [
        {
          agentName: 'researcher',
          description: 'd',
          workflow: mockWorkflow('researcherWorkflow'),
        },
        {
          agentName: 'quiet',
          description: 'd',
          workflow: mockWorkflow('quietWorkflow'),
          actionLog: false,
        },
      ],
      { recordAction, getAgentPath: () => ['root-wf'] },
    );

    await handler(
      { subagent: 'researcher', description: 'd', prompt: 'go' },
      ctx,
    );
    await handler({ subagent: 'quiet', description: 'd', prompt: 'go' }, ctx);

    const inputs = vi.mocked(executeChild).mock.calls.map(childInputOf);
    expect(inputs.map((i) => i.actionLog)).toEqual([
      { mode: 'none', parentPath: ['root-wf'] },
      { mode: 'none', parentPath: ['root-wf'] },
    ]);
    expect(recordAction.mock.calls.map(([, , item]) => item)).toEqual([
      undefined,
      undefined,
      false,
      false,
    ]);
  });

  it('appends an on-complete bundle before the end entry and reports what it relayed', async () => {
    const { events, recordAction, appendAction } = createRecorder();
    nextStartChildResult = () => ({
      toolResponse: 'done',
      data: null,
      threadId: 'child-t',
      status: 'COMPLETED',
      actionLog: { entries: [relayedEntry(1), relayedEntry(2)], dropped: 3 },
    });
    const { handler } = createSubagentHandler(
      [
        {
          agentName: 'researcher',
          description: 'd',
          workflow: mockWorkflow('researcherWorkflow'),
          actionLog: { relay: 'on-complete' },
        },
      ],
      { recordAction, appendAction },
    );

    await handler(
      { subagent: 'researcher', description: 'd', prompt: 'go' },
      ctx,
    );

    expect(events.map((e) => Object.keys(e as object)[0])).toEqual([
      'record',
      'append',
      'record',
    ]);
    expect(appendAction).toHaveBeenCalledWith(
      [relayedEntry(1), relayedEntry(2)],
      3,
    );
    expect(events[2]).toMatchObject({
      record: {
        kind: 'subagent.end',
        status: 'completed',
        childStatus: 'COMPLETED',
        relayed: { entries: 2, dropped: 3 },
      },
    });
  });

  it('records a throwing child as failed with the message', async () => {
    const { events, recordAction } = createRecorder();
    nextStartChildResult = () => {
      throw new Error('child exploded');
    };
    const { handler } = createSubagentHandler(
      [
        {
          agentName: 'researcher',
          description: 'd',
          workflow: mockWorkflow('researcherWorkflow'),
        },
      ],
      { recordAction },
    );

    await expect(
      handler({ subagent: 'researcher', description: 'd', prompt: 'go' }, ctx),
    ).rejects.toThrow('child exploded');

    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      record: {
        kind: 'subagent.end',
        status: 'failed',
        error: 'child exploded',
      },
    });
  });

  it('forwards relayed entries from the actionLogAppend signal verbatim', async () => {
    const { appendAction } = createRecorder();
    const { setHandler } = await import('@temporalio/workflow');
    vi.mocked(setHandler).mockClear();
    createSubagentHandler(
      [
        {
          agentName: 'researcher',
          description: 'd',
          workflow: mockWorkflow('researcherWorkflow'),
        },
      ],
      { appendAction },
    );

    const registration = vi
      .mocked(setHandler)
      .mock.calls.find(
        ([def]) => (def as { name: string }).name === 'actionLogAppend',
      );
    expect(registration).toBeDefined();
    const onSignal = registration?.[1] as (payload: unknown) => void;
    onSignal({ childWorkflowId: 'child-wf-1', entries: [relayedEntry(1)] });
    onSignal({ childWorkflowId: 'child-wf-1', entries: [], dropped: 4 });

    expect(appendAction).toHaveBeenNthCalledWith(1, [relayedEntry(1)], 0);
    expect(appendAction).toHaveBeenNthCalledWith(2, [], 4);
  });

  it('records a background child’s pair around its settlement, once', async () => {
    const { events, recordAction, appendAction } = createRecorder();
    const { handler } = createSubagentHandler(
      [
        {
          agentName: 'researcher',
          description: 'd',
          workflow: mockWorkflow('researcherWorkflow'),
        },
      ],
      { recordAction, appendAction },
    );

    const result = await handler(
      {
        subagent: 'researcher',
        description: 'd',
        prompt: 'go',
        background: true,
      },
      ctx,
    );
    const taskId = (result.metadata as { taskId: string }).taskId;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      record: { kind: 'subagent.start', background: true, turn: 4 },
    });

    await settleBackgroundChild(taskId, {
      toolResponse: 'done',
      data: null,
      threadId: 'child-t',
      actionLog: { entries: [relayedEntry(1)], dropped: 0 },
    });

    expect(events.map((e) => Object.keys(e as object)[0])).toEqual([
      'record',
      'append',
      'record',
    ]);
    expect(events[2]).toMatchObject({
      record: { kind: 'subagent.end', background: true, status: 'completed' },
    });
  });

  it('records a cancelled background child as cancelled and a rejected one as failed', async () => {
    const { events, recordAction } = createRecorder();
    const { CancelledFailure } = await import('@temporalio/workflow');
    const { handler } = createSubagentHandler(
      [
        {
          agentName: 'researcher',
          description: 'd',
          workflow: mockWorkflow('researcherWorkflow'),
        },
      ],
      { recordAction },
    );

    const first = await handler(
      {
        subagent: 'researcher',
        description: 'd',
        prompt: 'go',
        background: true,
      },
      ctx,
    );
    await failBackgroundChild(
      (first.metadata as { taskId: string }).taskId,
      new (CancelledFailure as unknown as new (m: string) => Error)('stop'),
    );
    const second = await handler(
      {
        subagent: 'researcher',
        description: 'd',
        prompt: 'go',
        background: true,
      },
      ctx,
    );
    await failBackgroundChild(
      (second.metadata as { taskId: string }).taskId,
      new Error('crashed'),
    );

    const ends = events
      .map((e) => (e as { record?: ActionLogDraft }).record)
      .filter((d): d is ActionLogDraft => d?.kind === 'subagent.end');
    expect(ends.map((d) => (d as { status: string }).status)).toEqual([
      'cancelled',
      'failed',
    ]);
  });
});

describe('defineSubagentWorkflow on-complete relay on failure', () => {
  it('signals what an on-complete child accumulated when it throws instead of returning', async () => {
    const { getExternalWorkflowHandle } = await import('@temporalio/workflow');
    const signal = vi.fn(async (_def: unknown, _payload: unknown) => undefined);
    vi.mocked(getExternalWorkflowHandle).mockReturnValueOnce({
      signal,
    } as never);
    const workflow = defineSubagentWorkflow(
      { name: 'child', description: 'd' },
      async (_prompt, sessionInput) => {
        sessionInput.actionLogRelay?.push(relayedEntry(1));
        throw new Error('child exploded');
      },
    );

    await expect(
      workflow('go', { actionLog: { mode: 'on-complete', parentPath: [] } }),
    ).rejects.toThrow('child exploded');

    expect(signal).toHaveBeenCalledTimes(1);
    expect(signal).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'actionLogAppend' }),
      { childWorkflowId: 'child-wf-1', entries: [relayedEntry(1)] },
    );
  });
});

describe('createSubagentHandler action log with a silent parent', () => {
  it('asks for no relay when the parent does not record, whatever the subagent configured', async () => {
    const { executeChild } = await import('@temporalio/workflow');
    vi.mocked(executeChild).mockClear();
    const { handler } = createSubagentHandler(
      [
        {
          agentName: 'researcher',
          description: 'd',
          workflow: mockWorkflow('researcherWorkflow'),
          actionLog: { relay: 'live', kinds: ['subagent.start'] },
        },
      ],
      { getAgentPath: () => undefined },
    );

    await handler(
      { subagent: 'researcher', description: 'd', prompt: 'go' },
      { threadId: 't', toolCallId: 'tc', toolName: 'researcher' },
    );

    const input = (
      vi.mocked(executeChild).mock.calls[0] as unknown as [
        unknown,
        { args: [unknown, SubagentWorkflowInput] },
      ]
    )[1].args[1];
    expect(input).not.toHaveProperty('actionLog');
  });
});
