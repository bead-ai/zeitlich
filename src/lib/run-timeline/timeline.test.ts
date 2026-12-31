import {
  capText,
  compileRunTimeline,
  type RunTimelineThread,
} from './timeline.ts';
import {
  GENERIC_TOOL_ERROR_TEXT,
  RAW_TRANSCRIPT_READER,
  type TranscriptReader,
  type TranscriptStep,
} from './transcript.ts';

import { describe, expect, it } from 'vitest';

/** A reader whose "messages" are the steps themselves. */
const stepReader: TranscriptReader = {
  adapter: 'steps',
  read: (messages) => messages as TranscriptStep[],
};

const thread = (
  steps: TranscriptStep[],
  overrides: Partial<RunTimelineThread> = {},
): RunTimelineThread => ({
  threadKey: 'messages',
  threadId: 't1',
  source: 'cold',
  adapter: 'steps',
  messages: steps,
  ...overrides,
});

const call = (id: string, name: string, args: unknown) => ({ id, name, args });

const run: TranscriptStep[] = [
  { kind: 'system', text: 'Be brief.' },
  { kind: 'human', text: 'Do it.' },
  {
    kind: 'assistant',
    text: 'Reading.',
    toolCalls: [call('c1', 'Read', { path: '/a' })],
  },
  { kind: 'tool.result', toolCallId: 'c1', value: 'body' },
  {
    kind: 'assistant',
    toolCalls: [call('c2', 'Read', { path: '/a' }), call('c3', 'Nope', {})],
  },
  {
    kind: 'tool.result',
    toolCallId: 'c2',
    value: JSON.stringify({ error: GENERIC_TOOL_ERROR_TEXT }),
  },
  {
    kind: 'tool.result',
    toolCallId: 'c3',
    value: '{"error": "Invalid tool call for \\"Nope\\": Tool Nope not found"}',
  },
  { kind: 'assistant', text: 'Done.', toolCalls: [] },
];

describe('capText', () => {
  it('never exceeds max, including where the marker gains a digit', () => {
    for (const max of [0, 1, 10, 30, 40, 60]) {
      for (let length = max + 1; length < max + 1_200; length++) {
        expect(capText('x'.repeat(length), max).length).toBeLessThanOrEqual(
          max,
        );
      }
    }
  });

  it('fills max exactly once there is room for the marker', () => {
    const capped = capText('a'.repeat(50) + 'b'.repeat(950), 60);
    expect(capped).toHaveLength(60);
    expect(capped.startsWith('a')).toBe(true);
    expect(capped.endsWith('b')).toBe(true);
  });
});

describe('compileRunTimeline', () => {
  it('numbers entries, pairs results with calls and counts what it sees', () => {
    const timeline = compileRunTimeline([thread(run)], {
      readers: [stepReader],
    });
    expect(
      timeline.entries.map((entry) => [entry.ref, entry.kind, entry.turn]),
    ).toEqual([
      ['e0', 'system', undefined],
      ['e1', 'human', undefined],
      ['e2', 'assistant', 1],
      ['e3', 'tool.call', 1],
      ['e4', 'tool.result', 1],
      ['e5', 'assistant', 2],
      ['e6', 'tool.call', 2],
      ['e7', 'tool.call', 2],
      ['e8', 'tool.result', 2],
      ['e9', 'tool.result', 2],
      ['e10', 'assistant', 3],
    ]);
    expect(timeline.entries[8]).toMatchObject({
      tool: 'Read',
      status: 'error',
      errorHint: 'generic_error',
    });
    expect(timeline.entries[9]).toMatchObject({
      tool: 'Nope',
      status: 'error',
      errorHint: 'unknown_tool',
    });
    expect(timeline.counts).toEqual({
      turns: 3,
      messages: 8,
      toolCalls: 3,
      toolErrorHints: 2,
      toolCallsByTool: { Read: 2, Nope: 1 },
      toolErrorHintsByTool: { Read: 1, Nope: 1 },
      unknownToolCalls: 1,
      assistantTurnsWithoutTools: 1,
      repeatedCalls: [
        expect.objectContaining({
          tool: 'Read',
          count: 2,
          argsPreview: '{"path":"/a"}',
        }),
      ],
    });
    expect(timeline.stats).toMatchObject({
      entriesTotal: 11,
      scope: 'thread',
    });
  });

  it('keeps thinking text only when asked, and counts its length either way', () => {
    const steps: TranscriptStep[] = [
      {
        kind: 'assistant',
        text: 'Done.',
        thinking: 't'.repeat(500),
        toolCalls: [],
      },
    ];
    const counted = compileRunTimeline([thread(steps)], {
      readers: [stepReader],
    });
    expect(counted.entries[0]).toEqual({
      ref: 'e0',
      threadId: 't1',
      kind: 'assistant',
      turn: 1,
      text: 'Done.',
      thinkingChars: 500,
    });
    expect(counted.stats.chars).toBe(5);

    const kept = compileRunTimeline([thread(steps)], {
      readers: [stepReader],
      keepThinking: true,
    });
    expect(kept.entries[0]).toMatchObject({ thinking: 't'.repeat(500) });
    expect(kept.stats.chars).toBe(505);
  });

  describe('on a continued thread', () => {
    // Old request, old answer, then this run: a follow-up request and two
    // turns, then a later run's request and turn appended after it.
    const continued: TranscriptStep[] = [
      { messageId: 's', kind: 'system', text: 'Be brief.' },
      { messageId: 'h1', kind: 'human', text: 'Old request.' },
      {
        messageId: 'old',
        kind: 'assistant',
        text: 'Old answer.',
        toolCalls: [],
      },
      { messageId: 'h2', kind: 'human', text: 'Follow-up request.' },
      {
        messageId: 'a1',
        kind: 'assistant',
        text: 'Reading.',
        toolCalls: [call('c1', 'Read', { path: '/a' })],
      },
      { messageId: 't1', kind: 'tool.result', toolCallId: 'c1', value: 'body' },
      { messageId: 'a2', kind: 'assistant', text: 'Done.', toolCalls: [] },
    ];
    const later: TranscriptStep[] = [
      { messageId: 'h3', kind: 'human', text: 'Later request.' },
      {
        messageId: 'b1',
        kind: 'assistant',
        text: 'Later answer.',
        toolCalls: [],
      },
    ];
    const texts = (entries: { kind: string }[]) =>
      entries.map((entry) =>
        'text' in entry ? `${entry.kind}:${entry.text}` : entry.kind,
      );

    it('keeps the system prompt, the request that opened this run and its turns, by the recorded ids', () => {
      const timeline = compileRunTimeline(
        [
          thread([...continued, ...later], {
            assistantMessageIds: { first: 'a1', last: 'a2' },
          }),
        ],
        { readers: [stepReader] },
      );
      expect(timeline.stats.scope).toBe('run');
      expect(texts(timeline.entries)).toEqual([
        'system:Be brief.',
        'human:Follow-up request.',
        'assistant:Reading.',
        'tool.call',
        'tool.result',
        'assistant:Done.',
      ]);
      expect(timeline.entries.map((entry) => entry.turn)).toEqual([
        undefined,
        undefined,
        1,
        1,
        1,
        2,
      ]);
    });

    it('keeps the opening request of a run whose first answer compacted', () => {
      const compacted = continued.flatMap((step) =>
        step.messageId === 'a1'
          ? [
              {
                messageId: 'a1',
                kind: 'system' as const,
                text: '[context compacted]',
              },
              step,
            ]
          : [step],
      );
      const timeline = compileRunTimeline(
        [
          thread(compacted, {
            assistantMessageIds: { first: 'a1', last: 'a2' },
          }),
        ],
        { readers: [stepReader] },
      );
      expect(texts(timeline.entries).slice(0, 3)).toEqual([
        'system:Be brief.',
        'human:Follow-up request.',
        'system:[context compacted]',
      ]);
    });

    it('keeps the same refs when another run appends to the thread', () => {
      const ids = { first: 'a1', last: 'a2' };
      const options = { readers: [stepReader] };
      const before = compileRunTimeline(
        [thread(continued, { assistantMessageIds: ids })],
        options,
      );
      const after = compileRunTimeline(
        [thread([...continued, ...later], { assistantMessageIds: ids })],
        options,
      );
      expect(after.entries).toEqual(before.entries);
    });

    it('keeps the whole thread when the recorded ids are not in it', () => {
      const timeline = compileRunTimeline(
        [
          thread(continued, {
            assistantMessageIds: { first: 'gone', last: 'gone' },
          }),
        ],
        { readers: [stepReader] },
      );
      expect(timeline.stats.scope).toBe('thread');
      expect(texts(timeline.entries)).toEqual([
        'system:Be brief.',
        'human:Old request.',
        'assistant:Old answer.',
        'human:Follow-up request.',
        'assistant:Reading.',
        'tool.call',
        'tool.result',
        'assistant:Done.',
      ]);
    });
  });

  it('reports a thread it has no reader for, and uses the fallback for an unmarked one', () => {
    const timeline = compileRunTimeline(
      [
        thread(run, { adapter: 'mystery', threadId: 'a' }),
        thread(run.slice(0, 2), { adapter: undefined, threadId: 'b' }),
        thread([], { source: 'missing', threadId: 'c', adapter: undefined }),
      ],
      { readers: [stepReader], fallbackReader: 'steps' },
    );
    expect(timeline.stats.threads).toEqual([
      {
        threadKey: 'messages',
        threadId: 'a',
        source: 'cold',
        adapter: 'mystery',
        messages: 8,
      },
      {
        threadKey: 'messages',
        threadId: 'b',
        source: 'cold',
        reader: 'steps',
        messages: 2,
      },
      {
        threadKey: 'messages',
        threadId: 'c',
        source: 'missing',
        reader: 'steps',
        messages: 0,
      },
    ]);
    expect(timeline.entries.map((entry) => entry.threadId)).toEqual(['b', 'b']);
  });

  it('reads a thread no reader decodes with the unmatched reader', () => {
    const timeline = compileRunTimeline(
      [thread(run.slice(0, 1), { adapter: 'mystery', threadId: 'a' })],
      { readers: [stepReader], unmatchedReader: RAW_TRANSCRIPT_READER },
    );
    expect(timeline.stats.threads[0]).toMatchObject({ reader: 'raw' });
    expect(timeline.entries).toMatchObject([
      { kind: 'unreadable', text: JSON.stringify(run[0]) },
    ]);
  });
});
