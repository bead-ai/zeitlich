import type { RunAnalysis } from '../../lib/sidecar/types.ts';
import {
  type AgentTestEnvironment,
  type AgentTestWorker,
  createAgentTestEnvironment,
  createScriptedModel,
  createScriptedSidecar,
  createThreadRecorder,
  type ScriptedModelContext,
} from '../index.ts';
import {
  HOLDING_QUERY,
  RELEASE_TOOL_SIGNAL,
  SEND_MESSAGE_UPDATE,
  type SendMessageAgentResult,
  type SendMessageInput,
  type SidecarAgentInput,
  type SidecarAgentResult,
  type SidecarFixtureActivities,
  STOP_UPDATE,
} from './fixtures/session-extensions-workflows.ts';

import type { WorkflowHandle } from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { fileURLToPath } from 'node:url';

const workflowsPath = fileURLToPath(
  new URL('./fixtures/session-extensions-workflows.ts', import.meta.url),
);

const SEND_MESSAGE_WORKFLOW = 'SendMessageAgent';
const SIDECAR_WORKFLOW = 'SidecarAgent';

const threads = createThreadRecorder();
const model = createScriptedModel({
  threads,
});
const sidecar = createScriptedSidecar({ threads });
const recordRun = vi.fn<SidecarFixtureActivities['recordRun']>(
  async () => undefined,
);

let env: AgentTestEnvironment;
let worker: AgentTestWorker;

beforeAll(async () => {
  env = await createAgentTestEnvironment();
  worker = await env.worker({
    workflowsPath,
    activities: {
      ...model.createActivities(SEND_MESSAGE_WORKFLOW),
      ...threads.createActivities('anthropic', SEND_MESSAGE_WORKFLOW),
      ...model.createActivities(SIDECAR_WORKFLOW, {
        client: env.client.workflow,
      }),
      ...sidecar.createActivities(SIDECAR_WORKFLOW, {
        client: env.client.workflow,
      }),
      ...threads.createActivities('anthropic', SIDECAR_WORKFLOW),
      recordRun,
    } satisfies SidecarFixtureActivities & Record<string, unknown>,
  });
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

beforeEach(() => {
  model.reset();
  sidecar.reset();
  threads.reset();
  recordRun.mockClear();
});

describe('session sendMessage & stop', () => {
  let handle: WorkflowHandle | undefined;
  const releases: Array<() => void> = [];

  afterEach(async () => {
    for (const release of releases.splice(0)) release();
    if (handle && (await handle.describe()).status.name === 'RUNNING') {
      await handle.terminate('test finished');
    }
    handle = undefined;
  });

  /**
   * A model call that holds until released, then writes its response to the
   * thread itself, as the Anthropic invoker does, and answers with it.
   */
  function heldCall(text: string) {
    let reached!: () => void;
    let release!: () => void;
    let finished!: () => void;
    const entered = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const done = new Promise<void>((resolve) => {
      finished = resolve;
    });
    releases.push(release);
    return {
      respond: async ({ config }: ScriptedModelContext) => {
        reached();
        await released;
        await threads.ops.appendAgentMessage(
          config.threadId,
          config.assistantMessageId,
          { role: 'assistant', content: [{ type: 'text', text }] },
          config.threadKey,
        );
        finished();
        return { text };
      },
      entered,
      release,
      done,
    };
  }

  const send = (h: WorkflowHandle, input: SendMessageInput) =>
    h.executeUpdate<{ taken: boolean }, [SendMessageInput]>(
      SEND_MESSAGE_UPDATE,
      { args: [input] },
    );

  const stop = (h: WorkflowHandle) => h.executeUpdate<void, []>(STOP_UPDATE);

  /** Who said what after the system prompt, with each message's text. */
  function transcript(threadId: string): string[] {
    const text = (content: unknown): string =>
      typeof content === 'string'
        ? content
        : (content as { text?: string }[]).map((block) => block.text).join('');
    return threads.transcript(threadId).entries.flatMap((entry) => {
      if (entry.kind === 'human') return [`human: ${text(entry.content)}`];
      if (entry.kind === 'agent') {
        const { content } = entry.message as { content: unknown };
        return [`agent: ${text(content)}`];
      }
      return [];
    });
  }

  it('interrupts a running model call: its response is discarded, even when it lands late, and the call is made again with the message', async () => {
    const stale = heldCall('stale answer');
    model.enqueue(stale.respond, { text: 'answered the interruption' });

    handle = await worker.start(SEND_MESSAGE_WORKFLOW, {
      args: [{ prompt: 'start' }],
    });
    await stale.entered;
    expect(
      await send(handle, { text: 'stop, do this', delivery: 'interrupt' }),
    ).toEqual({ taken: true });
    // The run ends without waiting on the interrupted call.
    const result = (await handle.result()) as SendMessageAgentResult;
    stale.release();
    await stale.done;

    expect(result).toEqual(
      expect.objectContaining({ exitReason: 'completed', undelivered: 0 }),
    );
    expect(transcript(result.threadId)).toEqual([
      'human: start',
      'human: stop, do this',
      'agent: answered the interruption',
    ]);
  });

  it('queues a message until the answer in progress is finished', async () => {
    const first = heldCall('first answer');
    model.enqueue(first.respond, { text: 'second answer' });

    handle = await worker.start(SEND_MESSAGE_WORKFLOW, {
      args: [{ prompt: 'start' }],
    });
    await first.entered;
    expect(
      await send(handle, { text: 'and then?', delivery: 'queue' }),
    ).toEqual({ taken: true });
    first.release();
    const result = (await handle.result()) as SendMessageAgentResult;

    expect(transcript(result.threadId)).toEqual([
      'human: start',
      'agent: first answer',
      'human: and then?',
      'agent: second answer',
    ]);
  });

  it('cancels a running model call, discards its late response and parks without another call', async () => {
    const stale = heldCall('stale answer');
    model.enqueue(stale.respond, { text: 'never asked' });

    handle = await worker.start(SEND_MESSAGE_WORKFLOW, {
      args: [{ prompt: 'start' }],
    });
    await stale.entered;
    await stop(handle);
    const result = (await handle.result()) as SendMessageAgentResult;
    stale.release();
    await stale.done;

    expect(result).toEqual(
      expect.objectContaining({
        exitReason: 'waiting_for_input',
        undelivered: 0,
      }),
    );
    expect(transcript(result.threadId)).toEqual(['human: start']);
    expect(model.remaining()).toBe(1);
  });

  it('lets a running tool finish and keep its result, then parks without another call', async () => {
    model.enqueue(
      { text: 'Holding.', toolCalls: [{ name: 'Hold', args: {} }] },
      { text: 'never asked' },
    );

    handle = await worker.start(SEND_MESSAGE_WORKFLOW, {
      args: [{ prompt: 'start' }],
    });
    const running = handle;
    await expect
      .poll(() => running.query<boolean>(HOLDING_QUERY), { timeout: 10_000 })
      .toBe(true);
    await stop(handle);
    await handle.signal(RELEASE_TOOL_SIGNAL);
    const result = (await handle.result()) as SendMessageAgentResult;

    expect(result.exitReason).toBe('waiting_for_input');
    expect(
      threads
        .transcript(result.threadId)
        .entries.filter((entry) => entry.kind === 'tool_result'),
    ).toEqual([expect.objectContaining({ toolName: 'Hold', content: 'held' })]);
    expect(model.remaining()).toBe(1);
  });
});

describe('a run with the sidecar analyser beside it', () => {
  const runSidecar = (input: Partial<SidecarAgentInput> = {}) =>
    worker.execute<SidecarAgentResult>(SIDECAR_WORKFLOW, {
      args: [{ prompt: 'Mark a, then finish.', ...input }],
    });

  it('notes each committed turn on the thread, then leaves the final analysis with its map', async () => {
    model.enqueue(
      { text: 'Marking.', toolCalls: [{ name: 'Mark', args: { value: 'a' } }] },
      { text: 'Done.' },
    );
    sidecar.enqueue(
      ({ input, transcript, final }) => {
        expect(final).toBe(false);
        expect(input.withMap).toBeUndefined();
        expect(transcript.map((entry) => entry.kind)).toEqual([
          'system',
          'human',
          'agent',
          'tool_result',
        ]);
        return { text: 'Turn one marked a.', model: 'anthropic:cheap' };
      },
      ({ final }) => {
        expect(final).toBe(false);
        return 'Turn two finished.';
      },
      ({ input, final, transcript }) => {
        expect(final).toBe(true);
        expect(input.withMap).toBe(true);
        expect(
          transcript.filter((entry) => entry.kind === 'agent'),
        ).toHaveLength(2);
        return JSON.stringify({
          summary: {
            abstract: 'Marked a and finished.',
            outcome: 'Completed as asked.',
            phases: [
              { kind: 'act', fromTurn: 1, toTurn: 1, text: 'Marked a.' },
              { kind: 'report', fromTurn: 2, toTurn: 2, text: 'Said done.' },
            ],
          },
          findings: [
            {
              category: 'wasted_effort',
              severity: 'low',
              summary: 'Nothing needed marking.',
              evidence: [{ turn: 1, quote: 'Marking.' }],
              confidence: 0.4,
            },
          ],
        });
      },
    );

    const { result, handle } = await runSidecar();

    expect(result.exitReason).toBe('completed');
    // Every call carried the agent's own state and the same thread.
    expect(
      sidecar.calls.map((call) => [
        call.input.threadId,
        call.input.agentName,
        call.state?.systemPrompt,
      ]),
    ).toEqual(
      Array.from({ length: 3 }, () => [
        result.threadId,
        'SidecarAgent',
        'You are a fixture agent with a sidecar.',
      ]),
    );
    expect(sidecar.calls[0]?.input.instruction).toContain(
      "the assistant's latest turn (",
    );
    expect(sidecar.calls[1]?.input.instruction).toContain(
      "the assistant's latest turn (",
    );
    expect(sidecar.calls.map((call) => call.turns)).toEqual([1, 2, 2]);
    expect(sidecar.calls[0]?.input.throughMessageId).toBe(
      sidecar.calls[0]?.transcript.find((entry) => entry.kind === 'agent')?.id,
    );

    const { runId } = await handle.describe();
    const analysis = result.analysis as RunAnalysis;
    expect(analysis).toMatchObject({
      v: 2,
      execution: { workflowId: handle.workflowId, runId },
      thread: { threadKey: 'messages', threadId: result.threadId },
      agentName: 'SidecarAgent',
      workflowType: 'SidecarAgent',
      threadMode: 'new',
      status: 'COMPLETED',
      exitReason: 'completed',
      turns: 2,
      summary: { abstract: 'Marked a and finished.', model: 'anthropic:cheap' },
      findings: [{ category: 'wasted_effort', evidence: [{ turn: 1 }] }],
      entries: [
        { fromTurn: 1, toTurn: 1, text: 'Turn one marked a.' },
        { fromTurn: 2, toTurn: 2, text: 'Turn two finished.' },
      ],
      entriesDropped: 0,
      analysisStatus: 'complete',
      model: 'anthropic:cheap',
      map: { turnsTotal: 2, tools: [{ key: 'Mark', count: 1 }] },
      counts: { turns: 2, toolCalls: 1 },
    });
    expect(analysis.map?.turns.map((turn) => turn.tools)).toMatchObject([
      [{ tool: 'Mark', status: 'ok' }],
      [],
    ]);

    // The same record reached the host and the thread's persisted state.
    expect(recordRun).toHaveBeenCalledTimes(1);
    expect(recordRun.mock.calls[0]?.[0].analysis).toEqual(analysis);
    expect(threads.persistedState(result.threadId)?.sidecar).toEqual({
      v: 1,
      entries: analysis.entries,
      dropped: 0,
      analysis,
    });
  });

  it('keeps the notes and skips the final call when told to', async () => {
    model.enqueue({ text: 'Done at once.' });

    const { result } = await runSidecar({ noFinal: true });

    expect(sidecar.calls.map((call) => call.final)).toEqual([false]);
    expect(result.analysis).toMatchObject({
      analysisStatus: 'no_final',
      entries: [{ fromTurn: 1, toTurn: 1 }],
    });
    expect(result.analysis).not.toHaveProperty('summary');
    expect(result.analysis).not.toHaveProperty('map');
    expect(recordRun.mock.calls[0]?.[0].analysis).toEqual(result.analysis);
  });

  it('lets the run finish when a sidecar call fails, and keeps a final answer that does not parse', async () => {
    model.enqueue({ text: 'Done.' });
    sidecar.enqueue(
      () => {
        throw ApplicationFailure.nonRetryable('provider down');
      },
      'not json',
      'still not json',
      'nor is this',
    );

    const { result } = await runSidecar();

    expect(result.exitReason).toBe('completed');
    expect(sidecar.calls.map((call) => call.final)).toEqual([true, true, true]);
    expect(sidecar.calls[1]?.input.instruction).toContain(
      'could not be read as JSON',
    );
    expect(sidecar.calls.map((call) => call.input.requireTool)).toEqual([
      undefined,
      undefined,
      'sidecar_submit_analysis',
    ]);
    expect(result.analysis).toMatchObject({
      analysisStatus: 'no_final',
      finalText: 'still not json',
      entries: [],
    });
    expect(result.analysis).toHaveProperty('map');
  });
});
