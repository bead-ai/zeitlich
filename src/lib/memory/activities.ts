import { memoryActivityName } from './activity-names.ts';
import type { MemorySet, PrefixedMemoryOps } from './types.ts';

/**
 * The worker side of the session's `memory.ops`: registers
 * `memory<Scope>LoadMemory` for `proxyMemoryOps(scope)` to call.
 */
export function createMemoryActivities<S extends string, TCtx = unknown>(
  load: (ctx: TCtx) => Promise<MemorySet>,
  scope: S,
): PrefixedMemoryOps<S, TCtx> {
  return {
    [memoryActivityName(scope, 'loadMemory')]: load,
  } as PrefixedMemoryOps<S, TCtx>;
}
