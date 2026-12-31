import type {
  LoadThreadStateOptions,
  PersistedThreadState,
} from '../state/types.ts';
import {
  loadPagedThreadState,
  pageOfThreadState,
  THREAD_STATE_PAGE_CHARS,
} from './paged-state.ts';

import { describe, expect, it } from 'vitest';

const stateOfSize = (chars: number): PersistedThreadState =>
  ({
    tasks: [],
    custom: { blob: 'x'.repeat(chars) },
  }) as unknown as PersistedThreadState;

const loaderOf = (states: PersistedThreadState[]) => {
  const calls: (number | undefined)[] = [];
  let reads = 0;
  const load = async (
    _threadId: string,
    _threadKey?: string,
    options?: LoadThreadStateOptions,
  ) => {
    calls.push(options?.page);
    const state = states[Math.min(reads++, states.length - 1)] ?? null;
    return pageOfThreadState('anthropic', state, options?.page);
  };
  return { load, calls };
};

describe('paged thread state', () => {
  it('returns a small state whole in one load', async () => {
    const state = stateOfSize(10);
    const { load, calls } = loaderOf([state]);

    const loaded = await loadPagedThreadState(load, 'thread');

    expect(loaded).toEqual({ adapter: 'anthropic', state });
    expect(calls).toEqual([undefined]);
  });

  it('keeps every page under the page size and reassembles the state', async () => {
    const state = stateOfSize(THREAD_STATE_PAGE_CHARS * 3);
    const { load, calls } = loaderOf([state]);

    const loaded = await loadPagedThreadState(load, 'thread');

    expect(loaded).toEqual({ adapter: 'anthropic', state });
    expect(calls).toEqual([undefined, 1, 2, 3]);
    const page = pageOfThreadState('anthropic', state, 1).page;
    expect(page?.text.length).toBe(THREAD_STATE_PAGE_CHARS);
  });

  it('starts again when the state changes between pages', async () => {
    const before = stateOfSize(THREAD_STATE_PAGE_CHARS * 2);
    const after = stateOfSize(THREAD_STATE_PAGE_CHARS * 2 + 7);
    const { load } = loaderOf([before, after, after, after]);

    const loaded = await loadPagedThreadState(load, 'thread');

    expect(loaded.state).toEqual(after);
  });

  it('starts again when the state changes between pages without changing length', async () => {
    const before = stateOfSize(THREAD_STATE_PAGE_CHARS * 2);
    const after = {
      ...before,
      custom: { blob: 'y'.repeat(THREAD_STATE_PAGE_CHARS * 2) },
    } as unknown as PersistedThreadState;
    const { load } = loaderOf([before, after, after, after]);

    const loaded = await loadPagedThreadState(load, 'thread');

    expect(loaded.state).toEqual(after);
  });

  it('passes no state through as null', async () => {
    const { load } = loaderOf([]);

    const loaded = await loadPagedThreadState(load, 'thread');

    expect(loaded).toEqual({ adapter: 'anthropic', state: null });
  });
});
