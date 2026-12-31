/**
 * Turns an MCP server's tool listing into a zeitlich tool map. Workflow-safe:
 * pure functions over zod.
 *
 * The listing arrives from an activity, so it is recorded in history and a
 * replay builds the same tools. The schemas are converted with
 * `z.fromJSONSchema`, so the router validates the model's arguments before a
 * call leaves the workflow and the model sees the server's own schema back
 * (`z.toJSONSchema` of the converted one).
 */
import type {
  RouterContext,
  ToolHandlerResponse,
  ToolMap,
} from '../../lib/tool-router/types.ts';
import type {
  McpCallToolArgs,
  McpCallToolData,
  McpConnectionContext,
  McpToolDescriptor,
} from './types.ts';

import { z } from 'zod';

export type McpCallTool = (
  args: McpCallToolArgs,
  context: RouterContext,
) => Promise<ToolHandlerResponse<McpCallToolData, unknown>>;

export interface CreateMcpToolsOptions {
  tools: readonly McpToolDescriptor[];
  /** Usually the proxied `callTool` activity from {@link proxyMcpOps}. */
  callTool: McpCallTool;
  connection: McpConnectionContext;
  /** Keep only the tools this returns true for. Defaults to all. */
  include?: (tool: McpToolDescriptor) => boolean;
  /**
   * Rewrites a tool's description, e.g. to steer the model away from an
   * argument the workflow fills in.
   */
  describe?: (tool: McpToolDescriptor) => string;
}

/**
 * The server's schema as zod. A schema `fromJSONSchema` cannot express falls
 * back to any object, with the original appended to the description so the
 * model still sees it; the server validates the arguments either way.
 */
export function mcpInputSchema(inputSchema: Record<string, unknown>): {
  schema: z.ZodType;
  converted: boolean;
} {
  try {
    // `$schema` names a draft; the converter does not need it to read one.
    const { $schema: _draft, ...schema } = inputSchema;
    return {
      schema: z.fromJSONSchema(schema),
      converted: true,
    };
  } catch {
    return { schema: z.object({}).catchall(z.unknown()), converted: false };
  }
}

export function createMcpTools({
  tools,
  callTool,
  connection,
  include = () => true,
  describe = (tool) => tool.description,
}: CreateMcpToolsOptions): ToolMap {
  const map: ToolMap = {};
  for (const tool of tools) {
    if (!include(tool)) continue;
    const { schema, converted } = mcpInputSchema(tool.inputSchema);
    const description = converted
      ? describe(tool)
      : `${describe(tool)}\n\nArguments (JSON Schema): ${JSON.stringify(tool.inputSchema)}`;
    map[tool.name] = {
      name: tool.name,
      description,
      schema,
      handler: (args: Record<string, unknown>, context: RouterContext) =>
        callTool({ tool: tool.name, arguments: args, connection }, context),
    };
  }
  return map;
}
