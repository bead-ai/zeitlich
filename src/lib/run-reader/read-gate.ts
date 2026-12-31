/**
 * Bounds what a process reads at once: callers of the same key share one
 * read and its result, and at most `maxConcurrent` distinct keys are read at
 * a time while the rest wait their turn. A read that needs another read
 * must take it through a different gate, or the two can wait on each other.
 */
export interface ReadGate<T> {
  run(key: string, read: () => Promise<T>): Promise<T>;
}

export function createReadGate<T>({
  maxConcurrent,
}: {
  maxConcurrent: number;
}): ReadGate<T> {
  const inFlight = new Map<string, Promise<T>>();
  const waiting: (() => void)[] = [];
  let active = 0;

  const acquire = async () => {
    if (active < Math.max(1, maxConcurrent)) {
      active++;
      return;
    }
    // The releasing read hands its slot over, so `active` is unchanged.
    await new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };

  return {
    run(key, read) {
      const shared = inFlight.get(key);
      if (shared) return shared;
      const started = (async () => {
        await acquire();
        try {
          return await read();
        } finally {
          release();
          inFlight.delete(key);
        }
      })();
      inFlight.set(key, started);
      return started;
    },
  };
}

/**
 * The same gate with its keys prefixed by `scope`. A read through guarded
 * storage must only be shared with callers that hold the same guard, so each
 * scope gets its own keys while every scope still counts against one bound.
 */
export function scopeReadGate<T>(
  gate: ReadGate<T>,
  scope: string,
): ReadGate<T> {
  return { run: (key, read) => gate.run(`${scope}\n${key}`, read) };
}
