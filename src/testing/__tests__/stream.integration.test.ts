import { decodeFailure } from '../../errors-temporal/index.ts';

import type { ActionLogEntry } from '../../lib/action-log/types.ts';
import { CONVERSATION_CLOSED_TAG } from '../../lib/conversation/conversation.ts';
import type { ConversationOutcome } from '../../lib/conversation/types.ts';
import { readAgentRun } from '../../lib/run-reader/read-agent-run.ts';
import { createAgentStreamClient } from '../../lib/stream/client.ts';
import type {
  AgentStreamEntry,
  ThreadStreamItem,
} from '../../lib/stream/types.ts';
import type { ColdThreadStore } from '../../lib/thread/cold-store.ts';
import {
  type AgentTestEnvironment,
  type AgentTestWorker,
  type AnthropicMessage,
  coldStoreFromRecorder,
  createAgentTestEnvironment,
  createScriptedModel,
  createThreadRecorder,
  type ThreadRecorder,
} from '../index.ts';
import {
  ADVANCE_SIGNAL,
  type ConversationAgentInput,
  type EditsItem,
  type HostTopicAgentInput,
  MAX_MESSAGE_CHARS,
  type NotingConversationOutcome,
  RECORDED_SIGNAL,
  RECORDING_QUERY,
  SEND_MESSAGE_UPDATE,
  STATE_QUERY,
  STATUS_TOPIC,
  STOP_UPDATE,
  STOPPED_NOTE,
  type StatusAgentInput,
  type StatusAgentResult,
  type StatusItem,
  type StreamAgentInput,
  type StreamAgentResult,
} from './fixtures/stream-workflows.ts';

import type { WorkflowHandle } from '@temporalio/client';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { fileURLToPath } from 'node:url';

const workflowsPath = fileURLToPath(
  new URL('./fixtures/stream-workflows.ts', import.meta.url),
);

const CONVERSATION_WORKFLOW = 'ConversationAgent';
const RECORDING_WORKFLOW = 'RecordingConversationAgent';
const NOTING_WORKFLOW = 'NotingConversationAgent';

const threads = createThreadRecorder();
const model = createScriptedModel({
  threads,
});

let env: AgentTestEnvironment;
let worker: AgentTestWorker;

beforeAll(async () => {
  env = await createAgentTestEnvironment();
  worker = await env.worker({
    workflowsPath,
    activities: {
      ...model.createActivities('StreamAgent', { client: env.client.workflow }),
      ...threads.createActivities('anthropic', 'StreamAgent'),
      ...model.createActivities('HostTopicAgent', {
        client: env.client.workflow,
      }),
      ...threads.createActivities('anthropic', 'HostTopicAgent'),
      ...model.createActivities(CONVERSATION_WORKFLOW),
      ...threads.createActivities('anthropic', CONVERSATION_WORKFLOW),
      ...model.createActivities(RECORDING_WORKFLOW),
      ...threads.createActivities('anthropic', RECORDING_WORKFLOW),
      ...model.createActivities(NOTING_WORKFLOW),
      ...threads.createActivities('anthropic', NOTING_WORKFLOW),
    },
  });
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

beforeEach(() => {
  model.reset();
  threads.reset();
});

const start = (workflowInput?: {
  thread: { mode: 'continue'; threadId: string };
}): Promise<WorkflowHandle> =>
  worker.start('StreamAgent', {
    args: [{ prompt: 'Stream it.' } satisfies StreamAgentInput, workflowInput],
  });

const finish = async (handle: WorkflowHandle): Promise<StreamAgentResult> => {
  await handle.signal('release');
  return (await handle.result()) as StreamAgentResult;
};

const streamOf = (handle: WorkflowHandle) =>
  createAgentStreamClient(env.client, handle.workflowId, {
    pollCooldown: '10 milliseconds',
  });

/** Reads `topic` until `done` says the run has published enough. */
async function readUntil<T>(
  records: AsyncGenerator<{ offset: number; item: T }, void, unknown>,
  done: (items: T[]) => boolean,
): Promise<{ offset: number; item: T }[]> {
  const seen: { offset: number; item: T }[] = [];
  for await (const record of records) {
    seen.push(record);
    if (done(seen.map((r) => r.item))) break;
  }
  return seen;
}

const sessionEnded = (entries: ActionLogEntry[]): boolean =>
  entries.some((entry) => entry.kind === 'session.end');

const textOf = (item: ThreadStreamItem): string | undefined => {
  if (item.kind !== 'message' || item.role !== 'assistant') return undefined;
  const block = (item.content as AnthropicMessage).content.find(
    (b) => b.type === 'text',
  );
  return block?.type === 'text' ? block.text : undefined;
};

/** The recorder's threads as a cold tier, the way a flush would leave them. */
const coldStoreOf = (recorder: ThreadRecorder): ColdThreadStore =>
  coldStoreFromRecorder(recorder, { adapter: 'anthropic' });

describe('a streaming agent run', () => {
  it('streams its action log as the session records it and replays deterministically', async () => {
    model.enqueue(
      { text: 'Marking.', toolCalls: [{ name: 'Mark', args: { value: 'a' } }] },
      { text: 'Done.' },
    );
    const handle = await start();

    const records = await readUntil(streamOf(handle).actionLog(), sessionEnded);
    const result = await finish(handle);

    expect(records.map((r) => r.item.kind)).toEqual([
      'session.start',
      'turn.start',
      'tool.start',
      'tool.end',
      'turn.end',
      'turn.start',
      'turn.end',
      'session.end',
    ]);
    // Offsets rise through the topic; the thread topic shares the sequence.
    const offsets = records.map((r) => r.offset);
    expect([...offsets].sort((a, b) => a - b)).toEqual(offsets);
    expect(records[0]?.item).toMatchObject({
      kind: 'session.start',
      threadId: result.threadId,
    });
    await expect(worker.replay(handle)).resolves.toBeUndefined();
  });

  it('streams every thread message once its append completed', async () => {
    model.enqueue(
      { text: 'Marking.', toolCalls: [{ name: 'Mark', args: { value: 'a' } }] },
      { text: 'Done.' },
    );
    const handle = await start();

    const records = await readUntil(streamOf(handle).thread(), (readSoFar) =>
      readSoFar.some((item) => textOf(item) === 'Done.'),
    );
    const result = await finish(handle);

    const items = records.map((r) => r.item);
    expect(
      items.map((item) => (item.kind === 'message' ? item.role : item.kind)),
    ).toEqual(['system', 'human', 'assistant', 'tool', 'assistant']);
    // The stream carries the store's ids, so a reader can join the two.
    const stored = threads.transcript(result.threadId).entries;
    expect(
      items.map((item) => item.kind === 'message' && item.messageId),
    ).toEqual(stored.map((entry) => entry.id));
    expect(items[3]).toMatchObject({
      kind: 'message',
      role: 'tool',
      toolName: 'Mark',
      content: 'marked a',
      threadId: result.threadId,
    });
  });

  it('marks a rewound turn so a reader can drop it', async () => {
    model.enqueue(
      { text: 'first', toolCalls: [{ name: 'Rewind', args: {} }] },
      { text: 'second' },
    );
    const handle = await start();

    const records = await readUntil(streamOf(handle).thread(), (readItems) =>
      readItems.some((item) => textOf(item) === 'second'),
    );
    await finish(handle);

    const items = records.map((r) => r.item);
    const first = items.find((item) => textOf(item) === 'first');
    const rewind = items.find((item) => item.kind === 'rewind');
    const second = items.find((item) => textOf(item) === 'second');
    expect(first?.kind === 'message' && first.messageId).toBeTruthy();
    // The retry reuses the rewound turn's id, after the rewind marker.
    expect(rewind).toMatchObject({
      fromMessageId: first?.kind === 'message' && first.messageId,
    });
    expect(second?.kind === 'message' && second.messageId).toBe(
      first?.kind === 'message' && first.messageId,
    );
    expect(items.indexOf(rewind as ThreadStreamItem)).toBeLessThan(
      items.indexOf(second as ThreadStreamItem),
    );
  });

  it('resumes after the last offset a reader saw', async () => {
    model.enqueue({ text: 'Done.' });
    const handle = await start();
    const stream = streamOf(handle);

    const all = await readUntil(stream.thread(), (items) =>
      items.some((item) => textOf(item) === 'Done.'),
    );
    const resumed = await readUntil(
      stream.thread((all[0]?.offset ?? 0) + 1),
      (items) => items.some((item) => textOf(item) === 'Done.'),
    );
    await finish(handle);

    expect(resumed).toEqual(all.slice(1));
  });

  it('answers a query with the items a subscriber gets, open or closed', async () => {
    model.enqueue(
      { text: 'Marking.', toolCalls: [{ name: 'Mark', args: { value: 'a' } }] },
      { text: 'Done.' },
    );
    const handle = await start();
    const stream = streamOf(handle);
    const subscribed = await readUntil(stream.thread(), (items) =>
      items.some((item) => textOf(item) === 'Done.'),
    );
    const actions = await readUntil(stream.actionLog(), sessionEnded);

    const whileOpen = await stream.snapshot({ topics: ['thread'] });
    const firstPage = await stream.page({ topics: ['thread'], limit: 2 });
    await finish(handle);
    // Temporal answers for the closed run by replaying it.
    const afterClose = await stream.snapshot();

    const asRecords = (entries: { offset: number; item: unknown }[]) =>
      entries.map(({ offset, item }) => ({ offset, item }));
    expect(asRecords(whileOpen)).toEqual(subscribed);
    expect(asRecords(firstPage.entries)).toEqual(subscribed.slice(0, 2));
    expect(firstPage.nextOffset).toBe((subscribed[1]?.offset ?? 0) + 1);
    expect(
      asRecords(afterClose.filter((entry) => entry.topic === 'thread')),
    ).toEqual(subscribed);
    expect(
      asRecords(afterClose.filter((entry) => entry.topic === 'action-log')),
    ).toEqual(actions);
  });
});

describe('reading a finished run', () => {
  it('reads the log from the workflow and the messages from the cold store', async () => {
    model.enqueue({ text: 'Done.' });
    const handle = await start();
    const result = await finish(handle);

    const record = await readAgentRun({
      client: env.client,
      workflowId: handle.workflowId,
      coldStore: coldStoreOf(threads),
    });

    expect(record.status).toBe('COMPLETED');
    expect(record.actionLog.source).toBe('query');
    expect(record.actionLog.entries.map((entry) => entry.kind)).toEqual([
      'session.start',
      'turn.start',
      'turn.end',
      'session.end',
    ]);
    // Found from the run's own history: no thread id was passed in.
    expect(record.threads).toEqual([
      {
        threadKey: 'messages',
        threadId: result.threadId,
        source: 'cold',
        adapter: 'anthropic',
        messages: threads.transcript(result.threadId).entries,
      },
    ]);
  });

  it('rebuilds one run’s log from a thread a later run continued', async () => {
    model.enqueue({ text: 'First.' }, { text: 'Second.' });
    const firstHandle = await start();
    const first = await finish(firstHandle);
    const secondHandle = await start({
      thread: { mode: 'continue', threadId: first.threadId },
    });
    await finish(secondHandle);

    const fromQuery = await readAgentRun({
      client: env.client,
      workflowId: firstHandle.workflowId,
      coldStore: coldStoreOf(threads),
    });
    const fromSnapshot = await readAgentRun({
      client: env.client,
      workflowId: firstHandle.workflowId,
      coldStore: coldStoreOf(threads),
      actionLogFrom: 'snapshot',
    });

    expect(fromSnapshot.actionLog.source).toBe('snapshot');
    // The thread's persisted log holds both runs; only the first run's
    // entries come back for it.
    const persisted = threads.persistedState(first.threadId)?.actionLog;
    expect(
      new Set(persisted?.entries.map((entry) => entry.agent.workflowId)),
    ).toEqual(new Set([firstHandle.workflowId, secondHandle.workflowId]));
    expect(fromSnapshot.actionLog.entries).toEqual(fromQuery.actionLog.entries);
    // The second run restored the first run's log into its own buffer; its
    // query answer leaves those entries out.
    const second = await readAgentRun({
      client: env.client,
      workflowId: secondHandle.workflowId,
      coldStore: coldStoreOf(threads),
    });
    expect(second.actionLog.source).toBe('query');
    expect(second.actionLog.entries.length).toBeGreaterThan(0);
    expect(
      second.actionLog.entries.every(
        (entry) => entry.agent.workflowId === secondHandle.workflowId,
      ),
    ).toBe(true);
    expect(
      fromSnapshot.actionLog.entries.every(
        (entry) => entry.agent.workflowId === firstHandle.workflowId,
      ),
    ).toBe(true);
  });

  it('reads a run Temporal no longer has from the threads it was given', async () => {
    model.enqueue({ text: 'Done.' });
    const handle = await start();
    const result = await finish(handle);

    const record = await readAgentRun({
      client: env.client,
      // An id Temporal never saw stands in for a run past retention.
      workflowId: `${handle.workflowId}-aged-out`,
      threads: [{ threadKey: 'messages', threadId: result.threadId }],
      coldStore: coldStoreOf(threads),
    });

    expect(record.status).toBe('UNKNOWN');
    expect(record.actionLog).toEqual({
      entries: [],
      dropped: 0,
      source: 'snapshot',
    });
    expect(record.threads[0]?.source).toBe('cold');
  });

  it('ends a subscription to a closed run instead of waiting', async () => {
    model.enqueue({ text: 'Done.' });
    const handle = await start();
    await finish(handle);

    const records = await readUntil(streamOf(handle).actionLog(), () => false);

    expect(records).toEqual([]);
  });
});

describe('a host topic', () => {
  const startHost = (maxItemChars: number): Promise<WorkflowHandle> =>
    worker.start('HostTopicAgent', {
      args: [
        { prompt: 'Edit it.', maxItemChars } satisfies HostTopicAgentInput,
        undefined,
      ],
    });

  it('streams the host’s items whole, in log order with the thread', async () => {
    model.enqueue(
      {
        text: 'Editing.',
        toolCalls: [{ name: 'Edit', args: { cells: ['A1', 'B2'] } }],
      },
      { text: 'Done.' },
    );
    const handle = await startHost(200);
    const stream = streamOf(handle);

    const records: AgentStreamEntry<'thread' | 'edits'>[] = [];
    for await (const record of stream.subscribe(['thread', 'edits'])) {
      records.push(record);
      if (record.topic === 'thread' && textOf(record.item) === 'Done.') break;
    }
    const snapshot = await stream.snapshot();
    await finish(handle);

    const topics = records.map((record) =>
      record.topic === 'thread' && record.item.kind === 'message'
        ? record.item.role
        : record.topic,
    );
    expect(topics).toEqual([
      'system',
      'human',
      'assistant',
      'edits',
      'tool',
      'assistant',
    ]);
    const [, , , edits, toolResult] = records;
    const editsItem = edits?.item as EditsItem | undefined;
    expect(editsItem).toEqual({
      toolCallId: expect.any(String),
      cells: ['A1', 'B2'],
    } satisfies EditsItem);
    // Post-tool hooks run before the result is appended, so the host item
    // precedes the tool result it shares a call id with.
    expect(toolResult).toMatchObject({
      topic: 'thread',
      item: { toolCallId: editsItem?.toolCallId },
    });
    const offsets = records.map((record) => record.offset);
    expect([...offsets].sort((a, b) => a - b)).toEqual(offsets);
    expect(
      snapshot.map(({ offset, topic, item }) => ({ offset, topic, item })),
    ).toEqual(records);
    await expect(worker.replay(handle)).resolves.toBeUndefined();
  });

  it('fails the run instead of truncating an item over the topic cap', async () => {
    model.enqueue(
      {
        text: 'Editing.',
        toolCalls: [{ name: 'Edit', args: { cells: ['x'.repeat(50)] } }],
      },
      { text: 'Done.' },
    );
    const handle = await startHost(20);

    await expect(handle.result()).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/over its cap of 20/) },
    });
  });
});

describe('streaming workflows and conversations', () => {
  let activeHandle: WorkflowHandle | undefined;

  afterEach(async () => {
    await activeHandle?.terminate('test finished').catch(() => undefined);
    activeHandle = undefined;
  });

  const conversationInput = (
    overrides: Partial<ConversationAgentInput> = {},
  ): ConversationAgentInput => ({
    threadId: `thread-${Math.random().toString(36).slice(2)}`,
    topic: 'projects',
    messages: ['Which projects are open?'],
    resume: false,
    ...overrides,
  });

  const startConversation = async (args: ConversationAgentInput) => {
    activeHandle = await worker.start(CONVERSATION_WORKFLOW, { args: [args] });
    return activeHandle;
  };

  const answered = (h: WorkflowHandle) =>
    h.result() as Promise<ConversationOutcome>;

  /** A model turn that holds until released, so the test can act mid-answer. */
  function heldTurn(text: string) {
    let entered!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      respond: async () => {
        entered();
        await released;
        return { text };
      },
      reached,
      release,
    };
  }

  const kinds = (threadId: string) =>
    threads.transcript(threadId).entries.map((entry) => entry.kind);

  it('keeps a reader on its stream across continue-as-new, offsets and all', async () => {
    const h = await worker.start('StatusAgent', {
      args: [
        { step: 1, steps: 3 } satisfies StatusAgentInput,
        { revision: true },
      ],
    });
    activeHandle = h;

    const seen: { offset: number; item: StatusItem }[] = [];
    for await (const { offset, item } of createAgentStreamClient(
      env.client,
      h.workflowId,
      { pollCooldown: '10 milliseconds' },
    ).subscribe([STATUS_TOPIC])) {
      seen.push({ offset, item: item as StatusItem });
      // Sent to the latest run, which is the one that published the item.
      await env.client.workflow.getHandle(h.workflowId).signal(ADVANCE_SIGNAL);
    }

    expect(seen).toEqual([
      { offset: 0, item: { step: 1 } },
      { offset: 1, item: { step: 2 } },
      { offset: 2, item: { step: 3 } },
    ]);
    // The last run still carries the revision mark the first was started with.
    expect(await env.client.workflow.getHandle(h.workflowId).result()).toEqual({
      step: 3,
      revision: true,
    } satisfies StatusAgentResult);
  });

  it('answers the messages it was started with and ends', async () => {
    model.enqueue({ text: 'Several.' }, { text: 'Two.' });
    const args = conversationInput({
      messages: ['Which projects?', 'And how many?'],
    });

    expect(await answered(await startConversation(args))).toEqual({
      threadId: args.threadId,
      messagesAnswered: 2,
      endReason: 'answered',
      lastAnswer: 'Two.',
    });
  });

  it('continues the thread when a later run resumes it', async () => {
    model.enqueue({ text: 'First.' }, { text: 'Second.' });
    const args = conversationInput();

    await answered(await startConversation(args));
    await answered(
      await startConversation({
        ...args,
        messages: ['And then?'],
        resume: true,
      }),
    );

    expect(kinds(args.threadId)).toEqual(['human', 'agent', 'human', 'agent']);
  });

  it('keeps what a tool put in the host state, into a run that resumes the thread', async () => {
    const note = (text: string) => ({
      toolCalls: [{ name: 'Note', args: { text } }],
    });
    model.enqueue(note('first'), { text: 'Noted.' });
    model.enqueue(note('second'), { text: 'Noted again.' });
    const args = conversationInput();
    const noted = async (run: ConversationAgentInput) => {
      activeHandle = await worker.start(NOTING_WORKFLOW, { args: [run] });
      return (await activeHandle.result()) as NotingConversationOutcome;
    };

    const first = await noted(args);
    const reported = await activeHandle?.query<{ notes: string[] }>(
      STATE_QUERY,
    );
    const resumed = await noted({
      ...args,
      messages: ['And then?'],
      resume: true,
    });

    expect(first.notes).toEqual(['first']);
    expect(reported?.notes).toEqual(['first']);
    expect(resumed.notes).toEqual(['first', 'second']);
  });

  it('answers a message sent mid-answer, reporting it while it waits', async () => {
    const first = heldTurn('First.');
    model.enqueue(first.respond, { text: 'Second.' });
    const args = conversationInput();
    const h = await startConversation(args);
    await first.reached;

    const accepted = await h.executeUpdate(SEND_MESSAGE_UPDATE, {
      args: [{ text: 'And the closed ones?' }],
    });
    const state = await h.query(STATE_QUERY);
    first.release();

    expect(accepted).toEqual({ queued: 1 });
    expect(state).toEqual({
      topic: 'projects',
      threadId: args.threadId,
      status: 'ANSWERING',
      pendingMessages: 1,
      messagesAnswered: 0,
    });
    expect(await answered(h)).toEqual(
      expect.objectContaining({ messagesAnswered: 2, lastAnswer: 'Second.' }),
    );
    expect(kinds(args.threadId)).toEqual(['human', 'agent', 'human', 'agent']);
  });

  it('stops the answer in progress, then answers the message still waiting', async () => {
    const stopped = heldTurn('Never said.');
    model.enqueue(stopped.respond, { text: 'Second.' });
    const args = conversationInput();
    const h = await startConversation(args);
    await stopped.reached;
    await h.executeUpdate(SEND_MESSAGE_UPDATE, {
      args: [{ text: 'And the closed ones?' }],
    });

    const stop = await h.executeUpdate(STOP_UPDATE);
    const outcome = await answered(h);
    stopped.release();

    expect(stop).toEqual({ stopping: true });
    expect(outcome).toEqual(
      expect.objectContaining({ endReason: 'answered', lastAnswer: 'Second.' }),
    );
    // The stopped answer never reached the thread, and the next message
    // continues it.
    expect(kinds(args.threadId)).toEqual(['human', 'human', 'agent']);
    const [first, next] = threads.transcript(args.threadId).entries;
    expect(JSON.stringify(first)).not.toContain(STOPPED_NOTE);
    expect(JSON.stringify(next)).toContain(STOPPED_NOTE);
  });

  it('refuses a message over the cap without touching the run', async () => {
    const turn = heldTurn('Hello.');
    model.enqueue(turn.respond);
    const h = await startConversation(conversationInput());
    await turn.reached;

    await expect(
      h.executeUpdate(SEND_MESSAGE_UPDATE, {
        args: [{ text: 'x'.repeat(MAX_MESSAGE_CHARS + 1) }],
      }),
    ).rejects.toThrow();
    turn.release();

    expect(await answered(h)).toEqual(
      expect.objectContaining({ messagesAnswered: 1 }),
    );
  });

  it('releases a reader following the stream, so the run can end', async () => {
    const turn = heldTurn('Hello.');
    model.enqueue(turn.respond);
    const h = await startConversation(conversationInput());
    await turn.reached;
    const read = (async () => {
      const items: ThreadStreamItem[] = [];
      for await (const { item } of createAgentStreamClient(
        env.client,
        h.workflowId,
        { pollCooldown: '10 milliseconds' },
      ).thread()) {
        items.push(item);
      }
      return items;
    })();
    turn.release();

    expect(await answered(h)).toEqual(
      expect.objectContaining({ endReason: 'answered' }),
    );
    expect(
      (await read).map((item) =>
        item.kind === 'message' ? item.role : item.kind,
      ),
    ).toEqual(['human', 'assistant']);
  });

  it('refuses a message once it has taken its last, while the run still ends', async () => {
    model.enqueue({ text: 'Hello.' });
    const h = await worker.start(RECORDING_WORKFLOW, {
      args: [conversationInput()],
    });
    activeHandle = h;
    await waitFor(() => h.query<boolean>(RECORDING_QUERY).catch(() => false));

    const refused = await h
      .executeUpdate(SEND_MESSAGE_UPDATE, { args: [{ text: 'One more.' }] })
      .then(
        () => undefined,
        (error: unknown) => decodeFailure(error),
      );
    await h.signal(RECORDED_SIGNAL);

    expect(refused).toMatchObject({
      tag: 'Application',
      failure: { tag: CONVERSATION_CLOSED_TAG },
    });
    expect(await answered(h)).toEqual(
      expect.objectContaining({ messagesAnswered: 1, endReason: 'answered' }),
    );
  });
});

async function waitFor(done: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting');
}
