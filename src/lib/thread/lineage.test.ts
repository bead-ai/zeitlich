import {
  emptyLineage,
  forkLineage,
  forkTurnsFrom,
  lineageOpener,
  MAX_LINEAGE_WRITERS,
  mergeLineage,
  resolveRunGroup,
  sameLineage,
  type ThreadLineageWriter,
  updateLineageWriter,
  upsertLineageWriter,
} from './lineage.ts';

import { describe, expect, it } from 'vitest';

const writer = (
  workflowId: string,
  extra: Partial<ThreadLineageWriter> = {},
): ThreadLineageWriter => ({
  execution: { workflowId, runId: `${workflowId}-run` },
  workflowType: 'Agent',
  agentName: 'agent',
  mode: 'new',
  startedAt: '2026-01-01T00:00:00.000Z',
  sessions: 1,
  ...extra,
});

describe('upsertLineageWriter', () => {
  it('appends a new execution and leaves the input alone', () => {
    const ledger = emptyLineage();
    const next = upsertLineageWriter(ledger, writer('a'));
    expect(next.writers.map((entry) => entry.execution.workflowId)).toEqual([
      'a',
    ]);
    expect(ledger.writers).toEqual([]);
  });

  it('merges a second session of the same execution: counts, id range, end fields', () => {
    const first = upsertLineageWriter(
      emptyLineage(),
      writer('a', {
        assistantMessageIds: { first: 'm1', last: 'm2' },
        endedAt: 't1',
        exitReason: 'completed',
      }),
    );
    const second = upsertLineageWriter(
      first,
      writer('a', {
        mode: 'continue',
        assistantMessageIds: { first: 'm5', last: 'm6' },
        endedAt: 't2',
        exitReason: 'max_turns',
        status: 'RUNNING',
      }),
    );
    expect(second.writers).toHaveLength(1);
    expect(second.writers[0]).toMatchObject({
      mode: 'new',
      sessions: 2,
      assistantMessageIds: { first: 'm1', last: 'm6' },
      endedAt: 't2',
      exitReason: 'max_turns',
      status: 'RUNNING',
    });
  });

  it('tells executions apart by run id as well as workflow id', () => {
    const ledger = upsertLineageWriter(
      upsertLineageWriter(emptyLineage(), writer('a')),
      { ...writer('a'), execution: { workflowId: 'a', runId: 'later' } },
    );
    expect(ledger.writers).toHaveLength(2);
  });

  it('drops the oldest writer past the bound and counts it', () => {
    let ledger = emptyLineage();
    for (let index = 0; index <= MAX_LINEAGE_WRITERS; index++) {
      ledger = upsertLineageWriter(ledger, writer(`w${index}`));
    }
    expect(ledger.writers).toHaveLength(MAX_LINEAGE_WRITERS);
    expect(ledger.writers[0]?.execution.workflowId).toBe('w1');
    expect(ledger.dropped).toBe(1);
    expect(lineageOpener(ledger)).toBeUndefined();
  });
});

describe('forkLineage', () => {
  it('starts a fresh ledger that points at the source', () => {
    const source = {
      threadKey: 'messages',
      threadId: 'src',
      forkedAt: 't',
      byExecution: { workflowId: 'b', runId: 'b-run' },
    };
    const ledger = forkLineage(source, writer('b', { mode: 'fork' }));
    expect(ledger).toEqual({
      v: 1,
      source,
      writers: [writer('b', { mode: 'fork' })],
      dropped: 0,
    });
    expect(lineageOpener(ledger)?.execution.workflowId).toBe('b');
  });
});

describe('updateLineageWriter', () => {
  it('patches only the named execution', () => {
    const ledger = upsertLineageWriter(
      upsertLineageWriter(emptyLineage(), writer('a')),
      writer('b'),
    );
    const next = updateLineageWriter(
      ledger,
      { workflowId: 'b', runId: 'b-run' },
      { endedAt: 'end', status: 'COMPLETED' },
    );
    expect(next.writers[0]).not.toHaveProperty('endedAt');
    expect(next.writers[1]).toMatchObject({
      endedAt: 'end',
      status: 'COMPLETED',
      sessions: 1,
    });
  });

  it('keeps the first assistant id and moves the last', () => {
    const ledger = upsertLineageWriter(
      emptyLineage(),
      writer('a', { assistantMessageIds: { first: 'm1', last: 'm2' } }),
    );
    const next = updateLineageWriter(
      ledger,
      { workflowId: 'a', runId: 'a-run' },
      { assistantMessageIds: { first: 'm7', last: 'm9' } },
    );
    expect(next.writers[0]?.assistantMessageIds).toEqual({
      first: 'm1',
      last: 'm9',
    });
  });
});

describe('mergeLineage', () => {
  it('keeps the writers of both, the incoming copy winning, in the order they started', () => {
    const parent = writer('parent', { startedAt: '2026-01-01T00:00:00.000Z' });
    const child = writer('child', {
      mode: 'continue',
      parent: parent.execution,
      startedAt: '2026-01-01T00:01:00.000Z',
    });
    const stored = upsertLineageWriter(
      upsertLineageWriter(emptyLineage(), parent),
      child,
    );
    const incoming = upsertLineageWriter(emptyLineage(), {
      ...parent,
      endedAt: '2026-01-01T00:02:00.000Z',
      exitReason: 'completed',
    });
    const merged = mergeLineage(stored, incoming);
    expect(merged.writers.map((entry) => entry.execution.workflowId)).toEqual([
      'parent',
      'child',
    ]);
    expect(merged.writers[0]?.exitReason).toBe('completed');
    expect(merged.dropped).toBe(0);
    expect(mergeLineage(emptyLineage(), incoming)).toEqual(incoming);
  });

  it('keeps the source of either and bounds the writers', () => {
    const source = {
      threadKey: 'messages',
      threadId: 'src',
      forkedAt: 'f',
      byExecution: { workflowId: 'x', runId: 'x-run' },
    };
    const stored = forkLineage(source, writer('a'));
    const incoming = { ...emptyLineage(), dropped: 2 };
    for (let index = 0; index < MAX_LINEAGE_WRITERS; index++) {
      incoming.writers.push(
        writer(`w${index}`, {
          startedAt: `2026-01-02T00:00:${String(index % 60).padStart(2, '0')}.${String(index).padStart(3, '0')}Z`,
        }),
      );
    }
    const merged = mergeLineage(stored, incoming);
    expect(merged.source).toEqual(source);
    expect(merged.writers).toHaveLength(MAX_LINEAGE_WRITERS);
    // The incoming side knew of 202; the merge trims to 200.
    expect(merged.dropped).toBe(2);
  });

  it('counts a writer one side already dropped once', () => {
    const stamp = (index: number) =>
      `2026-01-01T00:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`;
    let stored = emptyLineage();
    for (let index = 0; index < MAX_LINEAGE_WRITERS; index++) {
      stored = upsertLineageWriter(
        stored,
        writer(`w${index}`, { startedAt: stamp(index) }),
      );
    }
    // The session loaded the full ledger and added the 201st writer.
    const incoming = upsertLineageWriter(
      stored,
      writer('w200', { startedAt: stamp(200) }),
    );
    expect(incoming.dropped).toBe(1);
    const merged = mergeLineage(stored, incoming);
    expect(merged.writers).toHaveLength(MAX_LINEAGE_WRITERS);
    expect(merged.writers[0]?.execution.workflowId).toBe('w1');
    expect(merged.dropped).toBe(1);
  });
});

describe('sameLineage', () => {
  it('tells a fork from its source and from another fork', () => {
    const source = {
      threadKey: 'messages',
      threadId: 'src',
      forkedAt: 'f',
      byExecution: { workflowId: 'x', runId: 'x-run' },
    };
    const plain = upsertLineageWriter(emptyLineage(), writer('a'));
    const fork = forkLineage(source, writer('b'));
    expect(sameLineage(plain, plain)).toBe(true);
    expect(sameLineage(fork, { ...fork, writers: [] })).toBe(true);
    expect(sameLineage(plain, fork)).toBe(false);
    expect(
      sameLineage(fork, forkLineage({ ...source, forkedAt: 'g' }, writer('b'))),
    ).toBe(false);
  });
});

describe('forkTurnsFrom', () => {
  const source = {
    threadKey: 'messages',
    threadId: 'src',
    forkedAt: '2026-01-01T00:00:00.000Z',
    byExecution: { workflowId: 'p', runId: 'p-run' },
  };
  const replied = (first: string) => ({
    assistantMessageIds: { first, last: `${first}-last` },
  });

  it("counts a fork's turns from its opener's first reply", () => {
    expect(
      forkTurnsFrom({
        source,
        writers: [writer('a', replied('a1')), writer('b', replied('b1'))],
      }),
    ).toBe('a1');
  });

  it('skips an opener that stopped before its first reply', () => {
    expect(
      forkTurnsFrom({
        source,
        writers: [
          writer('a'),
          writer('b', replied('b1')),
          writer('c', replied('c1')),
        ],
      }),
    ).toBe('b1');
  });

  it('leaves a thread that is not a fork, or has no reply yet, uncut', () => {
    expect(forkTurnsFrom({ writers: [writer('a', replied('a1'))] })).toBe(
      undefined,
    );
    expect(forkTurnsFrom({ source, writers: [writer('a')] })).toBe(undefined);
    expect(forkTurnsFrom(undefined)).toBe(undefined);
  });
});

describe('resolveRunGroup', () => {
  const self = { workflowId: 'retest', runId: 'retest-run' };
  const grouped = (workflowId: string, groupRunId: string) =>
    writer(workflowId, { groupRunId, groupRelation: 'group-root' });

  it('opens a group for a top-level execution on a new thread', () => {
    expect(
      resolveRunGroup({
        execution: self,
        threadMode: 'new',
        threadLedger: null,
      }),
    ).toEqual({ groupRunId: 'retest-run', groupRelation: 'group-root' });
  });

  it('joins the group its starter passed down', () => {
    expect(
      resolveRunGroup({
        execution: self,
        parent: { workflowId: 'test', runId: 'test-run' },
        root: { workflowId: 'test', runId: 'test-run' },
        inheritedGroupRunId: 'plan-run',
        threadMode: 'new',
        threadLedger: null,
      }),
    ).toEqual({ groupRunId: 'plan-run', groupRelation: 'child' });
  });

  it("folds a top-level fork into the source thread's group", () => {
    const source = upsertLineageWriter(
      upsertLineageWriter(emptyLineage(), grouped('test', 'test-run')),
      writer('subagent', { groupRunId: 'test-run', groupRelation: 'child' }),
    );
    expect(
      resolveRunGroup({
        execution: self,
        threadMode: 'fork',
        threadLedger: source,
      }),
    ).toEqual({ groupRunId: 'test-run', groupRelation: 'fork' });
  });

  it('calls a forked subagent a child, wherever its group came from', () => {
    const source = upsertLineageWriter(
      emptyLineage(),
      grouped('test', 'test-run'),
    );
    expect(
      resolveRunGroup({
        execution: self,
        parent: { workflowId: 'test', runId: 'test-run' },
        threadMode: 'fork',
        threadLedger: source,
      }),
    ).toEqual({ groupRunId: 'test-run', groupRelation: 'child' });
  });

  it('stands for a group by the Temporal root of an opener that predates groups', () => {
    const source = upsertLineageWriter(
      emptyLineage(),
      writer('subagent', { root: { workflowId: 'test', runId: 'test-run' } }),
    );
    expect(
      resolveRunGroup({
        execution: self,
        threadMode: 'fork',
        threadLedger: source,
      }),
    ).toEqual({ groupRunId: 'test-run', groupRelation: 'fork' });
  });

  it('keeps what an earlier session of the same execution resolved', () => {
    const ledger = upsertLineageWriter(
      emptyLineage(),
      writer('retest', {
        execution: self,
        groupRunId: 'test-run',
        groupRelation: 'fork',
      }),
    );
    expect(
      resolveRunGroup({
        execution: self,
        inheritedGroupRunId: 'test-run',
        threadMode: 'continue',
        threadLedger: ledger,
      }),
    ).toEqual({ groupRunId: 'test-run', groupRelation: 'fork' });
  });

  it('continues the group after continue-as-new', () => {
    expect(
      resolveRunGroup({
        execution: { workflowId: 'chat', runId: 'chat-run-2' },
        inheritedGroupRunId: 'chat-run-1',
        threadMode: 'continue',
        threadLedger: null,
      }),
    ).toEqual({ groupRunId: 'chat-run-1', groupRelation: 'continuation' });
  });

  it('ignores the ledger of a thread it does not fork or continue', () => {
    const source = upsertLineageWriter(
      emptyLineage(),
      grouped('test', 'test-run'),
    );
    expect(
      resolveRunGroup({
        execution: self,
        threadMode: 'new',
        threadLedger: source,
      }),
    ).toEqual({ groupRunId: 'retest-run', groupRelation: 'group-root' });
  });
  describe('started by a plain workflow', () => {
    const coordinator = { workflowId: 'coordinator', runId: 'coordinator-run' };

    it("joins the starter's Temporal tree unless told to open a group", () => {
      expect(
        resolveRunGroup({
          execution: self,
          parent: coordinator,
          root: coordinator,
          threadMode: 'new',
          threadLedger: null,
        }),
      ).toEqual({ groupRunId: 'coordinator-run', groupRelation: 'child' });
    });

    it('opens a group of its own on a new thread', () => {
      expect(
        resolveRunGroup({
          execution: self,
          parent: coordinator,
          root: coordinator,
          opensGroup: true,
          threadMode: 'new',
          threadLedger: null,
        }),
      ).toEqual({ groupRunId: 'retest-run', groupRelation: 'group-root' });
    });

    it("continues a thread in that thread's group", () => {
      const thread = upsertLineageWriter(
        emptyLineage(),
        grouped('review-1', 'review-1-run'),
      );
      expect(
        resolveRunGroup({
          execution: self,
          parent: coordinator,
          root: coordinator,
          opensGroup: true,
          threadMode: 'continue',
          threadLedger: thread,
        }),
      ).toEqual({ groupRunId: 'review-1-run', groupRelation: 'continuation' });
    });
  });
});
