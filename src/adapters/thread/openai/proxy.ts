/**
 * Workflow-safe proxy for OpenAI thread operations.
 *
 * Import this from `zeitlich/adapters/thread/openai/workflow`
 * in your Temporal workflow files.
 *
 * By default the scope is derived from `workflowInfo().workflowType`,
 * so activities are automatically namespaced per workflow.
 *
 * @example
 * ```typescript
 * import { proxyOpenAiThreadOps } from 'zeitlich/adapters/thread/openai/workflow';
 *
 * // Auto-scoped to the current workflow name
 * const threadOps = proxyOpenAiThreadOps();
 *
 * // Explicit scope override
 * const threadOps = proxyOpenAiThreadOps("customScope");
 * ```
 */

import type { ThreadOps } from '../../../lib/session/types.ts';
import { createThreadOpsProxy } from '../../../lib/thread/proxy.ts';
import { ADAPTER_ID } from './adapter-id.ts';
import type { OpenAiContent } from './thread-manager.ts';

import type { ActivityInterfaceFor } from '@temporalio/workflow';

export type { ThreadOpsProxyOptions } from '../../../lib/thread/proxy.ts';
export { ADAPTER_ID, type AdapterId } from './adapter-id.ts';

export function proxyOpenAiThreadOps(
  scope?: string,
  options?: Parameters<typeof createThreadOpsProxy>[2],
): ActivityInterfaceFor<ThreadOps<OpenAiContent>> {
  return createThreadOpsProxy(ADAPTER_ID, scope, options);
}
