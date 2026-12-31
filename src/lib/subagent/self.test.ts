import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

let capturedExecuteChildArgs: { workflowId: string; args: unknown[] } | null =
  null;
let nextExecuteChildResult: (() => unknown) | null = null;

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

  return {
    upsertSearchAttributes: vi.fn(),
    isCancellation: () => false,
    workflowInfo: () => ({
      taskQueue: 'default-queue',
      workflowId: 'child-wf-1',
      parent: { workflowId: 'parent-wf-1' },
      searchAttributes: {},
    }),
    defineSignal: vi.fn((name: string) => ({ __signal: true, name })),
    setHandler: vi.fn(),
    condition: vi.fn(async () => undefined),
    startChild: vi.fn(
      async (_workflow: unknown, opts: { workflowId: string }) => ({
        workflowId: opts.workflowId,
        firstExecutionRunId: `${opts.workflowId}-run`,
        result: () => new Promise(() => undefined),
      }),
    ),
    CancellationScope: class MockCancellationScope {
      async run<T>(fn: () => Promise<T>): Promise<T> {
        return fn();
      }
      cancel = () => undefined;
    },
    executeChild: vi.fn(
      async (
        _workflow: unknown,
        opts: { workflowId: string; args: unknown[] },
      ) => {
        capturedExecuteChildArgs = opts;
        return (
          nextExecuteChildResult?.() ?? {
            toolResponse: 'ok',
            data: null,
            threadId: 'child-thread-1',
          }
        );
      },
    ),
    getExternalWorkflowHandle: vi.fn(() => ({ signal: vi.fn() })),
    ApplicationFailure: MockApplicationFailure,
    uuid4: () => 'test-uuid',
    log: {
      trace: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  };
});

import { defineSubagent } from './define.ts';
import { createSubagentHandler } from './handler.ts';
import { buildSubagentRegistration } from './register.ts';
import { defineForkedSubagentWorkflow } from './self.ts';
import type { SubagentConfig } from './types.ts';
import { defineSubagentWorkflow } from './workflow.ts';

beforeEach(() => {
  capturedExecuteChildArgs = null;
  nextExecuteChildResult = null;
});

describe('defineForkedSubagentWorkflow', () => {
  it('runs the wrapped main body under the definition’s own agent name and maps input/result', async () => {
    let capturedInput: unknown;
    let capturedAgentName: string | undefined;

    const mainBody = async (
      input: { prompt: string; reportId: string },
      sessionInput: { agentName: string },
    ) => {
      capturedInput = input;
      capturedAgentName = sessionInput.agentName;
      return { summary: `Handled: ${input.prompt}` };
    };

    const testSubsetAgent = defineForkedSubagentWorkflow(
      {
        name: 'TestSubsetAgent',
        description: 'Finalise assessments for one subset.',
        resultSchema: z.string(),
        buildInput: ({ prompt, context }) => ({
          ...(context as { reportId: string }),
          prompt,
        }),
        toResult: ({ result }) => ({
          toolResponse: result.summary,
          data: result.summary,
        }),
      },
      mainBody,
    );

    expect(testSubsetAgent.agentName).toBe('TestSubsetAgent');

    const response = await testSubsetAgent(
      'do the work',
      {},
      {
        reportId: 'rp-1',
      },
    );

    expect(capturedInput).toEqual({
      reportId: 'rp-1',
      prompt: 'do the work',
    });
    expect(capturedAgentName).toBe('TestSubsetAgent');
    expect(response.toolResponse).toBe('Handled: do the work');
    expect(response.data).toBe('Handled: do the work');
  });

  it('defaults toResult to stringifying the result when omitted', async () => {
    const noResultSchemaAgent = defineForkedSubagentWorkflow(
      {
        name: 'PlainAgent',
        description: 'No resultSchema, no toResult.',
        buildInput: ({ prompt }) => ({ prompt }),
      },
      async (input: { prompt: string }) => ({ echoed: input.prompt }),
    );

    const response = await noResultSchemaAgent('hello', {});

    expect(response.toolResponse).toBe(JSON.stringify({ echoed: 'hello' }));
    expect(response.data).toBeNull();
  });

  it('forwards typed params from the tool call into buildInput/toResult', async () => {
    let capturedParams: unknown;

    const withParamsAgent = defineForkedSubagentWorkflow(
      {
        name: 'WithParamsAgent',
        description: 'Declares paramsSchema.',
        paramsSchema: z.object({ subSet: z.string() }),
        buildInput: ({ params }) => {
          capturedParams = params;
          return { subSet: params.subSet };
        },
      },
      async () => ({ ok: true }),
    );

    await withParamsAgent('prompt', { params: { subSet: 'financial' } });

    expect(capturedParams).toEqual({ subSet: 'financial' });
  });

  it('carries fork/thread defaults on the definition, and defineSubagent lets overrides win', async () => {
    const forkedAgent = defineForkedSubagentWorkflow(
      {
        name: 'ForkedAgent',
        description: 'Uses default thread config.',
        buildInput: () => ({}),
      },
      async () => ({}),
    );

    expect(forkedAgent.thread).toBe('fork');
    expect(forkedAgent.newThreadSource).toBe('from-parent');
    expect(forkedAgent.maxDepth).toBe(1);

    const defaultConfig = defineSubagent(forkedAgent, {});
    expect(defaultConfig.thread).toBe('fork');
    expect(defaultConfig.newThreadSource).toBe('from-parent');
    expect(defaultConfig.maxDepth).toBe(1);

    const overriddenConfig = defineSubagent(forkedAgent, {
      thread: 'continue',
      maxDepth: 3,
    });
    expect(overriddenConfig.thread).toBe('continue');
    expect(overriddenConfig.maxDepth).toBe(3);
    // newThreadSource wasn't overridden, so the definition default still wins.
    expect(overriddenConfig.newThreadSource).toBe('from-parent');
  });

  it('lets paramsSchema override replace the definition schema', () => {
    const forkedAgent = defineForkedSubagentWorkflow(
      {
        name: 'ForkedAgent',
        description: 'Has a string params schema.',
        paramsSchema: z.object({ attributeReference: z.string() }),
        buildInput: () => ({}),
      },
      async () => ({}),
    );

    const config = defineSubagent(forkedAgent, {
      paramsSchema: z.object({
        attributeReference: z.enum(['A', 'B']),
      }),
    });

    expect(
      config.paramsSchema?.safeParse({ attributeReference: 'A' }).success,
    ).toBe(true);
    expect(
      config.paramsSchema?.safeParse({ attributeReference: 'Z' }).success,
    ).toBe(false);
  });

  it('lets config override the default maxDepth/thread/newThreadSource', () => {
    const customAgent = defineForkedSubagentWorkflow(
      {
        name: 'CustomAgent',
        description: 'Overrides the helper defaults.',
        thread: 'continue',
        newThreadSource: 'new',
        maxDepth: 2,
        buildInput: () => ({}),
      },
      async () => ({}),
    );

    expect(customAgent.thread).toBe('continue');
    expect(customAgent.newThreadSource).toBe('new');
    expect(customAgent.maxDepth).toBe(2);
  });

  it('forwards requirePrompt onto the definition', () => {
    const agent = defineForkedSubagentWorkflow(
      {
        name: 'OptionalPromptFork',
        description: 'prompt not required',
        requirePrompt: false,
        buildInput: () => ({}),
      },
      async () => ({}),
    );

    expect(agent.requirePrompt).toBe(false);
    expect(defineSubagent(agent, {}).requirePrompt).toBe(false);
  });
});

describe('defineForkedSubagentWorkflow depth tracking', () => {
  it('forwards workflowInput.forkDepths into the main body’s sessionInput (defineSubagentWorkflow forwarding)', async () => {
    let capturedForkDepths: Record<string, number> | undefined;

    const forkedAgent = defineForkedSubagentWorkflow(
      {
        name: 'DepthAwareAgent',
        description: 'Reads sessionConfig.forkDepths.',
        buildInput: ({ prompt }) => ({ prompt }),
      },
      async (_input, sessionInput) => {
        capturedForkDepths = sessionInput.forkDepths;
        return { ok: true };
      },
    );

    await forkedAgent('prompt', { forkDepths: { DepthAwareAgent: 1 } });

    expect(capturedForkDepths).toEqual({ DepthAwareAgent: 1 });
  });

  it('omits forkDepths from sessionInput when the parent never set it', async () => {
    let capturedForkDepths: Record<string, number> | undefined = {
      placeholder: -1,
    };

    const forkedAgent = defineForkedSubagentWorkflow(
      {
        name: 'TopLevelStartAgent',
        description: 'Never forked.',
        buildInput: ({ prompt }) => ({ prompt }),
      },
      async (_input, sessionInput) => {
        capturedForkDepths = sessionInput.forkDepths;
        return { ok: true };
      },
    );

    await forkedAgent('prompt', {});

    expect(capturedForkDepths).toBeUndefined();
  });

  it('handler increments the target agent’s own depth (0 → 1) for the spawned child', async () => {
    const forkedAgent = defineForkedSubagentWorkflow(
      {
        name: 'SelfForkAgent',
        description: 'Self-forking subagent.',
        buildInput: ({ prompt }) => ({ prompt }),
      },
      async () => ({}),
    );
    const config = defineSubagent(forkedAgent, {});

    const { handler } = createSubagentHandler([config]);

    await handler(
      { subagent: 'SelfForkAgent', description: 'test', prompt: 'go' },
      { threadId: 'parent-thread', toolCallId: 'tc-1', toolName: 'named-tool' },
    );

    const workflowInput = capturedExecuteChildArgs?.args[1] as {
      forkDepths?: Record<string, number>;
    };
    expect(workflowInput.forkDepths).toEqual({ SelfForkAgent: 1 });
  });

  it('handler increments an already-forked session’s depth (1 → 2) without disturbing other names', async () => {
    const forkedAgent = defineForkedSubagentWorkflow(
      {
        name: 'SelfForkAgent',
        description: 'Self-forking subagent.',
        buildInput: ({ prompt }) => ({ prompt }),
      },
      async () => ({}),
    );
    const config = defineSubagent(forkedAgent, {});

    const { handler } = createSubagentHandler([config]);

    await handler(
      { subagent: 'SelfForkAgent', description: 'test', prompt: 'go' },
      {
        threadId: 'child-thread',
        toolCallId: 'tc-1',
        toolName: 'named-tool',
        forkDepths: { SelfForkAgent: 1, OtherForkedAgent: 1 },
      },
    );

    const workflowInput = capturedExecuteChildArgs?.args[1] as {
      forkDepths?: Record<string, number>;
    };
    expect(workflowInput.forkDepths).toEqual({
      SelfForkAgent: 2,
      OtherForkedAgent: 1,
    });
  });

  it("hands a subagent's sidecarContext its name, and none for a background launch", () => {
    const agent = defineForkedSubagentWorkflow(
      {
        name: 'CheckedAgent',
        description: 'A subagent with a check.',
        buildInput: () => ({}),
      },
      async () => ({}),
    );
    const config = defineSubagent(agent, {
      sidecarContext: ({ args }) => `Check ${args.subagent}`,
    });
    const tool = buildSubagentRegistration([config], {
      forkDepths: {},
    })?.toolRegistrations.find((t) => t.name === 'CheckedAgent');

    expect(tool?.sidecarContext?.({ args: {}, result: null })).toBe(
      'Check CheckedAgent',
    );
    expect(
      tool?.sidecarContext?.({ args: { background: true }, result: null }),
    ).toBeUndefined();
  });

  it("hands a subagent's sidecarTurn its name, and asks nothing for a background launch", () => {
    const agent = defineForkedSubagentWorkflow(
      {
        name: 'CheckedAgent',
        description: 'A subagent with a check.',
        buildInput: () => ({}),
      },
      async () => ({}),
    );
    const config = defineSubagent(agent, {
      sidecarTurn: ({ args }) =>
        args.subagent === 'CheckedAgent' ? { effort: 'high' } : undefined,
    });
    const tool = buildSubagentRegistration([config], {
      forkDepths: {},
    })?.toolRegistrations.find((t) => t.name === 'CheckedAgent');
    const sidecarTurn = tool?.sidecarTurn;
    if (typeof sidecarTurn !== 'function')
      throw new Error('expected a function');

    expect(sidecarTurn({ args: {}, result: null })).toEqual({ effort: 'high' });
    expect(
      sidecarTurn({ args: { background: true }, result: null }),
    ).toBeUndefined();
  });

  it('registers the self-forking subagent for a top-level session (forkDepths empty)', () => {
    const forkedAgent = defineForkedSubagentWorkflow(
      {
        name: 'SelfForkAgent',
        description: 'Self-forking subagent.',
        buildInput: () => ({}),
      },
      async () => ({}),
    );
    const config = defineSubagent(forkedAgent, {});

    const reg = buildSubagentRegistration([config], { forkDepths: {} });

    expect(reg).not.toBeNull();
  });

  it('drops the self-forking subagent once its own maxDepth is reached', () => {
    const forkedAgent = defineForkedSubagentWorkflow(
      {
        name: 'SelfForkAgent',
        description: 'Self-forking subagent.',
        buildInput: () => ({}),
      },
      async () => ({}),
    );
    const config = defineSubagent(forkedAgent, {});

    // maxDepth defaults to 1: a session already one self-fork deep must not
    // be offered the tool again.
    const reg = buildSubagentRegistration([config], {
      forkDepths: { SelfForkAgent: 1 },
    });

    expect(reg).toBeNull();
  });

  it('keeps an unrelated subagent registered alongside a depth-exceeded one', () => {
    const forkedAgent = defineForkedSubagentWorkflow(
      {
        name: 'SelfForkAgent',
        description: 'Self-forking subagent.',
        buildInput: () => ({}),
      },
      async () => ({}),
    );
    const selfForkConfig = defineSubagent(forkedAgent, {});

    const plainAgent = defineSubagentWorkflow(
      { name: 'PlainAgent', description: 'No depth limit.' },
      async () => ({ toolResponse: 'ok', data: null, threadId: 't' }),
    );
    const plainConfig: SubagentConfig = defineSubagent(plainAgent, {});

    const reg = buildSubagentRegistration([selfForkConfig, plainConfig], {
      forkDepths: { SelfForkAgent: 1 },
    });
    expect(reg).not.toBeNull();

    expect(reg?.toolRegistrations.map((t) => t.name)).toEqual(['PlainAgent']);
  });

  it('keeps a different self-forking subagent registered when only another agent’s depth is exceeded', () => {
    // Regression test: forkDepths is keyed per agent name specifically so
    // that reaching one self-forking agent's maxDepth (e.g. by hopping
    // through it) never disables a *different* self-forking agent that has
    // never actually recursed into itself.
    const subsetAgent = defineForkedSubagentWorkflow(
      {
        name: 'SubsetAgent',
        description: 'Self-forks on subsets.',
        buildInput: () => ({}),
      },
      async () => ({}),
    );
    const subsetConfig = defineSubagent(subsetAgent, {});

    const sectionAgent = defineForkedSubagentWorkflow(
      {
        name: 'SectionAgent',
        description: 'Self-forks on sections.',
        buildInput: () => ({}),
      },
      async () => ({}),
    );
    const sectionConfig = defineSubagent(sectionAgent, {});

    // SubsetAgent has already reached its own maxDepth (1); SectionAgent
    // has never been invoked and must remain available.
    const reg = buildSubagentRegistration([subsetConfig, sectionConfig], {
      forkDepths: { SubsetAgent: 1 },
    });
    expect(reg).not.toBeNull();

    expect(reg?.toolRegistrations.map((t) => t.name)).toEqual(['SectionAgent']);
  });

  it('keeps a depth-exceeded subagent in the tool when maxDepthMessage is set, and refuses the call', async () => {
    const forkedAgent = defineForkedSubagentWorkflow(
      {
        name: 'SelfForkAgent',
        description: 'Self-forking subagent.',
        maxDepthMessage: 'Only available to the main agent.',
        buildInput: () => ({}),
      },
      async () => ({}),
    );
    const config = defineSubagent(forkedAgent, {});

    expect(forkedAgent.maxDepthMessage).toBe(
      'Only available to the main agent.',
    );
    expect(config.maxDepthMessage).toBe('Only available to the main agent.');

    const atDepth = buildSubagentRegistration([config], {
      forkDepths: { SelfForkAgent: 1 },
    });
    const topLevel = buildSubagentRegistration([config], { forkDepths: {} });

    // The whole point: the named tools a forked session sees must be
    // identical to its parent's, or the prompt prefix stops hitting cache.
    expect(atDepth?.toolRegistrations.map((t) => t.name)).toEqual(
      topLevel?.toolRegistrations.map((t) => t.name),
    );

    const named = atDepth?.toolRegistrations.find(
      (t) => t.name === 'SelfForkAgent',
    );
    const response = await named?.handler(
      { description: 'test', prompt: 'go' },
      {
        threadId: 'child-thread',
        toolCallId: 'tc-1',
        toolName: 'SelfForkAgent',
      },
    );

    expect(response?.toolResponse).toBe('Only available to the main agent.');
    expect(response?.data).toBeNull();
    expect(capturedExecuteChildArgs).toBeNull();
  });

  it('still spawns other subagents from a registration holding a refused one', async () => {
    const forkedAgent = defineForkedSubagentWorkflow(
      {
        name: 'SelfForkAgent',
        description: 'Self-forking subagent.',
        maxDepthMessage: 'Only available to the main agent.',
        buildInput: () => ({}),
      },
      async () => ({}),
    );
    const plainAgent = defineSubagentWorkflow(
      { name: 'PlainAgent', description: 'No depth limit.' },
      async () => ({ toolResponse: 'ok', data: null, threadId: 't' }),
    );

    const reg = buildSubagentRegistration(
      [defineSubagent(forkedAgent, {}), defineSubagent(plainAgent, {})],
      { forkDepths: { SelfForkAgent: 1 } },
    );

    const named = reg?.toolRegistrations.find((t) => t.name === 'PlainAgent');
    const response = await named?.handler(
      { description: 'test', prompt: 'go' },
      { threadId: 'child-thread', toolCallId: 'tc-1', toolName: 'PlainAgent' },
    );

    expect(response?.toolResponse).toBe('ok');
    expect(capturedExecuteChildArgs?.workflowId).toMatch(/^PlainAgent-/);
  });

  it('honours an explicit maxDepth override', () => {
    const forkedAgent = defineForkedSubagentWorkflow(
      {
        name: 'SelfForkAgent',
        description: 'Self-forking subagent.',
        maxDepth: 2,
        buildInput: () => ({}),
      },
      async () => ({}),
    );
    const config = defineSubagent(forkedAgent, {});

    expect(
      buildSubagentRegistration([config], {
        forkDepths: { SelfForkAgent: 1 },
      }),
    ).not.toBeNull();
    expect(
      buildSubagentRegistration([config], {
        forkDepths: { SelfForkAgent: 2 },
      }),
    ).toBeNull();
  });
});

describe('defineForkedSubagentWorkflow action log relay', () => {
  it('hands the forked body the relay the parent asked for, and nothing otherwise', async () => {
    let captured: unknown = 'untouched';
    const relayed = defineForkedSubagentWorkflow(
      {
        name: 'RelayedAgent',
        description: 'Forks the parent body.',
        buildInput: ({ prompt }) => ({ prompt }),
      },
      async (_input: { prompt: string }, sessionInput) => {
        captured = sessionInput.actionLogRelay;
        return 'ok';
      },
    );

    const withRelay = await relayed('go', {
      actionLog: { mode: 'on-complete', parentPath: ['root-wf'] },
    });
    expect(captured).toMatchObject({
      mode: 'on-complete',
      parentPath: ['root-wf'],
    });
    expect(withRelay.actionLog).toEqual({ entries: [], dropped: 0 });

    const plain = await relayed('go', {});
    expect(captured).toBeUndefined();
    expect(plain).not.toHaveProperty('actionLog');
  });
});
