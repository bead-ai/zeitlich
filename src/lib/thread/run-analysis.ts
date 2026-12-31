import type { AgentThreadRef } from '../run-reader/find-threads.ts';
import { emptySidecarRecord } from '../sidecar/record.ts';
import type { RunAnalysis } from '../sidecar/types.ts';
import type { PersistedThreadState } from '../state/types.ts';
import { getThreadMetaKey, getThreadStateKey } from './keys.ts';
import { sameExecution } from './lineage.ts';
import type { ThreadRedis } from './types.ts';

/**
 * Where an analysis made after the run landed on its thread. `not_latest`: a
 * later execution wrote the thread, or no ledger records this one, so the
 * thread's analysis is not this execution's to replace.
 */
export type ThreadAnalysisWrite = 'written' | 'not_latest' | 'not_hot';

/**
 * The state with `analysis` and the turn notes it carries as the thread's
 * sidecar record, the way a session's own sidecar leaves them, or `null` when the analysed execution
 * is not the latest to have written the thread.
 */
export function withThreadRunAnalysis(
  state: PersistedThreadState | null,
  analysis: RunAnalysis,
): PersistedThreadState | null {
  const latest = state?.lineage?.writers.reduce<
    (typeof state.lineage.writers)[number] | undefined
  >(
    (newest, writer) =>
      !newest || writer.startedAt > newest.startedAt ? writer : newest,
    undefined,
  );
  if (
    !state ||
    !latest ||
    !sameExecution(latest.execution, analysis.execution)
  ) {
    return null;
  }
  return {
    ...state,
    sidecar: {
      ...(state.sidecar ?? emptySidecarRecord()),
      entries: analysis.entries,
      dropped: analysis.entriesDropped,
      analysis,
    },
  };
}

// Replaces the state only while the thread is still hot and nobody saved it
// since it was read: a session resuming the thread writes its whole state, and
// a flush deletes it.
const COMPARE_AND_SET_STATE_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 0 then return -1 end
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
return 1
`;

const MAX_WRITE_ATTEMPTS = 3;

/**
 * Puts `analysis` on a hot thread's state. `not_hot` sends the caller to the
 * archive: the thread was never hot, or a flush moved it there. The caller
 * holds the thread's lock, so no flush is midway; the compare-and-set covers a
 * session saving its state meanwhile.
 */
export async function writeHotThreadRunAnalysis(
  redis: ThreadRedis,
  thread: AgentThreadRef,
  analysis: RunAnalysis,
): Promise<ThreadAnalysisWrite> {
  const stateKey = getThreadStateKey(thread.threadKey, thread.threadId);
  const metaKey = getThreadMetaKey(thread.threadKey, thread.threadId);
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    const raw = await redis.get(stateKey);
    if (raw === null) {
      return (await redis.exists(metaKey)) > 0 ? 'not_latest' : 'not_hot';
    }
    const next = withThreadRunAnalysis(
      JSON.parse(raw) as PersistedThreadState,
      analysis,
    );
    if (!next) return 'not_latest';
    const replaced = (await redis.eval(COMPARE_AND_SET_STATE_SCRIPT, {
      keys: [stateKey, metaKey],
      arguments: [raw, JSON.stringify(next)],
    })) as number;
    if (replaced === 1) return 'written';
    if (replaced === -1) return 'not_hot';
  }
  throw new Error(
    `Thread ${thread.threadKey}/${thread.threadId} kept changing while its analysis was written`,
  );
}
