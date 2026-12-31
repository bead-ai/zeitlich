import { createReadGate } from '../run-reader/read-gate.ts';
import { createMemoryRunTimelineCache } from '../run-timeline/cache.ts';
import type {
  TranscriptReader,
  TranscriptStep,
} from '../run-timeline/transcript.ts';
import { createMemoryColdStore } from '../thread/test-utils.ts';
import { createMemberTimelineReader } from './timelines.ts';
import type { MemberTimeline, RunGroupMember } from './types.ts';

import { describe, expect, it } from 'vitest';

/** A reader whose stored messages are the steps themselves. */
const stepReader: TranscriptReader = {
  adapter: 'steps',
  read: (messages) => messages as TranscriptStep[],
};

const steps: TranscriptStep[] = [
  { kind: 'system', text: 'sys' },
  { kind: 'human', text: 'parent asks' },
  {
    kind: 'assistant',
    messageId: 'p1',
    text: 'parent thinks',
    thinking: 'hmm',
    toolCalls: [],
  },
  { kind: 'human', text: 'child task' },
  { kind: 'assistant', messageId: 'c1', text: 'child works', toolCalls: [] },
  { kind: 'assistant', messageId: 'c2', text: 'child done', toolCalls: [] },
];

const member = (extra: Partial<RunGroupMember> = {}): RunGroupMember => ({
  threadKey: 'messages',
  threadId: 't',
  role: 'root',
  threadKeyAssumed: false,
  writers: [],
  ...extra,
});

describe('createMemberTimelineReader', () => {
  it('reads a thread no reader decodes as one raw entry per message', async () => {
    const coldStore = createMemoryColdStore();
    const stored = [
      JSON.stringify({ id: 'm0', type: 'human', content: 'old question' }),
      JSON.stringify({ id: 'm1', type: 'ai', content: 'old answer' }),
    ];
    await coldStore.write('messages', 't', {
      v: 1,
      messages: stored,
      state: null,
      dedupIds: [],
    });
    const reader = createMemberTimelineReader({
      coldStore,
      readers: [stepReader],
    });

    const { timeline } = await reader.read(member());

    expect(timeline.entries).toMatchObject([
      { kind: 'unreadable', text: stored[0] },
      { kind: 'unreadable', text: stored[1] },
    ]);
    expect(timeline.stats.threads[0]).toMatchObject({ reader: 'raw' });
  });

  it('compiles the whole thread with thinking, and scopes a forked member to its own turns', async () => {
    const coldStore = createMemoryColdStore();
    await coldStore.write('messages', 't', {
      v: 1,
      messages: steps.map((step) => JSON.stringify(step)),
      state: null,
      dedupIds: [],
      adapter: 'steps',
    });
    const reader = createMemberTimelineReader({
      coldStore,
      readers: [stepReader],
    });

    const whole = await reader.read(member());
    expect(whole.timeline.entries).toHaveLength(6);
    expect(whole.timeline.entries[2]).toMatchObject({ thinking: 'hmm' });

    const forked = await reader.read(
      member({
        role: 'subagent',
        source: {
          threadKey: 'messages',
          threadId: 'src',
          forkedAt: 'f',
          byExecution: { workflowId: 'c', runId: 'c-run' },
        },
        writers: [
          {
            execution: { workflowId: 'c', runId: 'c-run' },
            workflowType: 'Sub',
            agentName: 'sub',
            mode: 'fork',
            startedAt: 's',
            sessions: 1,
            assistantMessageIds: { first: 'c1', last: 'c2' },
          },
        ],
      }),
    );
    expect(forked.timeline.entries.map((entry) => entry.kind)).toEqual([
      'system',
      'human',
      'assistant',
      'assistant',
    ]);
    expect(forked.timeline.stats.scope).toBe('run');
  });

  it('reuses a cached timeline only while the thread has not grown', async () => {
    const coldStore = createMemoryColdStore();
    const write = (count: number) =>
      coldStore.write('messages', 't', {
        v: 1,
        messages: steps.slice(0, count).map((step) => JSON.stringify(step)),
        state: null,
        dedupIds: [],
        adapter: 'steps',
      });
    await write(3);
    const cache = createMemoryRunTimelineCache();
    const reader = createMemberTimelineReader({
      coldStore,
      readers: [stepReader],
      cache,
    });
    const first = await reader.read(member());
    const second = await reader.read(member());
    expect(second.timeline).toBe(first.timeline);
    await write(6);
    const third = await reader.read(member());
    expect(third.timeline).not.toBe(first.timeline);
    expect(third.timeline.entries).toHaveLength(6);
    expect(third.timeline.stats.fingerprint).toMatch(/^6:[0-9a-f]{8}$/);

    // A rewound turn replaces a message without changing the count.
    await coldStore.write('messages', 't', {
      v: 1,
      messages: [
        ...steps.slice(0, 5),
        { kind: 'assistant', messageId: 'c2', text: 'redone', toolCalls: [] },
      ].map((step) => JSON.stringify(step)),
      state: null,
      dedupIds: [],
      adapter: 'steps',
    });
    const fourth = await reader.read(member());
    expect(fourth.timeline).not.toBe(third.timeline);
    expect(fourth.timeline.entries[5]).toMatchObject({ text: 'redone' });
  });

  it('keys the cache by the scope a forked member is cut to', async () => {
    const coldStore = createMemoryColdStore();
    await coldStore.write('messages', 't', {
      v: 1,
      messages: steps.map((step) => JSON.stringify(step)),
      state: null,
      dedupIds: [],
      adapter: 'steps',
    });
    const reader = createMemberTimelineReader({
      coldStore,
      readers: [stepReader],
      cache: createMemoryRunTimelineCache(),
    });
    const whole = await reader.read(member());
    const source = {
      threadKey: 'messages',
      threadId: 'src',
      forkedAt: 'f',
      byExecution: { workflowId: 'c', runId: 'c-run' },
    };
    const scoped = await reader.read(
      member({
        role: 'subagent',
        source,
        writers: [
          {
            execution: { workflowId: 'c', runId: 'c-run' },
            workflowType: 'Sub',
            agentName: 'sub',
            mode: 'fork',
            startedAt: 's',
            sessions: 1,
            assistantMessageIds: { first: 'c1', last: 'c2' },
          },
        ],
      }),
    );
    expect(scoped.timeline).not.toBe(whole.timeline);
    expect(scoped.timeline.entries).toHaveLength(4);
  });

  it('returns the sidecar record from the same snapshot, fresh on every read', async () => {
    const coldStore = createMemoryColdStore();
    const write = (entries: number) =>
      coldStore.write('messages', 't', {
        v: 1,
        messages: steps.map((step) => JSON.stringify(step)),
        state: {
          tasks: [],
          custom: {},
          sidecar: {
            v: 1,
            entries: Array.from({ length: entries }, (_, i) => ({
              fromTurn: i + 1,
              toTurn: i + 1,
              text: `turn ${i + 1}`,
              at: 'now',
            })),
            dropped: 0,
          },
        },
        dedupIds: [],
        adapter: 'steps',
      });
    await write(1);
    const reader = createMemberTimelineReader({
      coldStore,
      readers: [stepReader],
      cache: createMemoryRunTimelineCache(),
    });
    const first = await reader.read(member());
    expect(first.sidecar?.entries).toHaveLength(1);
    await write(2);
    const second = await reader.read(member());
    expect(second.timeline).toBe(first.timeline);
    expect(second.sidecar?.entries).toHaveLength(2);
  });

  it('gives a missing thread an empty timeline', async () => {
    const reader = createMemberTimelineReader({
      coldStore: createMemoryColdStore(),
      readers: [stepReader],
    });
    const { timeline } = await reader.read(member());
    expect(timeline.entries).toEqual([]);
    expect(timeline.stats.threads[0]?.source).toBe('missing');
  });
});

describe('createMemberTimelineReader with a gate', () => {
  it('answers each caller with its own member', async () => {
    const reader = createMemberTimelineReader({
      coldStore: createMemoryColdStore(),
      readers: [stepReader],
      gate: createReadGate<MemberTimeline>({ maxConcurrent: 1 }),
    });
    const first = member({ role: 'root' });
    const second = member({ role: 'subagent' });

    const [a, b] = await Promise.all([reader.read(first), reader.read(second)]);

    expect(a.member).toBe(first);
    expect(b.member).toBe(second);
    expect(a.timeline).toBe(b.timeline);
  });
});
