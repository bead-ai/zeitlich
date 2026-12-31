import { virtualFsActivityName } from './activity-names.ts';
import type {
  FileEntryMetadata,
  FileResolver,
  PrefixedVirtualFsOps,
} from './types.ts';

/**
 * The worker side of the session's `virtualFs.ops`: registers
 * `virtualFs<Scope>ResolveFileTree` for `proxyVirtualFsOps(scope)` to call.
 * `bindVirtualFs(...).activities(scope)` is the same, for a worker that also
 * wraps tool handlers.
 */
export function createVirtualFsActivities<
  S extends string,
  TCtx = unknown,
  TMeta = FileEntryMetadata,
>(
  resolver: FileResolver<TCtx, TMeta>,
  scope: S,
): PrefixedVirtualFsOps<S, TCtx, TMeta> {
  return {
    [virtualFsActivityName(scope, 'resolveFileTree')]: async (ctx: TCtx) => ({
      fileTree: await resolver.resolveEntries(ctx),
    }),
  } as PrefixedVirtualFsOps<S, TCtx, TMeta>;
}
