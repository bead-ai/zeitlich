import {
  createRunInspectTools,
  type RunInspectResult,
  type RunInspectTool,
} from './tools.ts';
import type { RunInspectDeps } from './types.ts';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

export const RUN_INSPECT_SERVER_NAME = 'zeitlich-run-inspect';
export const RUN_INSPECT_SERVER_VERSION = '0.1.0';

export interface RegisterRunInspectToolsOptions {
  /** Put before every tool name, for a host whose own tools would collide. */
  prefix?: string;
  /**
   * Wraps each handler, as a host's boundary does: the place to log a call,
   * turn a throw into a result the model can read, and hold a request's slot
   * until the work settles. Nothing is caught without it.
   */
  guarded?: <Args extends unknown[]>(
    tool: string,
    handler: (...args: Args) => Promise<CallToolResult>,
  ) => (...args: Args) => Promise<CallToolResult>;
  /** The tools to register; all of them when omitted. */
  tools?: RunInspectTool[];
}

/**
 * A result has a text the model reads and, when the call went through, the
 * same answer as data. A refusal is an ordinary result carrying `isError`, so
 * the client hands the text back to the model instead of treating it as data.
 */
export function toCallToolResult(result: RunInspectResult): CallToolResult {
  if (!result.ok) {
    return { content: [{ type: 'text', text: result.refusal }], isError: true };
  }
  return {
    content: [{ type: 'text', text: result.text }],
    structuredContent: result.data as Record<string, unknown>,
  };
}

/** Registers the inspection tools on a server a host already runs. */
export function registerRunInspectTools(
  server: McpServer,
  deps: RunInspectDeps,
  options: RegisterRunInspectToolsOptions = {},
): void {
  const guarded =
    options.guarded ??
    (<Args extends unknown[]>(
      _tool: string,
      handler: (...args: Args) => Promise<CallToolResult>,
    ) => handler);
  for (const tool of options.tools ?? createRunInspectTools(deps)) {
    const name = `${options.prefix ?? ''}${tool.name}`;
    server.registerTool(
      name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
      },
      guarded(name, async (args: unknown) =>
        toCallToolResult(await tool.handler(args as never)),
      ),
    );
  }
}

/** A server with only the inspection tools; the host picks the transport. */
export function createRunInspectMcpServer(
  deps: RunInspectDeps,
  info: { name?: string; title?: string; version?: string } = {},
  options: RegisterRunInspectToolsOptions = {},
): McpServer {
  const server = new McpServer({
    name: info.name ?? RUN_INSPECT_SERVER_NAME,
    ...(info.title && { title: info.title }),
    version: info.version ?? RUN_INSPECT_SERVER_VERSION,
  });
  registerRunInspectTools(server, deps, options);
  return server;
}
