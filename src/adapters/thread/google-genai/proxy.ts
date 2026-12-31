/**
 * Workflow-safe proxy for Google GenAI thread operations.
 *
 * Import this from `zeitlich/adapters/thread/google-genai/workflow`
 * in your Temporal workflow files.
 *
 * By default the scope is derived from `workflowInfo().workflowType`,
 * so activities are automatically namespaced per workflow.
 *
 * @example
 * ```typescript
 * import { proxyGoogleGenAiThreadOps } from 'zeitlich/adapters/thread/google-genai/workflow';
 *
 * // Auto-scoped to the current workflow name
 * const threadOps = proxyGoogleGenAiThreadOps();
 *
 * // Explicit scope override
 * const threadOps = proxyGoogleGenAiThreadOps("customScope");
 * ```
 */

import type { ThreadOps } from '../../../lib/session/types.ts';
import { createThreadOpsProxy } from '../../../lib/thread/proxy.ts';
import { ADAPTER_ID } from './adapter-id.ts';
import type { GoogleGenAiContent } from './thread-manager.ts';

import type { ActivityInterfaceFor } from '@temporalio/workflow';

export type { ThreadOpsProxyOptions } from '../../../lib/thread/proxy.ts';
export { ADAPTER_ID, type AdapterId } from './adapter-id.ts';

export function proxyGoogleGenAiThreadOps(
  scope?: string,
  options?: Parameters<typeof createThreadOpsProxy>[2],
): ActivityInterfaceFor<ThreadOps<GoogleGenAiContent>> {
  return createThreadOpsProxy(ADAPTER_ID, scope, options);
}
