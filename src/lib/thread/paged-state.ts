import { arrayFingerprint } from '../state/stored-copy.ts';
import type {
  LoadedThreadState,
  LoadThreadStateOptions,
  PersistedThreadState,
} from '../state/types.ts';

import { ApplicationFailure } from '@temporalio/common';

export const THREAD_STATE_PAGE_CHARS = 192 * 1024;

const MAX_ASSEMBLY_ATTEMPTS = 3;

export function pageOfThreadState(
  adapter: string,
  state: PersistedThreadState | null,
  page: number | undefined,
): LoadedThreadState {
  if (state === null) return { adapter, state };
  const text = JSON.stringify(state);
  if (page === undefined && text.length <= THREAD_STATE_PAGE_CHARS) {
    return { adapter, state };
  }
  const index = page ?? 0;
  const start = index * THREAD_STATE_PAGE_CHARS;
  return {
    adapter,
    state: null,
    page: {
      index,
      count: Math.ceil(text.length / THREAD_STATE_PAGE_CHARS),
      length: text.length,
      version: arrayFingerprint(text),
      text: text.slice(start, start + THREAD_STATE_PAGE_CHARS),
    },
  };
}

type LoadThreadState = (
  threadId: string,
  threadKey?: string,
  options?: LoadThreadStateOptions,
) => Promise<LoadedThreadState>;

export async function loadPagedThreadState(
  load: LoadThreadState,
  threadId: string,
  threadKey?: string,
  options?: LoadThreadStateOptions,
): Promise<LoadedThreadState> {
  for (let attempt = 0; attempt < MAX_ASSEMBLY_ATTEMPTS; attempt++) {
    const first = await load(threadId, threadKey, options);
    if (!first.page) return first;

    const { count, version } = first.page;
    const texts = [first.page.text];
    let consistent = true;
    for (let index = 1; index < count; index++) {
      const next = await load(threadId, threadKey, { ...options, page: index });
      if (next.page?.version !== version || next.page.index !== index) {
        consistent = false;
        break;
      }
      texts.push(next.page.text);
    }
    if (!consistent) continue;

    const text = texts.join('');
    return {
      adapter: first.adapter,
      state: JSON.parse(text) as PersistedThreadState,
    };
  }
  throw ApplicationFailure.nonRetryable(
    `The state of thread ${threadId} kept changing while its pages were read`,
    'ThreadStatePagesChanged',
  );
}
