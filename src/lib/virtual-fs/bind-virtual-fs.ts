import { toApplicationDefect } from '../../errors-temporal/index.ts';

import { queryParentVirtualFsState } from '../activity.ts';
import type { JsonValue } from '../state/types.ts';
import type {
  ActivityToolHandler,
  RouterContext,
} from '../tool-router/types.ts';
import { VirtualFileSystem } from './filesystem.ts';
import { createVirtualFsActivities } from './manager.ts';
import type {
  FileEntryMetadata,
  FileResolver,
  PrefixedVirtualFsOps,
  VirtualFsContext,
  VirtualFsState,
} from './types.ts';

import type { WorkflowClient } from '@temporalio/client';

export interface VirtualFsBinding<TCtx, TMeta> {
  /** `virtualFs<Scope>ResolveFileTree`, for the workflow's `proxyVirtualFsOps(scope)`. */
  activities<S extends string>(scope: S): PrefixedVirtualFsOps<S, TCtx, TMeta>;
  /**
   * A tool handler given the calling workflow's virtual filesystem as
   * `context.virtualFs`. What it writes through it comes back as the
   * response's `fileWrites`, so the session re-resolves its tree and counts
   * them as the model's own.
   */
  wrap<TArgs, TResult, TToolResponse = JsonValue>(
    handler: ActivityToolHandler<
      TArgs,
      TResult,
      VirtualFsContext<TCtx, TMeta>,
      TToolResponse
    >,
  ): ActivityToolHandler<TArgs, TResult, RouterContext, TToolResponse>;
  /**
   * The calling workflow's virtual filesystem, for an activity that is not a
   * tool handler. A tool handler that uses it returns its `writes` as
   * `fileWrites` itself.
   */
  resolve(): Promise<VirtualFileSystem<TCtx, TMeta>>;
}

/**
 * The worker side of a session's `virtualFs`: each call builds an ephemeral
 * {@link VirtualFileSystem} from the tree and context the calling workflow
 * holds, over `resolver`. A workflow whose session has no `virtualFs` is a
 * misconfiguration, and fails the activity as a defect.
 *
 * @example
 * ```typescript
 * const viewFs = bindVirtualFs(temporalClient.workflow, resolver);
 * return {
 *   ...viewFs.activities('View'),
 *   handleReadFileToolResult: viewFs.wrap(readFileHandler),
 * };
 * ```
 */
export function bindVirtualFs<TCtx, TMeta = FileEntryMetadata>(
  client: WorkflowClient,
  resolver: FileResolver<TCtx, TMeta>,
): VirtualFsBinding<TCtx, TMeta> {
  const resolve = async () => {
    const state = await queryParentVirtualFsState<Partial<
      VirtualFsState<TCtx, TMeta>
    > | null>(client);
    if (!state?.fileTree) {
      throw toApplicationDefect(
        new Error(
          'The calling workflow has no virtual filesystem: its session needs `virtualFs`',
        ),
      );
    }
    return new VirtualFileSystem(
      state.fileTree,
      resolver,
      state.virtualFsCtx as TCtx,
    );
  };

  return {
    activities: (scope) => createVirtualFsActivities(resolver, scope),
    wrap: (handler) => async (args, context) => {
      const virtualFs = await resolve();
      const response = await handler(args, { ...context, virtualFs });
      const { writes } = virtualFs;
      return writes ? { ...response, fileWrites: writes } : response;
    },
    resolve,
  };
}
