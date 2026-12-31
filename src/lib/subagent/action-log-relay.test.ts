import { describe, expect, it, vi } from 'vitest';

const { LOG_WARN } = vi.hoisted(() => ({ LOG_WARN: vi.fn() }));

vi.mock('@temporalio/workflow', () => ({
  log: {
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: LOG_WARN,
    error: () => undefined,
  },
}));

import type {
  ActionLogEntry,
  ActionLogRelayPayload,
} from '../action-log/types.ts';
import {
  createActionLogRelay,
  LIVE_RELAY_BATCH_MAX_ENTRIES,
  ON_COMPLETE_BUNDLE_MAX_BYTES,
  ON_COMPLETE_BUNDLE_MAX_ENTRIES,
} from './action-log-relay.ts';

const entry = (seq: number, label = `note ${seq}`): ActionLogEntry => ({
  kind: 'note',
  id: `child-wf#${seq}`,
  seq,
  at: '2026-01-01T00:00:00.000Z',
  agent: { name: 'Child', workflowId: 'child-wf', path: ['root', 'child-wf'] },
  label,
});

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe('createActionLogRelay', () => {
  describe('live', () => {
    it('coalesces every push within one activation into a single signal', async () => {
      const send = vi.fn(async (_payload: ActionLogRelayPayload) => undefined);
      const relay = createActionLogRelay({
        mode: 'live',
        parentPath: ['root'],
        childWorkflowId: 'child-wf',
        send,
      });

      relay.push(entry(1));
      relay.push(entry(2));
      relay.push(entry(3));
      expect(send).not.toHaveBeenCalled();

      await flushMicrotasks();

      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith({
        childWorkflowId: 'child-wf',
        entries: [entry(1), entry(2), entry(3)],
      });
      expect(relay.mode).toBe('live');
      expect(relay.parentPath).toEqual(['root']);
    });

    it('chunks a large activation at the batch bound', async () => {
      const send = vi.fn(async (_payload: ActionLogRelayPayload) => undefined);
      const relay = createActionLogRelay({
        mode: 'live',
        parentPath: [],
        childWorkflowId: 'child-wf',
        send,
      });

      for (let seq = 1; seq <= 120; seq++) relay.push(entry(seq));
      await flushMicrotasks();

      expect(send).toHaveBeenCalledTimes(3);
      expect(send.mock.calls.map(([p]) => p.entries.length)).toEqual([
        LIVE_RELAY_BATCH_MAX_ENTRIES,
        LIVE_RELAY_BATCH_MAX_ENTRIES,
        20,
      ]);
      expect(send.mock.calls[2]?.[0].entries[0]?.seq).toBe(101);
    });

    it('sends pushes from separate activations as separate signals', async () => {
      const send = vi.fn(async (_payload: ActionLogRelayPayload) => undefined);
      const relay = createActionLogRelay({
        mode: 'live',
        parentPath: [],
        childWorkflowId: 'child-wf',
        send,
      });

      relay.push(entry(1));
      await flushMicrotasks();
      relay.push(entry(2));
      await flushMicrotasks();

      expect(send).toHaveBeenCalledTimes(2);
    });

    it('flush sends what is pending and awaits every in-flight send', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const send = vi.fn(async (_payload: ActionLogRelayPayload) => gate);
      const relay = createActionLogRelay({
        mode: 'live',
        parentPath: [],
        childWorkflowId: 'child-wf',
        send,
      });

      relay.push(entry(1));
      let flushed = false;
      const flushing = relay.flush().then(() => {
        flushed = true;
      });
      await flushMicrotasks();

      expect(send).toHaveBeenCalledTimes(1);
      expect(flushed).toBe(false);

      release();
      await flushing;
      expect(flushed).toBe(true);
    });

    it('logs a failed send instead of throwing', async () => {
      const send = vi.fn(async (_payload: ActionLogRelayPayload) => {
        throw new Error('parent gone');
      });
      const relay = createActionLogRelay({
        mode: 'live',
        parentPath: [],
        childWorkflowId: 'child-wf',
        send,
      });

      relay.push(entry(1));
      await expect(relay.flush()).resolves.toBeUndefined();

      expect(LOG_WARN).toHaveBeenCalledWith(
        'Failed to relay action log entries to parent',
        expect.objectContaining({ count: 1 }),
      );
    });

    it('tolerates a send that returns a bare value', async () => {
      const send = vi.fn(() => undefined as unknown as Promise<void>);
      const relay = createActionLogRelay({
        mode: 'live',
        parentPath: [],
        childWorkflowId: 'child-wf',
        send,
      });

      relay.push(entry(1));
      await expect(relay.flush()).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledTimes(1);
      expect(relay.bundle()).toBeUndefined();
    });
  });

  describe('on-complete', () => {
    it('accumulates pushes into a bundle and never signals', async () => {
      const send = vi.fn(async (_payload: ActionLogRelayPayload) => undefined);
      const relay = createActionLogRelay({
        mode: 'on-complete',
        parentPath: ['root'],
        childWorkflowId: 'child-wf',
        send,
      });

      relay.push(entry(1));
      relay.push(entry(2));
      await relay.flush();

      expect(send).not.toHaveBeenCalled();
      expect(relay.bundle()).toEqual({
        entries: [entry(1), entry(2)],
        dropped: 0,
      });
    });

    it('keeps the newest entries once past the entry cap', () => {
      const relay = createActionLogRelay({
        mode: 'on-complete',
        parentPath: [],
        childWorkflowId: 'child-wf',
        send: async () => undefined,
      });

      for (let seq = 1; seq <= ON_COMPLETE_BUNDLE_MAX_ENTRIES + 100; seq++) {
        relay.push(entry(seq));
      }

      const bundle = relay.bundle();
      expect(bundle?.entries).toHaveLength(ON_COMPLETE_BUNDLE_MAX_ENTRIES);
      expect(bundle?.dropped).toBe(100);
      expect(bundle?.entries[0]?.seq).toBe(101);
    });

    it('evicts by serialized size as well', () => {
      const relay = createActionLogRelay({
        mode: 'on-complete',
        parentPath: [],
        childWorkflowId: 'child-wf',
        send: async () => undefined,
      });
      const big = 'x'.repeat(Math.ceil(ON_COMPLETE_BUNDLE_MAX_BYTES / 4));

      for (let seq = 1; seq <= 6; seq++) relay.push(entry(seq, big));

      const bundle = relay.bundle();
      expect(bundle?.dropped).toBeGreaterThan(0);
      expect(bundle?.entries.length).toBeLessThan(6);
      expect(bundle?.entries[bundle.entries.length - 1]?.seq).toBe(6);
      const bytes = JSON.stringify(bundle?.entries).length;
      expect(bytes).toBeLessThanOrEqual(
        ON_COMPLETE_BUNDLE_MAX_BYTES + big.length,
      );
    });
  });

  describe('none', () => {
    it('does nothing', async () => {
      const send = vi.fn(async (_payload: ActionLogRelayPayload) => undefined);
      const relay = createActionLogRelay({
        mode: 'none',
        parentPath: ['root'],
        childWorkflowId: 'child-wf',
        send,
      });

      relay.push(entry(1));
      await relay.flush();

      expect(send).not.toHaveBeenCalled();
      expect(relay.bundle()).toBeUndefined();
      expect(relay.mode).toBe('none');
    });
  });
});

describe('createActionLogRelay flushOnFailure', () => {
  it('sends an on-complete bundle as batches, with the eviction count, when the child cannot return it', async () => {
    const send = vi.fn(async (_payload: ActionLogRelayPayload) => undefined);
    const relay = createActionLogRelay({
      mode: 'on-complete',
      parentPath: ['root'],
      childWorkflowId: 'child-wf',
      send,
    });
    for (let seq = 1; seq <= ON_COMPLETE_BUNDLE_MAX_ENTRIES + 2; seq++) {
      relay.push(entry(seq));
    }

    await relay.flushOnFailure();

    expect(send.mock.calls.map(([p]) => p.entries.length)).toEqual([
      ...Array.from(
        {
          length: ON_COMPLETE_BUNDLE_MAX_ENTRIES / LIVE_RELAY_BATCH_MAX_ENTRIES,
        },
        () => LIVE_RELAY_BATCH_MAX_ENTRIES,
      ),
    ]);
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      childWorkflowId: 'child-wf',
      dropped: 2,
    });
    expect(send.mock.calls[1]?.[0]).not.toHaveProperty('dropped');
    expect(send.mock.calls[0]?.[0].entries[0]?.seq).toBe(3);
  });

  it('behaves like flush for a live relay and does nothing for none', async () => {
    const liveSend = vi.fn(
      async (_payload: ActionLogRelayPayload) => undefined,
    );
    const live = createActionLogRelay({
      mode: 'live',
      parentPath: [],
      childWorkflowId: 'child-wf',
      send: liveSend,
    });
    live.push(entry(1));
    await live.flushOnFailure();
    expect(liveSend).toHaveBeenCalledTimes(1);

    const noneSend = vi.fn(
      async (_payload: ActionLogRelayPayload) => undefined,
    );
    const none = createActionLogRelay({
      mode: 'none',
      parentPath: [],
      childWorkflowId: 'child-wf',
      send: noneSend,
    });
    none.push(entry(1));
    await none.flushOnFailure();
    expect(noneSend).not.toHaveBeenCalled();
  });
});

describe('createActionLogRelay markDropped', () => {
  it('attaches evictions reported below to the next live batch, or sends them alone', async () => {
    const send = vi.fn(async (_payload: ActionLogRelayPayload) => undefined);
    const relay = createActionLogRelay({
      mode: 'live',
      parentPath: [],
      childWorkflowId: 'child-wf',
      send,
    });

    relay.markDropped(2);
    relay.push(entry(1));
    relay.markDropped(3);
    await flushMicrotasks();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      childWorkflowId: 'child-wf',
      entries: [entry(1)],
      dropped: 5,
    });

    relay.markDropped(1);
    await flushMicrotasks();

    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith({
      childWorkflowId: 'child-wf',
      entries: [],
      dropped: 1,
    });
  });

  it('adds evictions reported below to an on-complete bundle', () => {
    const relay = createActionLogRelay({
      mode: 'on-complete',
      parentPath: [],
      childWorkflowId: 'child-wf',
      send: async () => undefined,
    });

    relay.push(entry(1));
    relay.markDropped(4);

    expect(relay.bundle()).toEqual({ entries: [entry(1)], dropped: 4 });
  });

  it('ignores evictions in mode none', async () => {
    const send = vi.fn(async (_payload: ActionLogRelayPayload) => undefined);
    const relay = createActionLogRelay({
      mode: 'none',
      parentPath: [],
      childWorkflowId: 'child-wf',
      send,
    });

    relay.markDropped(4);
    await relay.flush();

    expect(send).not.toHaveBeenCalled();
  });
});

describe('createActionLogRelay flushOnFailure with evictions only', () => {
  it('still sends the eviction count when the bundle holds no entries', async () => {
    const send = vi.fn(async (_payload: ActionLogRelayPayload) => undefined);
    const relay = createActionLogRelay({
      mode: 'on-complete',
      parentPath: [],
      childWorkflowId: 'child-wf',
      send,
    });

    relay.markDropped(6);
    await relay.flushOnFailure();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      childWorkflowId: 'child-wf',
      entries: [],
      dropped: 6,
    });
  });
});

describe('createActionLogRelay flush under late pushes', () => {
  it('keeps sending until nothing is pending or in flight, and discards nothing', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const sent: ActionLogRelayPayload[] = [];
    const send = vi.fn(async (payload: ActionLogRelayPayload) => {
      sent.push(payload);
      if (payload.entries[0]?.seq === 1) await gate;
    });
    const relay = createActionLogRelay({
      mode: 'live',
      parentPath: [],
      childWorkflowId: 'child-wf',
      send,
    });

    relay.push(entry(1));
    const flushing = relay.flush();
    await flushMicrotasks();
    // Arrives while the first batch is still in flight — a grandchild's
    // signal landing during the child's own flush.
    relay.push(entry(2));
    relay.markDropped(1);
    releaseFirst();
    await flushing;

    expect(sent.map((p) => p.entries.map((e) => e.seq))).toEqual([[1], [2]]);
    expect(sent[1]).toMatchObject({ dropped: 1 });
  });
});
