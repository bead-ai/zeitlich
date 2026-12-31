import type { ActionLogEntry } from '../action-log/types.ts';
import type { RunAnalysis } from '../sidecar/types.ts';
import { createStoredCopy } from '../state/stored-copy.ts';
import type { PersistedThreadState } from '../state/types.ts';
import { getThreadMetaKey, getThreadStateKey } from './keys.ts';
import type { ThreadLineage, ThreadLineageWriter } from './lineage.ts';
import {
  withThreadRunAnalysis,
  writeHotThreadRunAnalysis,
} from './run-analysis.ts';
import { applyStateChanges, omitStateFields } from './state-changes.ts';
import { createFakeRedis } from './test-utils.ts';

import { describe, expect, it } from 'vitest';

const entry = (id: string): ActionLogEntry => ({
  id,
  seq: 1,
  at: '2026-01-01T00:00:00.000Z',
  agent: { name: 'a', workflowId: 'wf', path: ['wf'] },
  kind: 'note',
  label: id,
});

const ledger = (...prefixes: string[]): ThreadLineage => ({
  v: 1,
  writers: prefixes.map((requestPrefix, at) => ({
    execution: { workflowId: `wf-${at}`, runId: `run-${at}` },
    workflowType: 'Agent',
    agentName: 'Agent',
    mode: 'new' as const,
    startedAt: `2026-01-0${at + 1}T00:00:00.000Z`,
    sessions: 1,
    requestPrefix,
  })),
  dropped: 0,
});

const stored: PersistedThreadState = {
  tasks: [],
  custom: {
    rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
    title: 'run',
  },
  actionLog: { entries: [entry('a'), entry('b')], dropped: 0 },
  lineage: ledger('p1'),
  requestPrefixes: { p1: { systemPrompt: 'one', tools: [] } },
};

/** Diffs `next` against `stored` and applies the changes to a copy of `stored`. */
function save(next: PersistedThreadState, maxEntries = 1000) {
  const copy = createStoredCopy();
  copy.record(stored);
  const { changes } = copy.diff(next, maxEntries);
  return {
    changes,
    applied: applyStateChanges(structuredClone(stored), changes),
  };
}

describe('saving thread state as changes', () => {
  it('sends nothing for a slice equal to the stored one', () => {
    const { changes } = save(structuredClone(stored));

    expect(changes).toEqual({ changes: 1 });
  });

  it('sends only the array items that changed or are new, and the store ends up with the whole array', () => {
    const next = structuredClone(stored);
    next.custom.rows = [{ id: 1 }, { id: 20 }, { id: 3 }, { id: 4 }];

    const { changes, applied } = save(next);

    expect(changes.custom).toEqual({
      rows: {
        array: {
          base: expect.any(String),
          length: 4,
          set: [
            [1, { id: 20 }],
            [3, { id: 4 }],
          ],
        },
      },
    });
    expect(applied).toEqual({ state: { ...stored, custom: next.custom } });
  });

  it('refuses an array change made against a value another writer rewrote, applying nothing', () => {
    const next = structuredClone(stored);
    next.custom.rows = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
    next.custom.title = 'renamed';
    const copy = createStoredCopy();
    copy.record(stored);
    const { changes } = copy.diff(next, 1000);

    const rewritten = structuredClone(stored);
    rewritten.custom.rows = [{ id: 9 }];

    expect(applyStateChanges(rewritten, changes)).toEqual({
      conflicts: ['rows'],
    });

    copy.forget(['rows']);
    const resent = applyStateChanges(rewritten, copy.diff(next, 1000).changes);
    expect(resent).toEqual({ state: { ...rewritten, custom: next.custom } });
  });

  it('appends only the log entries the store lacks, evicting the oldest past the bound', () => {
    const next = structuredClone(stored);
    next.actionLog = { entries: [entry('b'), entry('c')], dropped: 1 };

    const { changes, applied } = save(next, 2);

    expect(changes.actionLog).toEqual({
      append: [entry('c')],
      dropped: 1,
      maxEntries: 2,
    });
    expect(applied).toMatchObject({
      state: { actionLog: { entries: [entry('b'), entry('c')], dropped: 1 } },
    });
  });

  it('keeps the stored request prefixes the ledger still names and adds the new one', () => {
    const next = structuredClone(stored);
    next.lineage = ledger('p1', 'p2');
    next.requestPrefixes = { p2: { systemPrompt: 'two', tools: [] } };

    const { changes, applied } = save(next);

    expect(changes.requestPrefixes).toEqual({
      p2: { systemPrompt: 'two', tools: [] },
    });
    expect(applied).toMatchObject({
      state: {
        requestPrefixes: {
          p1: { systemPrompt: 'one', tools: [] },
          p2: { systemPrompt: 'two', tools: [] },
        },
      },
    });
  });

  it('drops the stored prefixes when a new ledger no longer names them', () => {
    const next = structuredClone(stored);
    next.lineage = ledger('p2');
    next.requestPrefixes = { p2: { systemPrompt: 'two', tools: [] } };

    const { applied } = save(next);

    expect(applied).toMatchObject({
      state: { requestPrefixes: { p2: { systemPrompt: 'two', tools: [] } } },
    });
    expect(
      'state' in applied && applied.state.requestPrefixes?.p1,
    ).toBeUndefined();
  });

  it('sends a value again once its save is committed only when it changes', () => {
    const copy = createStoredCopy();
    copy.record(stored);
    const next = structuredClone(stored);
    next.custom.title = 'renamed';

    const first = copy.diff(next, 1000);
    expect(first.changes.custom).toEqual({ title: { value: 'renamed' } });
    expect(copy.diff(next, 1000).changes.custom).toEqual(first.changes.custom);

    first.commit();
    expect(copy.diff(next, 1000).changes).toEqual({ changes: 1 });
  });

  it('sends memory notices whole when they change, and keeps the stored ones otherwise', () => {
    const memoryNotices = [
      {
        messageId: 'm1',
        files: [{ id: 'f1', path: 'memory/MEMORY.md', version: 'v1' }],
      },
    ];
    const told = save({ ...structuredClone(stored), memoryNotices });
    expect(told.changes.memoryNotices).toEqual(memoryNotices);
    expect(told.applied).toMatchObject({ state: { memoryNotices } });

    const copy = createStoredCopy();
    const held = { ...structuredClone(stored), memoryNotices };
    copy.record(held);
    const unchanged = copy.diff(structuredClone(held), 1000).changes;
    expect(unchanged.memoryNotices).toBeUndefined();
    expect(applyStateChanges(held, unchanged)).toMatchObject({
      state: { memoryNotices },
    });
  });

  it('removes a custom value cleared since it was stored', () => {
    const next = structuredClone(stored);
    next.custom = { rows: stored.custom.rows, title: undefined };

    const { changes, applied } = save(next);

    expect(changes.custom).toEqual({ title: { delete: true } });
    expect(applied).toMatchObject({
      state: { custom: { rows: stored.custom.rows } },
    });
    expect('state' in applied && 'title' in applied.state.custom).toBe(false);
  });

  it('sends a prompt prefix again once a save in between dropped it from the store', () => {
    const copy = createStoredCopy();
    copy.record(stored);
    let held = structuredClone(stored);
    const saveWith = (prefix: string) => {
      const next = structuredClone(held);
      next.lineage = ledger(prefix);
      next.requestPrefixes = { [prefix]: { systemPrompt: prefix, tools: [] } };
      const pending = copy.diff(next, 1000);
      const applied = applyStateChanges(held, pending.changes);
      if (!('state' in applied)) throw new Error('refused');
      pending.commit();
      held = applied.state;
    };

    saveWith('p2');
    saveWith('p1');

    expect(held.requestPrefixes).toEqual({
      p1: { systemPrompt: 'p1', tools: [] },
    });
  });

  it('sends everything for a thread with nothing stored, after another thread was recorded', () => {
    const copy = createStoredCopy();
    copy.record(stored);
    copy.record(null);

    const { changes } = copy.diff(structuredClone(stored), 1000);

    expect(changes).toMatchObject({
      tasks: [],
      custom: {
        rows: { value: stored.custom.rows },
        title: { value: 'run' },
      },
      lineage: stored.lineage,
      requestPrefixes: stored.requestPrefixes,
    });
  });

  it('leaves omitted fields out of a loaded slice, custom as empty', () => {
    expect(omitStateFields(stored, ['actionLog', 'custom'])).toEqual({
      tasks: [],
      custom: {},
      lineage: stored.lineage,
      requestPrefixes: stored.requestPrefixes,
    });
  });
});

describe('thread run analysis', () => {
  const writer = (runId: string, startedAt: string): ThreadLineageWriter => ({
    execution: { workflowId: 'wf-1', runId },
    workflowType: 'reportWorkflow',
    agentName: 'Tester',
    mode: 'new',
    startedAt,
    sessions: 1,
  });

  const analysisOf = (runId: string) =>
    ({
      execution: { workflowId: 'wf-1', runId },
      entries: [{ fromTurn: 1, toTurn: 1, text: `Note of ${runId}.`, at: 'x' }],
      entriesDropped: 0,
      analysedAt: '2026-10-28T09:00:00.000Z',
    }) as RunAnalysis;

  const stateWith = (writers: ThreadLineageWriter[]): PersistedThreadState => ({
    tasks: [],
    custom: {},
    lineage: { v: 1, writers, dropped: 0 },
    sidecar: {
      v: 1,
      entries: [],
      dropped: 2,
      analysis: analysisOf('r1'),
    },
  });

  it("replaces the thread's analysis and turn notes with its latest execution's", () => {
    const state = stateWith([
      writer('r1', '2026-10-27T10:00:00.000Z'),
      writer('r2', '2026-10-27T11:00:00.000Z'),
    ]);

    const next = withThreadRunAnalysis(state, analysisOf('r2'));

    expect(next?.sidecar).toEqual({
      v: 1,
      entries: analysisOf('r2').entries,
      dropped: 0,
      analysis: analysisOf('r2'),
    });
    expect(next?.lineage).toBe(state.lineage);
  });

  it('leaves the thread alone for an execution a later one followed', () => {
    const state = stateWith([
      writer('r1', '2026-10-27T10:00:00.000Z'),
      writer('r2', '2026-10-27T11:00:00.000Z'),
    ]);

    expect(withThreadRunAnalysis(state, analysisOf('r1'))).toBeNull();
  });

  it('leaves a thread without a ledger alone', () => {
    expect(
      withThreadRunAnalysis({ tasks: [], custom: {} }, analysisOf('r1')),
    ).toBeNull();
    expect(withThreadRunAnalysis(null, analysisOf('r1'))).toBeNull();
  });

  describe('writeHotThreadRunAnalysis', () => {
    const thread = { threadKey: 'messages', threadId: 't1' };
    const stateKey = getThreadStateKey(thread.threadKey, thread.threadId);
    const metaKey = getThreadMetaKey(thread.threadKey, thread.threadId);
    const latestIsR2 = stateWith([
      writer('r1', '2026-10-27T10:00:00.000Z'),
      writer('r2', '2026-10-27T11:00:00.000Z'),
    ]);

    it('sends the caller to the archive when the thread is not hot', async () => {
      const redis = createFakeRedis();

      expect(
        await writeHotThreadRunAnalysis(redis, thread, analysisOf('r2')),
      ).toBe('not_hot');
    });

    it("writes the latest execution's analysis onto the hot state", async () => {
      const redis = createFakeRedis();
      await redis.set(metaKey, 'anthropic');
      await redis.set(stateKey, JSON.stringify(latestIsR2));

      expect(
        await writeHotThreadRunAnalysis(redis, thread, analysisOf('r2')),
      ).toBe('written');
      const saved = JSON.parse((await redis.get(stateKey)) ?? '{}');
      expect(saved.sidecar.analysis).toEqual(analysisOf('r2'));
    });

    it('leaves a hot thread a later execution wrote alone', async () => {
      const redis = createFakeRedis();
      await redis.set(metaKey, 'anthropic');
      await redis.set(stateKey, JSON.stringify(latestIsR2));

      expect(
        await writeHotThreadRunAnalysis(redis, thread, analysisOf('r1')),
      ).toBe('not_latest');
      expect(await redis.get(stateKey)).toBe(JSON.stringify(latestIsR2));
    });
  });
});
