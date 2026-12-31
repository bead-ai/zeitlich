import type { LineageInit, ThreadInit } from '../lifecycle.ts';
import { resolveRunGroup, type ThreadLineage } from '../thread/lineage.ts';
import type { ThreadOps } from './types.ts';

import {
  type ActivityInterfaceFor,
  upsertSearchAttributes,
  workflowInfo,
} from '@temporalio/workflow';

export function firstKeyword(value: unknown): string | undefined {
  return Array.isArray(value) && typeof value[0] === 'string'
    ? value[0]
    : undefined;
}

/**
 * Sets the run group's search attribute before the session does, for an agent
 * that starts executions first: they inherit the attribute, so they join the
 * group the session will resolve. Returns the group's id, or undefined when
 * the agent has no group attribute.
 */
export async function publishRunGroup({
  thread,
  lineage,
  groupSearchAttribute,
  threadOps,
  threadKey,
}: {
  thread?: ThreadInit;
  lineage?: LineageInit;
  groupSearchAttribute?: string;
  threadOps: Pick<
    ActivityInterfaceFor<ThreadOps<unknown>>,
    'hydrateThread' | 'loadThreadState'
  >;
  threadKey?: string;
}): Promise<string | undefined> {
  if (!groupSearchAttribute) return undefined;
  const info = workflowInfo();
  const inherited = firstKeyword(info.searchAttributes[groupSearchAttribute]);
  if (inherited !== undefined) return inherited;

  const threadMode = thread?.mode ?? 'new';
  let threadLedger: ThreadLineage | null = null;
  if (thread && thread.mode !== 'new') {
    await threadOps.hydrateThread(thread.threadId, threadKey);
    const loaded = await threadOps.loadThreadState(thread.threadId, threadKey, {
      omit: [
        'actionLog',
        'custom',
        'fileNotices',
        'memoryNotices',
        'requestPrefixes',
        'sidecar',
      ],
    });
    threadLedger = loaded.state?.lineage ?? null;
  }
  const { groupRunId } = resolveRunGroup({
    execution: { workflowId: info.workflowId, runId: info.runId },
    ...(info.parent && {
      parent: { workflowId: info.parent.workflowId, runId: info.parent.runId },
    }),
    ...(info.root && {
      root: { workflowId: info.root.workflowId, runId: info.root.runId },
    }),
    opensGroup: lineage?.group === 'new',
    threadMode,
    threadLedger,
  });
  upsertSearchAttributes({ [groupSearchAttribute]: [groupRunId] });
  return groupRunId;
}
