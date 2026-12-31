import { formatActionLogEntry } from './format.ts';
import {
  composeActionLogDescribe,
  resolveActionLogRecording,
} from './resolve.ts';
import { createActionLogStore } from './store.ts';
import type {
  ActionLogAgent,
  ActionLogDescribe,
  ActionLogDescribeContext,
  ActionLogDraft,
  ActionLogEntry,
} from './types.ts';

import { describe, expect, it, vi } from 'vitest';

const agent: ActionLogAgent = {
  name: 'TestAgent',
  workflowId: 'wf-1',
  path: ['wf-1'],
};

const foreignEntry = (seq: number): ActionLogEntry => ({
  kind: 'note',
  id: `child-wf#${seq}`,
  seq,
  at: '2026-01-01T00:00:00.000Z',
  agent: { name: 'Child', workflowId: 'child-wf', path: ['wf-1', 'child-wf'] },
  label: `child note ${seq}`,
});

const ownEntry = (seq: number): ActionLogEntry => ({
  kind: 'note',
  id: `wf-1#${seq}`,
  seq,
  at: '2026-01-01T00:00:00.000Z',
  agent,
  label: `own note ${seq}`,
});

describe('createActionLogStore', () => {
  describe('disabled by default', () => {
    it('records nothing and reports an empty log', () => {
      const store = createActionLogStore();

      expect(store.isEnabled()).toBe(false);
      expect(store.record({ kind: 'turn.start', turn: 1 })).toBeUndefined();
      expect(store.note('hello')).toBeUndefined();
      store.append(foreignEntry(1));

      expect(store.list()).toEqual([]);
      expect(store.dropped()).toBe(0);
      expect(store.getAgent()).toBeUndefined();
    });

    it('does not notify listeners', () => {
      const store = createActionLogStore();
      const listener = vi.fn();
      store.onAppend(listener);

      store.record({ kind: 'turn.start', turn: 1 });
      store.append(foreignEntry(1));

      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('enabled', () => {
    it('stamps id, seq, timestamp and attribution onto recorded drafts', () => {
      const store = createActionLogStore();
      store.enable({ agent });

      const first = store.record({ kind: 'turn.start', turn: 1 });
      const second = store.record({
        kind: 'tool.start',
        tool: 'Echo',
        toolCallId: 'tc-1',
        turn: 1,
      });

      expect(first).toMatchObject({
        kind: 'turn.start',
        id: 'wf-1#1',
        seq: 1,
        agent,
      });
      expect(second).toMatchObject({
        kind: 'tool.start',
        id: 'wf-1#2',
        seq: 2,
        tool: 'Echo',
        toolCallId: 'tc-1',
      });
      expect(new Date(first?.at ?? '').toISOString()).toBe(first?.at);
      expect(store.getAgent()).toEqual(agent);
    });

    it('appends a foreign entry verbatim without advancing its own seq', () => {
      const store = createActionLogStore();
      store.enable({ agent });

      store.record({ kind: 'turn.start', turn: 1 });
      const incoming = foreignEntry(7);
      store.append(incoming);
      const next = store.record({
        kind: 'turn.end',
        turn: 1,
        outcome: 'committed',
        toolCallCount: 0,
        durationMs: 1,
      });

      const stored = store.list();
      expect(stored[1]).toBe(incoming);
      expect(stored[1]?.id).toBe('child-wf#7');
      expect(stored[1]?.agent.path).toEqual(['wf-1', 'child-wf']);
      expect(next?.seq).toBe(2);
    });

    it('records a note with an optional data payload', () => {
      const store = createActionLogStore();
      store.enable({ agent });

      const plain = store.note('Evidence collection complete.');
      const withData = store.note('Reading files', { files: ['a.pdf'] });

      expect(plain).toMatchObject({
        kind: 'note',
        label: 'Evidence collection complete.',
      });
      expect(plain).not.toHaveProperty('data');
      expect(withData).toMatchObject({
        kind: 'note',
        label: 'Reading files',
        data: { files: ['a.pdf'] },
      });
    });

    it('evicts the oldest entries past the bound and counts them', () => {
      const store = createActionLogStore();
      store.enable({ agent, maxEntries: 3 });

      for (let turn = 1; turn <= 5; turn++) {
        store.record({ kind: 'turn.start', turn });
      }

      const stored = store.list();
      expect(stored).toHaveLength(3);
      expect(stored.map((e) => e.seq)).toEqual([3, 4, 5]);
      expect(store.dropped()).toBe(2);
    });

    it('lists only the entries after a known id, and everything for an unknown one', () => {
      const store = createActionLogStore();
      store.enable({ agent });

      store.record({ kind: 'turn.start', turn: 1 });
      const cursor = store.record({ kind: 'turn.start', turn: 2 });
      store.record({ kind: 'turn.start', turn: 3 });

      expect(store.list(cursor?.id).map((e) => e.seq)).toEqual([3]);
      expect(store.list('wf-1#999').map((e) => e.seq)).toEqual([1, 2, 3]);
      expect(store.list('wf-1#3')).toEqual([]);
    });

    it('returns a copy from list()', () => {
      const store = createActionLogStore();
      store.enable({ agent });
      store.record({ kind: 'turn.start', turn: 1 });

      const listed = store.list();
      listed.length = 0;

      expect(store.list()).toHaveLength(1);
    });

    it('notifies listeners for own and appended entries until unsubscribed', () => {
      const store = createActionLogStore();
      store.enable({ agent });
      const listener = vi.fn();
      const unsubscribe = store.onAppend(listener);

      const own = store.record({ kind: 'turn.start', turn: 1 });
      const incoming = foreignEntry(1);
      store.append(incoming);
      unsubscribe();
      store.record({ kind: 'turn.start', turn: 2 });

      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenNthCalledWith(1, own);
      expect(listener).toHaveBeenNthCalledWith(2, incoming);
    });

    it('re-enabling keeps what was recorded before', () => {
      const store = createActionLogStore();
      store.enable({ agent });
      store.record({ kind: 'turn.start', turn: 1 });

      store.enable({ agent });
      store.record({ kind: 'turn.start', turn: 2 });

      expect(store.list().map((e) => e.seq)).toEqual([1, 2]);
    });

    it('rejects a non-positive bound', () => {
      const store = createActionLogStore();

      expect(() => store.enable({ agent, maxEntries: 0 })).toThrow(
        /maxEntries must be a positive integer/,
      );
      expect(store.isEnabled()).toBe(false);
    });
  });

  describe('restore', () => {
    it('loads a persisted snapshot while disabled and keeps it for the next slice', () => {
      const listener = vi.fn();
      const store = createActionLogStore();
      store.onAppend(listener);

      store.restore({ entries: [ownEntry(1), foreignEntry(1)], dropped: 4 });

      expect(store.isEnabled()).toBe(false);
      expect(store.list().map((e) => e.id)).toEqual(['wf-1#1', 'child-wf#1']);
      expect(store.dropped()).toBe(4);
      expect(listener).not.toHaveBeenCalled();
    });

    it('skips entries already present, so a same-workflow re-run does not duplicate', () => {
      const store = createActionLogStore();
      store.enable({ agent });
      const recorded = store.record({ kind: 'turn.start', turn: 1 });

      store.restore({
        entries: [recorded as ActionLogEntry, foreignEntry(2)],
        dropped: 0,
      });

      expect(store.list().map((e) => e.id)).toEqual(['wf-1#1', 'child-wf#2']);
    });

    it('hands onRestore listeners only the entries it added', () => {
      const store = createActionLogStore();
      store.enable({ agent });
      const recorded = store.record({ kind: 'turn.start', turn: 1 });
      const restored = vi.fn();
      store.onRestore(restored);

      store.restore({
        entries: [recorded as ActionLogEntry, foreignEntry(2)],
        dropped: 0,
      });
      store.restore({ entries: [foreignEntry(2)], dropped: 3 });

      expect(restored).toHaveBeenCalledTimes(1);
      expect(restored).toHaveBeenCalledWith([foreignEntry(2)]);
    });

    it('continues the seq after restored entries this workflow recorded', () => {
      const store = createActionLogStore();
      store.restore({
        entries: [ownEntry(3), foreignEntry(9)],
        dropped: 0,
      });
      store.enable({ agent });

      const next = store.record({ kind: 'turn.start', turn: 1 });

      expect(next?.id).toBe('wf-1#4');
      expect(next?.seq).toBe(4);
    });

    it('starts its own seq fresh when the restored entries came from another workflow', () => {
      const store = createActionLogStore();
      store.enable({ agent });

      store.restore({
        entries: [
          {
            ...ownEntry(5),
            id: 'earlier-wf#5',
            agent: {
              name: 'TestAgent',
              workflowId: 'earlier-wf',
              path: ['earlier-wf'],
            },
          },
        ],
        dropped: 0,
      });
      const next = store.record({ kind: 'turn.start', turn: 1 });

      expect(next?.id).toBe('wf-1#1');
      expect(store.list().map((e) => e.id)).toEqual(['earlier-wf#5', 'wf-1#1']);
    });

    it('applies the bound to what was restored', () => {
      const store = createActionLogStore();
      store.enable({ agent, maxEntries: 2 });

      store.restore({
        entries: [ownEntry(1), ownEntry(2), ownEntry(3)],
        dropped: 1,
      });

      expect(store.list().map((e) => e.seq)).toEqual([2, 3]);
      expect(store.dropped()).toBe(2);
    });
  });
});

describe('createActionLogStore markDropped', () => {
  it('adds evictions that happened elsewhere, once enabled', () => {
    const store = createActionLogStore();

    store.markDropped(3);
    expect(store.dropped()).toBe(0);

    store.enable({ agent });
    store.markDropped(3);
    store.markDropped(0);

    expect(store.dropped()).toBe(3);
  });
});

describe('createActionLogStore onDropped', () => {
  it('tells listeners about evictions reported from below, not about its own bound', () => {
    const store = createActionLogStore();
    store.enable({ agent, maxEntries: 1 });
    const listener = vi.fn();
    const unsubscribe = store.onDropped(listener);

    store.record({ kind: 'turn.start', turn: 1 });
    store.record({ kind: 'turn.start', turn: 2 });
    expect(store.dropped()).toBe(1);
    expect(listener).not.toHaveBeenCalled();

    store.markDropped(3);
    unsubscribe();
    store.markDropped(2);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(3);
    expect(store.dropped()).toBe(6);
  });
});

describe('formatActionLogEntry', () => {
  const base = {
    id: 'wf-1#1',
    seq: 1,
    at: '2026-01-01T00:00:00.000Z',
    agent: { name: 'Tester', workflowId: 'wf-1', path: ['wf-1'] },
  };

  it('prefers the label when one was given', () => {
    expect(
      formatActionLogEntry({
        ...base,
        kind: 'tool.start',
        tool: 'Echo',
        toolCallId: 'tc',
        label: 'Reading a.pdf',
      }),
    ).toBe('Reading a.pdf');
  });

  it('builds a neutral line per kind otherwise', () => {
    const cases: [ActionLogEntry, string][] = [
      [
        { ...base, kind: 'session.start', threadMode: 'new' },
        'Tester started (new thread)',
      ],
      [
        {
          ...base,
          kind: 'session.end',
          exitReason: 'completed',
          turns: 3,
          durationMs: 10,
        },
        'Tester ended: completed after 3 turns',
      ],
      [{ ...base, kind: 'human.message' }, 'Message received'],
      [{ ...base, kind: 'turn.start', turn: 2 }, 'Turn 2 started'],
      [
        {
          ...base,
          kind: 'turn.end',
          turn: 2,
          outcome: 'committed',
          toolCallCount: 1,
          durationMs: 5,
        },
        'Turn 2 committed (1 tool calls)',
      ],
      [
        { ...base, kind: 'tool.start', tool: 'Echo', toolCallId: 'tc' },
        'Echo started',
      ],
      [
        {
          ...base,
          kind: 'tool.end',
          tool: 'Echo',
          toolCallId: 'tc',
          status: 'completed',
          durationMs: 7,
        },
        'Echo completed in 7ms',
      ],
      [
        {
          ...base,
          kind: 'tool.end',
          tool: 'Echo',
          toolCallId: 'tc',
          status: 'failed',
          durationMs: 7,
          error: 'nope',
        },
        'Echo failed: nope',
      ],
      [
        {
          ...base,
          kind: 'subagent.start',
          subagent: 'Researcher',
          toolCallId: 'tc',
          childWorkflowId: 'child',
          background: false,
          description: 'dig in',
          actionLog: 'none',
        },
        'Researcher: dig in',
      ],
      [
        {
          ...base,
          kind: 'subagent.end',
          subagent: 'Researcher',
          toolCallId: 'tc',
          childWorkflowId: 'child',
          background: false,
          status: 'completed',
          durationMs: 9,
        },
        'Researcher completed in 9ms',
      ],
      [{ ...base, kind: 'note' }, ''],
    ];

    for (const [entry, expected] of cases) {
      expect(formatActionLogEntry(entry)).toBe(expected);
    }
  });
});

describe('action log recording resolution', () => {
  const draft: ActionLogDraft = {
    kind: 'tool.end',
    tool: 'Echo',
    toolCallId: 'tc-1',
    status: 'completed',
    durationMs: 3,
  };
  const ctx: ActionLogDescribeContext = {
    kind: 'tool.end',
    toolCall: { id: 'tc-1', name: 'Echo', args: { text: 'hi' } },
    status: 'completed',
  };

  it('resolveActionLogRecording honours session kinds, item opt-in/opt-out, and describe composition', () => {
    expect(resolveActionLogRecording({}, undefined, 'tool.end')).toEqual({
      enabled: false,
    });
    expect(
      resolveActionLogRecording({ kinds: ['tool.start'] }, {}, 'tool.end'),
    ).toEqual({ enabled: false });

    const actionDescriber = vi.fn();
    expect(
      resolveActionLogRecording(
        { kinds: ['tool.end'], describe: actionDescriber },
        undefined,
        'tool.end',
      ),
    ).toEqual({ enabled: true, describe: actionDescriber });

    expect(
      resolveActionLogRecording({}, { kinds: ['tool.end'] }, 'tool.end'),
    ).toEqual({ enabled: true });

    expect(
      resolveActionLogRecording({ kinds: ['tool.end'] }, false, 'tool.end'),
    ).toEqual({ enabled: false });

    const order: string[] = [];
    const item: ActionLogDescribe = () => {
      order.push('item');
      return { label: 'from item' };
    };
    const session: ActionLogDescribe = () => {
      order.push('session');
      return { label: 'from session', data: { x: 1 } };
    };

    const { enabled, describe: describeAction } = resolveActionLogRecording(
      { kinds: ['tool.end'], describe: session },
      { describe: item },
      'tool.end',
    );

    expect(enabled).toBe(true);
    expect(describeAction?.(draft, ctx)).toEqual({
      label: 'from item',
      data: { x: 1 },
    });
    expect(order).toEqual(['item', 'session']);
  });

  it('composeActionLogDescribe merges fields, honours suppress, and passes lone results through', () => {
    const only = vi.fn();
    expect(composeActionLogDescribe(undefined, undefined)).toBeUndefined();
    expect(composeActionLogDescribe(only, undefined)).toBe(only);
    expect(composeActionLogDescribe(undefined, only)).toBe(only);

    const composed = composeActionLogDescribe(
      () => ({ label: 'first' }),
      () => ({ label: 'second', data: { from: 'second' } }),
    );
    expect(composed?.(draft, ctx)).toEqual({
      label: 'first',
      data: { from: 'second' },
    });

    const second = vi.fn(() => ({ label: 'second' }));
    expect(
      composeActionLogDescribe(() => ({ suppress: true }), second)?.(
        draft,
        ctx,
      ),
    ).toEqual({ suppress: true });
    expect(second).not.toHaveBeenCalled();

    expect(
      composeActionLogDescribe(
        () => ({ label: 'first' }),
        () => ({ suppress: true }),
      )?.(draft, ctx),
    ).toEqual({ suppress: true });

    expect(
      composeActionLogDescribe(
        () => undefined,
        () => ({ label: 'second' }),
      )?.(draft, ctx),
    ).toEqual({ label: 'second' });
    expect(
      composeActionLogDescribe(
        () => ({ data: { a: 1 } }),
        () => undefined,
      )?.(draft, ctx),
    ).toEqual({ data: { a: 1 } });
    expect(
      composeActionLogDescribe(
        () => undefined,
        () => undefined,
      )?.(draft, ctx),
    ).toBeUndefined();
  });
});
