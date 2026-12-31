/**
 * MCP adapter, activity side: register `createMcpActivities(scope,
 * createMcpClientOps(...))` on the worker and use the workflow side from
 * `zeitlich/adapters/mcp/workflow`.
 */
export {
  createMcpActivities,
  createMcpClientOps,
  defaultMcpIdempotencyKey,
  type McpClientOps,
  type McpClientOpsConfig,
  type McpConnectInput,
  type McpConnection,
  McpConnectionRejected,
  type McpIdempotencyKeyInput,
  type McpToolResultInput,
  mcpActivityPrefix,
  renderMcpContent,
} from './client.ts';
export type * from './types.ts';
