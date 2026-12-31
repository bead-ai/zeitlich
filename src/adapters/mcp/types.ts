/**
 * Wire types shared by the MCP adapter's activity and workflow sides. Pure
 * types only: the workflow side imports this from the V8 sandbox.
 */

/**
 * What the workflow tells the activity about the connection it wants, beyond
 * the scope the activity was registered under: which user, which tenant, and
 * so on. Recorded in workflow history on every call, so it must never carry a
 * credential. The activity's `connect` turns it into one.
 */
export type McpConnectionContext = Readonly<Record<string, string>>;

/** One tool as the server lists it. */
export interface McpToolDescriptor {
  name: string;
  description: string;
  /** JSON Schema of the arguments, as the server declares it. */
  inputSchema: Record<string, unknown>;
}

export interface McpListToolsInput {
  connection: McpConnectionContext;
}

export interface McpCallToolArgs {
  /** The server's name for the tool. */
  tool: string;
  arguments: Record<string, unknown>;
  connection: McpConnectionContext;
}

/** Handed to hooks; the text the model reads travels as `toolResponse`. */
export interface McpCallToolData {
  tool: string;
  /** The server answered, and said the call failed. */
  isError: boolean;
}
