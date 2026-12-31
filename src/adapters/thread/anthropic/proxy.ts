/**
 * Workflow-safe proxy for Anthropic thread operations.
 *
 * Import this from `zeitlich/adapters/thread/anthropic/workflow`
 * in your Temporal workflow files.
 *
 * By default the scope is derived from `workflowInfo().workflowType`,
 * so activities are automatically namespaced per workflow.
 *
 * @example
 * ```typescript
 * import { proxyAnthropicThreadOps } from 'zeitlich/adapters/thread/anthropic/workflow';
 *
 * // Auto-scoped to the current workflow name
 * const threadOps = proxyAnthropicThreadOps();
 *
 * // Explicit scope override
 * const threadOps = proxyAnthropicThreadOps("customScope");
 * ```
 */

import type { ThreadOps } from '../../../lib/session/types.ts';
import { createThreadOpsProxy } from '../../../lib/thread/proxy.ts';
import { ADAPTER_ID } from './adapter-id.ts';
import type { AnthropicContent } from './thread-manager.ts';

import type { ActivityInterfaceFor } from '@temporalio/workflow';

export type { ThreadOpsProxyOptions } from '../../../lib/thread/proxy.ts';
export { ADAPTER_ID, type AdapterId } from './adapter-id.ts';
export {
  ANTHROPIC_ROUTE_CHAIN_MAX_ATTEMPTS,
  type AnthropicPrimaryRoute,
  RUN_AGENT_WITH_BEDROCK_FALLBACK_MAX_ATTEMPTS,
  RUN_AGENT_WITH_MANTLE_FALLBACK_MAX_ATTEMPTS,
} from './route-chain.ts';

export function proxyAnthropicThreadOps(
  scope?: string,
  options?: Parameters<typeof createThreadOpsProxy>[2],
): ActivityInterfaceFor<ThreadOps<AnthropicContent>> {
  return createThreadOpsProxy(ADAPTER_ID, scope, options);
}
