import type { PersistedThreadState } from '../lib/state/types.ts';
import type { RunAgentConfig } from '../lib/types.ts';
import type { AnthropicMessage } from './messages.ts';
import {
  createScriptedModel,
  SCRIPT_EXHAUSTED_TYPE,
} from './scripted-model.ts';
import { createThreadRecorder } from './thread-recorder.ts';

import { describe, expect, it } from 'vitest';

describe('createScriptedModel', () => {
  const config = (assistantMessageId = 'a1'): RunAgentConfig => ({
    threadId: 't',
    agentName: 'Agent',
    assistantMessageId,
  });

  it('answers from the queue before the responder, with ids on the tool calls', async () => {
    const model = createScriptedModel({
      turns: [{ text: 'first', toolCalls: [{ name: 'Tool', args: { a: 1 } }] }],
      respond: () => ({ text: 'from responder' }),
    });
    const run = model.createActivities('agent').runAgent;

    const first = await run(config());
    const second = await run(config('a2'));

    expect(first.rawToolCalls).toEqual([
      { id: 'toolu_1_1', name: 'Tool', args: { a: 1 } },
    ]);
    expect(first.message.content).toEqual([
      { type: 'text', text: 'first', citations: null },
      {
        type: 'tool_use',
        id: 'toolu_1_1',
        name: 'Tool',
        input: { a: 1 },
        caller: { type: 'direct' },
      },
    ]);
    expect(first.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(second.message.stop_reason).toBe('end_turn');
    expect(
      model.calls.map((c) => [c.turn, c.response.message.content.length]),
    ).toEqual([
      [1, 2],
      [2, 1],
    ]);
  });

  it('fails non-retryably, naming the scope and call, when nothing is scripted', async () => {
    const model = createScriptedModel({ turns: [{ text: 'only' }] });
    const run = model.createActivities('myAgent').runMyAgent;
    await run(config());

    await expect(run(config('a2'))).rejects.toMatchObject({
      type: SCRIPT_EXHAUSTED_TYPE,
      nonRetryable: true,
      message: expect.stringMatching(
        /"Agent" \(runMyAgent\) has nothing for call #2/,
      ),
    });
  });

  it('truncates the recorder from the assistant id before answering and shows the transcript', async () => {
    const threads = createThreadRecorder();
    await threads.ops.appendHumanMessage('t', 'h1', 'hi');
    await threads.ops.appendAgentMessage('t', 'a1', { stale: true });
    const seen: string[][] = [];
    const model = createScriptedModel({
      threads,
      respond: ({ transcript }) => {
        seen.push(transcript.map((e) => e.kind));
        return { text: 'ok' };
      },
    });
    const run = model.createActivities('agent').runAgent;

    await run(config('a1'));

    expect(seen).toEqual([['human']]);
    expect(threads.log.map((op) => op.op)).toEqual([
      'appendHumanMessage',
      'appendAgentMessage',
      'truncateThread',
    ]);
    expect(threads.log[2]?.args).toEqual(['t', 'a1', undefined]);
  });

  it('uses a scripted message verbatim and forwards the model route', async () => {
    const message = { id: 'custom' } as unknown as AnthropicMessage;
    const model = createScriptedModel({
      turns: [{ message, modelRoute: 'fallback' }],
    });
    const run = model.createActivities('agent').runAgent;

    await expect(run(config())).resolves.toEqual({
      message,
      rawToolCalls: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      modelRoute: 'fallback',
    });
  });
  it("reports a scripted message's text blocks as the response text", async () => {
    const message = {
      content: [
        { type: 'text', text: 'first ' },
        { type: 'tool_use', id: 'toolu_1', name: 'Noop', input: {} },
        { type: 'text', text: 'second' },
      ],
    } as unknown as AnthropicMessage;
    const model = createScriptedModel({ turns: [{ message }] });
    const run = model.createActivities('agent').runAgent;

    await expect(run(config())).resolves.toMatchObject({
      text: 'first second',
    });
  });
});

describe('createThreadRecorder', () => {
  const state: PersistedThreadState = { tasks: [], custom: { marker: 'a' } };

  it('reports the adapter id it was registered under from loadThreadState', async () => {
    const activities = createThreadRecorder().createActivities('openai', 'x');
    const load = activities.openaiXLoadThreadState as (
      threadId: string,
    ) => Promise<{ adapter: string; state: unknown }>;

    await expect(load('t')).resolves.toEqual({
      adapter: 'openai',
      state: null,
    });
  });

  it('starts the thread over on a system message and ignores a repeated append id', async () => {
    const { ops, transcript } = createThreadRecorder();

    await ops.appendHumanMessage('t', 'h0', 'stale');
    await ops.appendSystemMessage('t', 's', 'prompt');
    await ops.appendHumanMessage('t', 'h1', 'hello');
    await ops.appendHumanMessage('t', 'h1', 'hello again');

    expect(transcript('t').entries).toEqual([
      { kind: 'system', id: 's', content: 'prompt' },
      { kind: 'human', id: 'h1', content: 'hello' },
    ]);
  });

  it('truncates from a message id and ignores an unknown one', async () => {
    const { ops, transcript } = createThreadRecorder();
    await ops.appendHumanMessage('t', 'h1', 'a');
    await ops.appendAgentMessage('t', 'a1', { text: 'b' });
    await ops.appendToolResult('r1', {
      threadId: 't',
      toolCallId: 'c1',
      toolName: 'Tool',
      content: 'c',
    });

    await ops.truncateThread('t', 'missing');
    expect(transcript('t').entries).toHaveLength(3);

    await ops.truncateThread('t', 'a1');
    expect(transcript('t').entries).toEqual([
      { kind: 'human', id: 'h1', content: 'a' },
    ]);
  });

  it('discards a message and refuses its id from then on', async () => {
    const { ops, transcript } = createThreadRecorder();
    await ops.appendHumanMessage('t', 'h1', 'a');
    await ops.appendAgentMessage('t', 'a1', { text: 'b' });

    await ops.discardMessage('t', 'a1');
    await ops.appendAgentMessage('t', 'a1', { text: 'b' });
    await ops.discardMessage('t', 'a2');
    await ops.appendAgentMessage('t', 'a2', { text: 'c' });

    expect(transcript('t').entries).toEqual([
      { kind: 'human', id: 'h1', content: 'a' },
    ]);
  });

  it('forks messages and state into the target and remembers the source', async () => {
    const { ops, transcript } = createThreadRecorder();
    await ops.appendHumanMessage('src', 'h1', 'a');
    await ops.saveThreadState('src', state);

    await ops.forkThread('src', 'dst');
    await ops.appendHumanMessage('dst', 'h2', 'b');

    expect(transcript('dst')).toEqual({
      threadId: 'dst',
      threadKey: 'messages',
      entries: [
        { kind: 'human', id: 'h1', content: 'a' },
        { kind: 'human', id: 'h2', content: 'b' },
      ],
      state,
      forkedFrom: 'src',
    });
    expect(transcript('src').entries).toHaveLength(1);
  });

  it('fails a fork of a thread that was never written as non-retryable', async () => {
    const { ops } = createThreadRecorder();

    await expect(ops.forkThread('ghost', 'dst')).rejects.toMatchObject({
      type: 'testing.thread_missing',
      nonRetryable: true,
    });
  });

  it('keys threads by thread key and logs every op in order', async () => {
    const recorder = createThreadRecorder();
    await recorder.ops.appendHumanMessage('t', 'h1', 'a', 'other');
    await recorder.ops.saveThreadState('t', state, 'other');

    expect(() => recorder.transcript('t')).toThrow(/no thread "t"/);
    expect(recorder.persistedState('t', 'other')).toEqual(state);
    expect(recorder.log.map((op) => [op.op, op.threadKey])).toEqual([
      ['appendHumanMessage', 'other'],
      ['saveThreadState', 'other'],
    ]);
  });
});
