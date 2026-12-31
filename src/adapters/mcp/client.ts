/**
 * Activity side of the MCP adapter: a client for one remote MCP server over
 * Streamable HTTP, exposed as two activity functions, `listTools` and
 * `callTool`.
 *
 * Every call opens its own connection. MCP servers here are stateless (a fresh
 * server per request), an activity can land on any worker, and the credential
 * is minted per connection by `connect`, so there is nothing a pooled client
 * could keep that would still be valid on the next call.
 */
import { toApplicationFailure } from '../../errors-temporal/index.ts';
import {
  classifyThrow,
  OperationalFailure,
} from '../../shared/errors/index.ts';

import { getActivityContext } from '../../lib/activity.ts';
import type {
  RouterContext,
  ToolHandlerResponse,
} from '../../lib/tool-router/types.ts';
import type {
  McpCallToolArgs,
  McpCallToolData,
  McpConnectionContext,
  McpListToolsInput,
  McpToolDescriptor,
} from './types.ts';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { Context } from '@temporalio/activity';
import { CancelledFailure } from '@temporalio/common';

const SOURCE = 'mcp';

/**
 * The server refused the connection itself: our credential, not the tool
 * call. Permanent, because the same token minted the same way is refused
 * again; it is a configuration fault to fix, not a blip to wait out.
 */
export class McpConnectionRejected extends OperationalFailure(
  'mcp.connection_rejected',
) {
  readonly status: number;

  constructor(status: number, options: { cause?: unknown } = {}) {
    super(`MCP server refused the connection with HTTP ${status}`, {
      retryHint: 'permanent',
      providerCode: String(status),
      ...options,
    });
    this.status = status;
  }
}

export interface McpConnection {
  url: string | URL;
  /** Sent on every request, typically `authorization`. */
  headers?: Record<string, string>;
  /** Makes every request to the server in place of the global `fetch`. */
  fetch?: FetchLike;
}

export interface McpConnectInput {
  connection: McpConnectionContext;
  /** The workflow on whose behalf the activity runs. */
  workflowId: string;
}

export interface McpClientOpsConfig {
  /**
   * Resolves where to connect and with what credential. Called once per
   * activity attempt, so a short-lived token is fresh on every retry.
   */
  connect: (input: McpConnectInput) => Promise<McpConnection> | McpConnection;
  /** Reported to the server in `initialize`. */
  clientInfo?: { name: string; version: string };
  /** Per-request timeout, in ms. Defaults to the SDK's 60s. */
  requestTimeoutMs?: number;
  /**
   * The key sent as `_meta.idempotencyKey` with every tool call, so a server
   * can recognise an activity retry of a call it already ran (the response
   * was lost, not the call). It must be the same on every attempt of one
   * call and different between calls. Defaults to
   * {@link defaultMcpIdempotencyKey}; return `undefined` to send no key.
   */
  idempotencyKey?: (input: McpIdempotencyKeyInput) => string | undefined;
  /**
   * Sees each result the server answered a tool call with, in full: the
   * model reads only its {@link renderMcpContent} rendering.
   */
  onResult?: (input: McpToolResultInput) => Promise<void>;
}

export interface McpToolResultInput {
  args: McpCallToolArgs;
  /** Absent for a call made outside an agent thread. */
  context?: RouterContext;
  result: Record<string, unknown>;
}

export interface McpIdempotencyKeyInput {
  /** The calling workflow's id, or '' outside an activity. */
  workflowId: string;
  /** Absent for a call made outside an agent thread. */
  context?: RouterContext;
}

/**
 * `<workflowId>/<toolCallId>`: both are fixed in workflow history, so every
 * retry of one call derives the same key, and the model issues a fresh
 * `toolCallId` per call. `undefined` (no key) outside an activity.
 */
export function defaultMcpIdempotencyKey({
  workflowId,
  context,
}: McpIdempotencyKeyInput): string | undefined {
  if (!workflowId || !context?.toolCallId) return undefined;
  return `${workflowId}/${context.toolCallId}`;
}

export interface McpClientOps {
  listTools(input: McpListToolsInput): Promise<McpToolDescriptor[]>;
  /** `context` is the agent thread's call; leave it out for a call made outside one. */
  callTool(
    args: McpCallToolArgs,
    context?: RouterContext,
  ): Promise<ToolHandlerResponse<McpCallToolData, string>>;
}

/** Text the model can read from a tool result's content blocks. */
export function renderMcpContent(result: Record<string, unknown>): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const parts = blocks.map((block: unknown) => {
    const b = block as {
      type?: string;
      text?: unknown;
      resource?: { text?: unknown; uri?: unknown };
    };
    if (b.type === 'text' && typeof b.text === 'string') return b.text;
    if (b.type === 'resource' && typeof b.resource?.text === 'string') {
      return b.resource.text;
    }
    return `[${b.type ?? 'unknown'} content omitted]`;
  });
  if (parts.length === 0 && result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent);
  }
  return parts.join('\n');
}

/** The calling workflow's id, or '' outside an activity (tests). */
function currentWorkflowId(): string {
  try {
    return Context.current().info.workflowExecution?.workflowId ?? '';
  } catch {
    return '';
  }
}

function throwIfCancelled(error: unknown, signal: AbortSignal | undefined) {
  if (!signal?.aborted) return;
  throw new CancelledFailure(
    'MCP request aborted',
    undefined,
    error instanceof Error ? error : undefined,
  );
}

/** A transport or connection failure: never handed to the model. */
function mapConnectionThrow(error: unknown, signal?: AbortSignal): never {
  throwIfCancelled(error, signal);
  if (
    error instanceof StreamableHTTPError &&
    (error.code === 401 || error.code === 403)
  ) {
    throw toApplicationFailure(
      new McpConnectionRejected(error.code, { cause: error }),
    );
  }
  const failure = classifyThrow(error, { source: SOURCE });
  if (failure) throw toApplicationFailure(failure);
  throw error;
}

export function createMcpClientOps({
  connect,
  clientInfo = { name: 'zeitlich', version: '1.0.0' },
  requestTimeoutMs,
  idempotencyKey = defaultMcpIdempotencyKey,
  onResult,
}: McpClientOpsConfig): McpClientOps {
  async function withClient<T>(
    connection: McpConnectionContext,
    use: (client: Client, signal: AbortSignal | undefined) => Promise<T>,
  ): Promise<T> {
    const { signal } = getActivityContext();
    const target = await connect({
      connection,
      workflowId: currentWorkflowId(),
    });
    const transport = new StreamableHTTPClientTransport(
      typeof target.url === 'string' ? new URL(target.url) : target.url,
      {
        ...(target.headers && { requestInit: { headers: target.headers } }),
        ...(target.fetch && { fetch: target.fetch }),
      },
    );
    const client = new Client(clientInfo);
    try {
      try {
        await client.connect(transport, {
          ...(signal && { signal }),
          ...(requestTimeoutMs !== undefined && { timeout: requestTimeoutMs }),
        });
      } catch (error) {
        mapConnectionThrow(error, signal);
      }
      return await use(client, signal);
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  const requestOptions = (signal: AbortSignal | undefined) => ({
    ...(signal && { signal }),
    ...(requestTimeoutMs !== undefined && { timeout: requestTimeoutMs }),
  });

  return {
    listTools: ({ connection }) =>
      withClient(connection, async (client, signal) => {
        const tools: McpToolDescriptor[] = [];
        let cursor: string | undefined;
        do {
          const page = await client
            .listTools(cursor ? { cursor } : {}, requestOptions(signal))
            .catch((error: unknown) => mapConnectionThrow(error, signal));
          for (const tool of page.tools) {
            tools.push({
              name: tool.name,
              description: tool.description ?? '',
              inputSchema: tool.inputSchema,
            });
          }
          cursor = page.nextCursor;
        } while (cursor);
        return tools;
      }),

    callTool: (callArgs, context) =>
      withClient(callArgs.connection, async (client, signal) => {
        const { tool, arguments: args } = callArgs;
        const key = idempotencyKey({
          workflowId: currentWorkflowId(),
          context,
        });
        let result: Record<string, unknown>;
        try {
          result = await client.callTool(
            {
              name: tool,
              arguments: args,
              ...(key !== undefined && { _meta: { idempotencyKey: key } }),
            },
            undefined,
            requestOptions(signal),
          );
        } catch (error) {
          // A JSON-RPC error is the server answering about this call (bad
          // arguments, a refused scope): the model can read it and adjust.
          // Anything else is the connection, and stays with Temporal's retry.
          if (error instanceof McpError) {
            throwIfCancelled(error, signal);
            return {
              toolResponse: `Error: ${error.message}`,
              data: { tool, isError: true },
            };
          }
          // The connection was accepted; a 403 on the call itself refuses
          // this one call, which the model can read and work around.
          if (error instanceof StreamableHTTPError && error.code === 403) {
            throwIfCancelled(error, signal);
            return {
              toolResponse: 'Error: the server refused this call (HTTP 403).',
              data: { tool, isError: true },
            };
          }
          mapConnectionThrow(error, signal);
        }
        await onResult?.({ args: callArgs, context, result });
        return {
          toolResponse: renderMcpContent(result),
          data: { tool, isError: result.isError === true },
        };
      }),
  };
}

/**
 * Registers the ops as activities under a scope, named the way
 * {@link proxyMcpOps} derives them. Pass `callTool` through a thread adapter's
 * `wrapHandler` first to save large results from inside the activity.
 */
export function createMcpActivities(
  scope: string,
  ops: {
    listTools: McpClientOps['listTools'];
    callTool: (
      args: McpCallToolArgs,
      context: RouterContext,
    ) => Promise<ToolHandlerResponse<McpCallToolData, unknown>>;
  },
) {
  const prefix = mcpActivityPrefix(scope);
  return {
    [`${prefix}ListTools`]: ops.listTools,
    [`${prefix}CallTool`]: ops.callTool,
  };
}

/** `mcp` + capitalised scope; shared with the workflow-side proxy. */
export function mcpActivityPrefix(scope: string): string {
  return `mcp${scope.charAt(0).toUpperCase()}${scope.slice(1)}`;
}
