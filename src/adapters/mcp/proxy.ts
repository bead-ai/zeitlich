/**
 * Workflow-safe side of the MCP adapter.
 *
 * Import this from `zeitlich/adapters/mcp/workflow` in workflow files. It
 * never imports the MCP SDK: the calls happen in the activities registered by
 * `createMcpActivities` on the worker.
 *
 * @example
 * ```typescript
 * const mcp = proxyMcpOps();
 * const connection = { memberId, organizationId };
 * const listed = await mcp.listTools({ connection });
 * const tools = createMcpTools({
 *   tools: listed,
 *   callTool: mcp.callTool,
 *   connection,
 * });
 * ```
 */
import type {
  RouterContext,
  ToolHandlerResponse,
} from '../../lib/tool-router/types.ts';
import type {
  McpCallToolArgs,
  McpCallToolData,
  McpListToolsInput,
  McpToolDescriptor,
} from './types.ts';

import {
  type ActivityOptions,
  proxyActivities,
  workflowInfo,
} from '@temporalio/workflow';

export {
  type CreateMcpToolsOptions,
  createMcpTools,
  type McpCallTool,
  mcpInputSchema,
} from './tools.ts';
export type * from './types.ts';

export interface McpOps {
  listTools(input: McpListToolsInput): Promise<McpToolDescriptor[]>;
  callTool(
    args: McpCallToolArgs,
    context: RouterContext,
  ): Promise<ToolHandlerResponse<McpCallToolData, unknown>>;
}

/**
 * A listing is cheap; a tool call is whatever the server does, bounded by its
 * own request timeout. Retries cover the connection, since a JSON-RPC error
 * comes back as a result rather than a throw.
 */
const DEFAULT_OPTIONS: ActivityOptions = {
  startToCloseTimeout: '3m',
  retry: {
    maximumAttempts: 4,
    initialInterval: '2s',
    maximumInterval: '30s',
    backoffCoefficient: 2,
  },
};

/** Must match `mcpActivityPrefix` on the activity side. */
function prefixFor(scope: string): string {
  return `mcp${scope.charAt(0).toUpperCase()}${scope.slice(1)}`;
}

/**
 * @param scope - Defaults to `workflowInfo().workflowType`, matching
 *   `createMcpActivities(scope, …)` on the worker.
 */
export function proxyMcpOps(
  scope?: string,
  options: ActivityOptions = DEFAULT_OPTIONS,
): McpOps {
  const prefix = prefixFor(scope ?? workflowInfo().workflowType);
  const acts = proxyActivities(options);
  return {
    listTools: acts[`${prefix}ListTools`] as McpOps['listTools'],
    callTool: acts[`${prefix}CallTool`] as McpOps['callTool'],
  };
}
