/** The provider keeps a prompt cache entry five minutes from its last use; this stays under it. */
export const CACHE_LEAD_WARM_MS = 240_000;
/** A lead whose first model response takes longer than this is no longer waited for. */
export const CACHE_LEAD_WAIT_MS = 45_000;

/**
 * Subagents launched together would each write the same opening to the
 * prompt cache: their tools, system prompt and whatever else their first
 * requests share are alike, and none can read an entry another is still
 * writing. So the first of a kind goes ahead, and the others wait until its
 * first model response is back and read what it wrote.
 */
export interface CacheLead {
  /** Resolves once a subagent of `kind` may start. */
  enter: (kind: string) => Promise<void>;
  /** A subagent of `kind` has had a model response. */
  warmed: (kind: string) => void;
  /** A subagent of `kind` ended, or never started, with or without a model response. */
  ended: (kind: string) => void;
}

export function createCacheLead({
  now,
  wait,
  warmForMs = CACHE_LEAD_WARM_MS,
  waitForMs = CACHE_LEAD_WAIT_MS,
}: {
  now: () => number;
  /** Resolves once `ready` holds or `timeoutMs` has passed, as a workflow's `condition` does. */
  wait: (ready: () => boolean, timeoutMs: number) => Promise<unknown>;
  /** How long after a model response the cache is taken to hold a kind's opening. */
  warmForMs?: number;
  /** The longest a subagent waits for the one ahead of it. */
  waitForMs?: number;
}): CacheLead {
  const kinds = new Map<string, { leading: boolean; warmUntil: number }>();
  const of = (kind: string) => {
    let state = kinds.get(kind);
    if (!state) {
      state = { leading: false, warmUntil: 0 };
      kinds.set(kind, state);
    }
    return state;
  };
  return {
    enter: async (kind) => {
      const state = of(kind);
      const warm = () => now() < state.warmUntil;
      if (!warm() && state.leading) {
        await wait(() => warm() || !state.leading, waitForMs);
      }
      // Of the subagents a failed lead leaves waiting, one leads and the
      // others go with it rather than wait a second time.
      if (!warm()) state.leading = true;
    },
    warmed: (kind) => {
      const state = of(kind);
      state.leading = false;
      state.warmUntil = now() + warmForMs;
    },
    ended: (kind) => {
      of(kind).leading = false;
    },
  };
}
