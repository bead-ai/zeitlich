import { createMemoryActivities } from '../../lib/memory/activities.ts';
import type { MemorySet } from '../../lib/memory/types.ts';
import type { BaseAgentState } from '../../lib/types.ts';
import type { FileWriteArgs } from '../../tools/write-file/tool.ts';
import {
  type AgentTestEnvironment,
  type AgentTestWorker,
  type AnthropicMessage,
  createAgentTestEnvironment,
  createInMemorySandboxes,
  createScriptedModel,
  createStaticVirtualFs,
  createThreadRecorder,
  queryActionLog,
  queryAgentState,
  SCRIPT_EXHAUSTED_TYPE,
  type TranscriptEntry,
  waitForAgentState,
} from '../index.ts';
import type {
  FixtureActivities,
  FixtureAgentInput,
  FixtureAgentResult,
  FixtureAgentState,
} from './fixtures/agent-workflows.ts';

import { ApplicationFailure } from '@temporalio/common';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { fileURLToPath } from 'node:url';

const workflowsPath = fileURLToPath(
  new URL('./fixtures/agent-workflows.ts', import.meta.url),
);

// Stands in for an adapter's `onForkPrepareThread` in the tests that set it.
let prepareFork: ((entries: TranscriptEntry[]) => TranscriptEntry[]) | null =
  null;
const threads = createThreadRecorder({
  onForkPrepareThread: (entries) => prepareFork?.(entries) ?? entries,
});
const model = createScriptedModel<BaseAgentState & FixtureAgentState>({
  threads,
});
const helperModel = createScriptedModel({ threads });
const sandboxes = createInMemorySandboxes({ id: 'lambdaMicroVm' });
const virtualFs = createStaticVirtualFs({
  '/evidence/invoice.txt': 'total 42',
});
let memorySet: MemorySet = { files: [] };
const recordNote = vi.fn<FixtureActivities['recordNote']>(async (args) => ({
  toolResponse: `noted ${args.text}`,
  data: null,
}));

let env: AgentTestEnvironment;
let worker: AgentTestWorker;

beforeAll(async () => {
  env = await createAgentTestEnvironment();
  worker = await env.worker({
    workflowsPath,
    activities: {
      ...model.createActivities('FixtureAgent', {
        client: env.client.workflow,
      }),
      ...helperModel.createActivities('FixtureHelper'),
      ...threads.createActivities('anthropic', 'FixtureAgent'),
      ...threads.createActivities('anthropic', 'FixtureHelper'),
      ...sandboxes.createActivities('FixtureAgent'),
      ...virtualFs.createActivities('FixtureAgent'),
      ...createMemoryActivities(async () => memorySet, 'Fixture'),
      recordNote,
      writeSandboxFile: sandboxes.withSandbox(
        async (args: FileWriteArgs, { sandbox }) => {
          await sandbox.fs.writeFile(args.file_path, args.content);
          return { toolResponse: 'written', data: null };
        },
      ),
      writeVirtualFile: async (args) => {
        await virtualFs.resolver.createFile(args.file_path, args.content, {});
        return { toolResponse: 'written', data: null };
      },
      writeVirtualFileThenFail: async (args) => {
        await virtualFs.resolver.createFile(args.file_path, args.content, {});
        throw new Error('failed after writing');
      },
    } satisfies FixtureActivities & Record<string, unknown>,
  });
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

beforeEach(() => {
  model.reset();
  helperModel.reset();
  threads.reset();
  virtualFs.reset();
  prepareFork = null;
  memorySet = { files: [] };
  recordNote.mockClear();
});

const run = (
  input: Partial<FixtureAgentInput> = {},
  workflowInput?: {
    thread: { mode: 'continue' | 'fork'; threadId: string };
  },
) =>
  worker.execute<FixtureAgentResult>('FixtureAgent', {
    args: [{ prompt: 'Do the fixture work.', ...input }, workflowInput],
  });

describe('a scripted agent run', () => {
  it('completes with the scripted final text and the resolved file tree', async () => {
    model.enqueue({
      text: 'All done.',
      usage: { inputTokens: 3, outputTokens: 2 },
    });

    const { result, handle } = await run();

    expect(result).toMatchObject({
      exitReason: 'completed',
      finalText: 'All done.',
      status: 'COMPLETED',
      usage: { totalInputTokens: 3, totalOutputTokens: 2, turns: 1 },
    });
    expect(
      model.calls.map((c) => [c.scope, c.turn, c.config.agentName]),
    ).toEqual([['FixtureAgent', 1, 'FixtureAgent']]);
    const state = await queryAgentState<FixtureAgentState>(handle);
    expect(state.fileTree).toEqual([
      {
        id: 'file:/evidence/invoice.txt',
        path: '/evidence/invoice.txt',
        size: 8,
        mtime: '2026-01-01T00:00:00.000Z',
        metadata: {},
      },
    ]);
    expect(virtualFs.resolveCalls).toEqual([{ org: 'fixture' }]);
  });

  it('routes a tool call and persists its transcript and action log', async () => {
    model.enqueue(
      {
        text: 'Noting.',
        toolCalls: [{ name: 'Note', args: { text: 'a' }, id: 'toolu_a' }],
      },
      { text: 'Done.' },
    );

    const { result, handle } = await run();

    expect(recordNote).toHaveBeenCalledTimes(1);
    expect(recordNote.mock.calls[0]?.[0]).toEqual({ text: 'a' });
    const entries = threads.transcript(result.threadId).entries;
    expect(entries.map((e) => e.kind)).toEqual([
      'system',
      'human',
      'agent',
      'tool_result',
      'agent',
    ]);
    expect(entries[3]).toEqual({
      kind: 'tool_result',
      id: expect.any(String),
      toolCallId: 'toolu_a',
      toolName: 'Note',
      content: 'noted a',
    });
    expect(entries[2]).toMatchObject({
      id: model.calls[0]?.config.assistantMessageId,
    });
    const page = await queryActionLog(handle);
    expect(page.entries.map((e) => e.kind)).toEqual([
      'session.start',
      'turn.start',
      'tool.start',
      'tool.end',
      'turn.end',
      'turn.start',
      'turn.end',
      'session.end',
    ]);
    expect(page.entries[2]).toMatchObject({ kind: 'tool.start', tool: 'Note' });
    expect(
      threads
        .persistedState(result.threadId)
        ?.actionLog?.entries.map((e) => e.kind),
    ).toEqual(page.entries.map((e) => e.kind));
  });

  it('fails the workflow on the first attempt when nothing is scripted', async () => {
    const started = Date.now();
    const handle = await worker.start('FixtureAgent', {
      args: [{ prompt: 'Nothing scripted.' }],
    });

    const error = await handle.result().then(
      () => null,
      (e: unknown) => e,
    );

    expect(Date.now() - started).toBeLessThan(10_000);
    let cursor: unknown = error;
    const types: string[] = [];
    const messages: string[] = [];
    while (cursor instanceof Error) {
      if (cursor instanceof ApplicationFailure && cursor.type)
        types.push(cursor.type);
      messages.push(cursor.message);
      cursor = (cursor as { cause?: unknown }).cause;
    }
    expect(types).toContain(SCRIPT_EXHAUSTED_TYPE);
    expect(messages.join('\n')).toMatch(/runFixtureAgent.*call #1/);
    expect((await handle.describe()).status.name).toBe('FAILED');
  });

  it('gives the responder the parent state and the transcript', async () => {
    const seen: { marker: string | null; kinds: string[] }[] = [];
    model.enqueue(
      ({ state, transcript }) => {
        seen.push({
          marker: state?.marker ?? null,
          kinds: transcript.map((e) => e.kind),
        });
        return { toolCalls: [{ name: 'Mark', args: { value: 'x' } }] };
      },
      ({ state, transcript }) => {
        seen.push({
          marker: state?.marker ?? null,
          kinds: transcript.map((e) => e.kind),
        });
        return { text: `saw ${state?.marker}` };
      },
    );

    const { result } = await run();

    expect(result.finalText).toBe('saw x');
    expect(seen).toEqual([
      { marker: null, kinds: ['system', 'human'] },
      { marker: 'x', kinds: ['system', 'human', 'agent', 'tool_result'] },
    ]);
    expect(model.calls[1]?.state?.systemPrompt).toBe(
      'You are a fixture agent.',
    );
  });
});

describe('internal state after a run', () => {
  it('keeps tasks created through TaskCreate in state and in the persisted slice', async () => {
    model.enqueue(
      {
        toolCalls: [
          {
            name: 'TaskCreate',
            args: {
              subject: 'Check totals',
              description: 'Add them up',
              activeForm: 'Checking totals',
              metadata: {},
            },
          },
        ],
      },
      { text: 'Done.' },
    );

    const { result, handle } = await run();
    const state = await queryAgentState<FixtureAgentState>(handle);

    expect(state.tasks).toEqual([
      {
        id: expect.any(String),
        subject: 'Check totals',
        description: 'Add them up',
        activeForm: 'Checking totals',
        status: 'pending',
        metadata: {},
        blockedBy: [],
        blocks: [],
      },
    ]);
    expect(threads.persistedState(result.threadId)?.tasks).toEqual([
      [state.tasks[0]?.id, state.tasks[0]],
    ]);
  });

  it('re-resolves the file tree after a refreshFileTree tool returns', async () => {
    model.enqueue(
      {
        toolCalls: [
          {
            name: 'VirtualWrite',
            args: { file_path: '/out/summary.md', content: 'ok' },
          },
        ],
      },
      { text: 'Done.' },
    );

    const { handle } = await run();
    const state = await queryAgentState<FixtureAgentState>(handle);

    expect(state.fileTree?.map((entry) => entry.path)).toEqual([
      '/evidence/invoice.txt',
      '/out/summary.md',
    ]);
    expect(virtualFs.resolveCalls).toHaveLength(2);
  });

  it('refreshes once for a turn with several refreshFileTree calls', async () => {
    model.enqueue(
      {
        toolCalls: [
          {
            name: 'VirtualWrite',
            args: { file_path: '/out/a.md', content: 'a' },
          },
          {
            name: 'VirtualWriteThenFail',
            args: { file_path: '/out/b.md', content: 'b' },
          },
        ],
      },
      { text: 'Done.' },
    );

    const { handle } = await run();
    const state = await queryAgentState<FixtureAgentState>(handle);

    expect(state.fileTree?.map((entry) => entry.path)).toEqual([
      '/evidence/invoice.txt',
      '/out/a.md',
      '/out/b.md',
    ]);
    // Once at session start, once after both calls settled.
    expect(virtualFs.resolveCalls).toHaveLength(2);
  });

  it('re-resolves the file tree after a refreshFileTree tool throws', async () => {
    model.enqueue(
      {
        toolCalls: [
          {
            name: 'VirtualWriteThenFail',
            args: { file_path: '/out/partial.md', content: 'half' },
          },
        ],
      },
      { text: 'Done.' },
    );

    const { handle } = await run();
    const state = await queryAgentState<FixtureAgentState>(handle);

    expect(state.fileTree?.map((entry) => entry.path)).toEqual([
      '/evidence/invoice.txt',
      '/out/partial.md',
    ]);
  });
});

describe('memory', () => {
  const index = (version: string, text: string) => ({
    id: 'control-index',
    path: 'memory/control/MEMORY.md',
    version,
    text,
  });
  const humanPrefixes = (threadId: string) =>
    threads
      .transcript(threadId)
      .entries.filter((entry) => entry.kind === 'human')
      .map((entry) => ('prefix' in entry ? entry.prefix : undefined));

  it('leads the first message of a new thread with the memory block, as a run message', async () => {
    memorySet = { files: [index('v1', 'Dates are DD/MM/YYYY.')] };
    model.enqueue({ text: 'Done.' });

    const { result } = await run({ memory: true });

    expect(humanPrefixes(result.threadId)).toEqual([
      expect.stringMatching(
        /^<run_message>[^<]*<memory>\n[\s\S]*<memory_file path="memory\/control\/MEMORY\.md">\nDates are DD\/MM\/YYYY\.\n<\/memory_file>\n<\/memory><\/run_message>$/,
      ),
    ]);
  });

  it('tells a continued thread nothing when its memory is unchanged, and only the change when it changed', async () => {
    memorySet = { files: [index('v1', 'Dates are DD/MM/YYYY.')] };
    model.enqueue({ text: 'First.' });
    const first = await run({ memory: true });
    const thread = {
      mode: 'continue' as const,
      threadId: first.result.threadId,
    };

    model.enqueue({ text: 'Second.' });
    await run({ memory: true }, { thread });
    memorySet = { files: [index('v2', 'Dates are YYYY-MM-DD.')] };
    model.enqueue({ text: 'Third.' });
    await run({ memory: true }, { thread });

    const [, second, third] = humanPrefixes(first.result.threadId);
    expect(second).toBeUndefined();
    expect(third).toMatch(/^<run_message>[^<]*<memory_changes>\n/);
    expect(third).toContain('Dates are YYYY-MM-DD.');
    expect(third).not.toContain('DD/MM/YYYY');
  });

  it('tells a fork the whole block again when its fork hook cut the message that carried it', async () => {
    memorySet = { files: [index('v1', 'Dates are DD/MM/YYYY.')] };
    model.enqueue({ text: 'First.' });
    const first = await run({ memory: true });
    prepareFork = (entries) =>
      entries.slice(
        0,
        entries.findIndex((entry) => entry.kind === 'human'),
      );
    model.enqueue({ text: 'Second.' });

    const fork = await run(
      { memory: true },
      { thread: { mode: 'fork', threadId: first.result.threadId } },
    );

    expect(humanPrefixes(fork.result.threadId)).toEqual([
      expect.stringMatching(/^<run_message>[^<]*<memory>\n/),
    ]);
  });
});

describe('file change notices', () => {
  const write = (name: string, path: string) => ({
    name,
    args: { file_path: path, content: 'x' },
  });
  const prefixes = (threadId: string) =>
    threads
      .transcript(threadId)
      .entries.filter(
        (entry) => entry.kind === 'human' || entry.kind === 'tool_result',
      )
      .map((entry) => [
        entry.kind === 'tool_result' ? entry.toolName : 'human',
        'prefix' in entry ? entry.prefix : undefined,
      ]);

  it('prefixes the first message of a new thread with the file tree', async () => {
    model.enqueue({ text: 'Done.' });

    const { result } = await run({ fileChanges: 'auto' });

    expect(prefixes(result.threadId)).toEqual([
      [
        'human',
        '<available_files>\nThese are the files available to you:\n/\n└─ evidence/\n   └─ invoice.txt\n</available_files>',
      ],
    ]);
  });

  it('prefixes the first result of the batch that changed the files in auto mode', async () => {
    model.enqueue(
      {
        toolCalls: [
          write('VirtualWrite', '/out/summary.md'),
          { name: 'Note', args: { text: 'a' } },
        ],
      },
      { toolCalls: [{ name: 'Note', args: { text: 'b' } }] },
      { text: 'Done.' },
    );

    const { result } = await run({ fileChanges: 'auto' });

    expect(prefixes(result.threadId).slice(1)).toEqual([
      [
        'VirtualWrite',
        '<file_changes>\nThe files available to you changed since you last saw them:\nAdded:\n/out/summary.md\n</file_changes>',
      ],
      ['Note', undefined],
      ['Note', undefined],
    ]);
  });

  it('prefixes the last result of a sequential batch with the changes an earlier call made', async () => {
    model.enqueue(
      {
        toolCalls: [
          write('VirtualWrite', '/out/summary.md'),
          { name: 'Note', args: { text: 'a' } },
        ],
      },
      { text: 'Done.' },
    );

    const { result } = await run({ fileChanges: 'auto', sequential: true });

    expect(prefixes(result.threadId).slice(1)).toEqual([
      ['VirtualWrite', undefined],
      [
        'Note',
        '<file_changes>\nThe files available to you changed since you last saw them:\nAdded:\n/out/summary.md\n</file_changes>',
      ],
    ]);
  });

  it('holds changes back in manual mode until a notifying call, then reports all of them', async () => {
    model.enqueue(
      { toolCalls: [write('VirtualWrite', '/out/a.md')] },
      { toolCalls: [write('VirtualWriteAndNotify', '/out/b.md')] },
      { text: 'Done.' },
    );

    const { result } = await run({ fileChanges: 'manual' });

    expect(prefixes(result.threadId).slice(1)).toEqual([
      ['VirtualWrite', undefined],
      [
        'VirtualWriteAndNotify',
        '<file_changes>\nThe files available to you changed since you last saw them:\nAdded:\n/out/a.md\n/out/b.md\n</file_changes>',
      ],
    ]);
  });

  it('prefixes a continued thread with only the changes made since its last run', async () => {
    model.enqueue({ text: 'First.' });
    const first = await run({ fileChanges: 'auto' });
    await virtualFs.resolver.createFile('/evidence/receipt.txt', 'paid', {});
    model.enqueue({ text: 'Second.' });

    await run(
      { fileChanges: 'auto' },
      { thread: { mode: 'continue', threadId: first.result.threadId } },
    );

    expect(prefixes(first.result.threadId)[1]).toEqual([
      'human',
      '<file_changes>\nThe files available to you changed since you last saw them:\nAdded:\n/evidence/receipt.txt\n</file_changes>',
    ]);
  });

  it('tells a fork again what a notice its fork hook cut had told', async () => {
    model.enqueue(
      { toolCalls: [write('VirtualWrite', '/out/a.md')] },
      { toolCalls: [write('VirtualWrite', '/out/b.md')] },
      { text: 'First.' },
    );
    const first = await run({ fileChanges: 'auto' });
    // Cut the source back to before its second write.
    prepareFork = (entries) =>
      entries.slice(
        0,
        entries.findIndex(
          (entry) =>
            entry.kind === 'tool_result' && entry.prefix?.includes('/out/b.md'),
        ),
      );
    model.enqueue({ text: 'Second.' });

    const fork = await run(
      { fileChanges: 'auto' },
      { thread: { mode: 'fork', threadId: first.result.threadId } },
    );

    expect(prefixes(fork.result.threadId).slice(-1)).toEqual([
      [
        'human',
        '<file_changes>\nThe files available to you changed since you last saw them:\nAdded:\n/out/b.md\n</file_changes>',
      ],
    ]);
  });

  it('replays a run with file changes configured', async () => {
    model.enqueue(
      {
        toolCalls: [
          write('VirtualWrite', '/out/summary.md'),
          { name: 'Note', args: { text: 'a' } },
        ],
      },
      { text: 'Done.' },
    );
    const { handle } = await run({ fileChanges: 'auto' });

    await expect(worker.replay(handle)).resolves.toBeUndefined();
  });

  it('adds no prefixes without fileChanges', async () => {
    model.enqueue(
      { toolCalls: [write('VirtualWrite', '/out/summary.md')] },
      { toolCalls: [{ name: 'Note', args: { text: 'a' } }] },
      { text: 'Done.' },
    );

    const { result } = await run();

    expect(prefixes(result.threadId)).toEqual([
      ['human', undefined],
      ['VirtualWrite', undefined],
      ['Note', undefined],
    ]);
  });
});

describe('sandbox', () => {
  it('retains the files a tool wrote after the session destroyed the sandbox', async () => {
    model.enqueue(
      {
        toolCalls: [
          {
            name: 'FileWrite',
            args: { file_path: '/out/report.md', content: '# r' },
          },
        ],
      },
      { text: 'Done.' },
    );

    const { result } = await run();

    expect(sandboxes.live()).toEqual([]);
    expect(sandboxes.destroyed()).toContain(result.sandboxId);
    expect(await sandboxes.files(result.sandboxId)).toEqual({
      '/out/report.md': '# r',
    });
  });

  it('exposes the live sandbox and the state while the run is in progress', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    model.enqueue(
      {
        toolCalls: [
          {
            name: 'FileWrite',
            args: { file_path: '/out/live.txt', content: 'live' },
          },
        ],
      },
      async () => {
        await released;
        return { text: 'Done.' };
      },
    );

    const handle = await worker.start('FixtureAgent', {
      args: [{ prompt: 'Live.' }],
    });
    try {
      // The blocked call is the second one, made only once the first turn's
      // tool result is in the thread.
      await vi.waitFor(
        () =>
          expect(threads.log.some((op) => op.op === 'appendToolResult')).toBe(
            true,
          ),
        { timeout: 20_000 },
      );
      const state = await waitForAgentState<FixtureAgentState>(
        handle,
        (s) => s.turns >= 1,
      );
      expect(state.status).toBe('RUNNING');
      const [sandboxId] = sandboxes.live();
      expect(sandboxId).toBeDefined();
      expect(await sandboxes.files(sandboxId)).toEqual({
        '/out/live.txt': 'live',
      });
    } finally {
      // Always let the run finish, or it consumes the next test's script.
      release();
      await handle.result().catch(() => undefined);
    }
    await expect(handle.result()).resolves.toMatchObject({
      finalText: 'Done.',
    });
  });

  it('rejects waitForAgentState naming the last state when the predicate never holds', async () => {
    model.enqueue({ text: 'Done.' });
    const { handle } = await run();

    // The budget has to cover the first query's replay on a loaded runner,
    // or the timeout fires before any state is read.
    await expect(
      waitForAgentState(handle, () => false, {
        timeoutMs: 2_000,
        intervalMs: 20,
      }),
    ).rejects.toThrow(
      /not met within 2000ms .* \(last: status COMPLETED, turn 1/,
    );
  });
});

describe('rewind and subagents', () => {
  it('truncates the thread from the rewound assistant message and reuses its id', async () => {
    model.enqueue(
      { text: 'first', toolCalls: [{ name: 'Rewind', args: {} }] },
      { text: 'second' },
    );

    const { result } = await run();

    const assistantIds = model.calls.map((c) => c.config.assistantMessageId);
    expect(assistantIds[0]).toBe(assistantIds[1]);
    const truncations = threads.log
      .filter((op) => op.op === 'truncateThread')
      .map((op) => op.args[1]);
    expect(truncations).toEqual([assistantIds[0], assistantIds[0]]);
    const entries = threads.transcript(result.threadId).entries;
    expect(entries.map((e) => e.kind)).toEqual(['system', 'human', 'agent']);
    // The retried turn replaced the rewound one under the same id, so the
    // surviving agent entry is the second response, not a deduplicated first.
    const agent = entries[2];
    expect(agent?.kind === 'agent' && agent.id).toBe(assistantIds[0]);
    expect(
      agent?.kind === 'agent' &&
        (agent.message as AnthropicMessage).content[0]?.type === 'text' &&
        ((agent.message as AnthropicMessage).content[0] as { text: string })
          .text,
    ).toBe('second');
    expect(result).toMatchObject({ finalText: 'second', usage: { turns: 2 } });
  });

  it('runs a subagent as a child with its own scope and feeds its result back', async () => {
    model.enqueue(
      {
        toolCalls: [
          {
            name: 'FixtureHelper',
            args: { description: 'ask', prompt: 'What is the total?' },
          },
        ],
      },
      ({ transcript }) => {
        const last = transcript[transcript.length - 1];
        return {
          text:
            last?.kind === 'tool_result' ? String(last.content) : 'no result',
        };
      },
    );
    helperModel.enqueue(
      { toolCalls: [{ name: 'Answer', args: { answer: '42' } }] },
      { text: 'The total is 42.' },
    );

    const { result, handle } = await run();

    expect(helperModel.calls.map((c) => c.config.agentName)).toEqual([
      'FixtureHelper',
      'FixtureHelper',
    ]);
    expect(result.finalText).toContain('The total is 42.');
    expect(threads.threadIds()).toHaveLength(2);
    const children = await env.client.workflow.list({
      query: `ParentWorkflowId = '${handle.workflowId}'`,
    });
    const statuses: unknown[] = [];
    for await (const child of children)
      statuses.push(child.searchAttributes?.agentStatus);
    expect(statuses).toEqual([['COMPLETED']]);
  });
});
