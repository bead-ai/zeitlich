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

import { createActionLogEmitter } from './emitter.ts';
import type {
  ActionLogDescribeContext,
  ActionLogDraft,
  ActionLogEntry,
} from './types.ts';

const draft: ActionLogDraft = {
  kind: 'tool.start',
  tool: 'Echo',
  toolCallId: 'tc-1',
  turn: 1,
};
const ctx: ActionLogDescribeContext = {
  kind: 'tool.start',
  toolCall: { id: 'tc-1', name: 'Echo', args: { text: 'hi' } },
};

function recorder() {
  const recorded: ActionLogDraft[] = [];
  const record = vi.fn((d: ActionLogDraft) => {
    recorded.push(d);
    return { ...d, id: 'wf#1', seq: 1, at: 'now', agent: {} } as ActionLogEntry;
  });
  return { record, recorded };
}

describe('createActionLogEmitter', () => {
  it('records nothing for a kind that is off, and never asks describe', () => {
    const { record } = recorder();
    const describeAction = vi.fn();
    const emit = createActionLogEmitter({
      session: { describe: describeAction },
      record,
    });

    expect(emit(draft, ctx)).toBeUndefined();
    expect(record).not.toHaveBeenCalled();
    expect(describeAction).not.toHaveBeenCalled();
  });

  it('records the bare draft when the kind is on and no describe is set', () => {
    const { record, recorded } = recorder();
    const emit = createActionLogEmitter({
      session: { kinds: ['tool.start'] },
      record,
    });

    expect(emit(draft, ctx)).toMatchObject({ id: 'wf#1' });
    expect(recorded).toEqual([draft]);
  });

  it('records a kind that only the item turned on, through the item describe', () => {
    const { record, recorded } = recorder();
    const emit = createActionLogEmitter({ session: {}, record });

    emit(draft, ctx, {
      kinds: ['tool.start'],
      describe: (_d, c) =>
        c.kind === 'tool.start'
          ? { label: `Calling ${c.toolCall.name}`, data: { n: 1 } }
          : undefined,
    });

    expect(recorded).toEqual([
      { ...draft, label: 'Calling Echo', data: { n: 1 } },
    ]);
  });

  it('records nothing for an item that opted out of a collective kind', () => {
    const { record } = recorder();
    const emit = createActionLogEmitter({
      session: { kinds: ['tool.start'] },
      record,
    });

    expect(emit(draft, ctx, false)).toBeUndefined();
    expect(record).not.toHaveBeenCalled();
  });

  it('suppresses when describe says so', () => {
    const { record } = recorder();
    const emit = createActionLogEmitter({
      session: { kinds: ['tool.start'], describe: () => ({ suppress: true }) },
      record,
    });

    expect(emit(draft, ctx)).toBeUndefined();
    expect(record).not.toHaveBeenCalled();
  });

  it('records the draft unlabelled and warns once when describe throws', () => {
    const { record, recorded } = recorder();
    const emit = createActionLogEmitter({
      session: {
        kinds: ['tool.start'],
        describe: () => {
          throw new Error('boom');
        },
      },
      record,
    });

    expect(emit(draft, ctx)).toMatchObject({ id: 'wf#1' });
    expect(recorded).toEqual([draft]);
    expect(LOG_WARN).toHaveBeenCalledTimes(1);
    expect(LOG_WARN).toHaveBeenCalledWith(
      'action log describe hook failed',
      expect.objectContaining({ kind: 'tool.start' }),
    );
  });

  it('writes a note straight through', () => {
    const { record, recorded } = recorder();
    const emit = createActionLogEmitter({ session: {}, record });

    emit({ kind: 'note', label: 'hello' }, { kind: 'turn.start' });

    expect(recorded).toEqual([{ kind: 'note', label: 'hello' }]);
  });
});
