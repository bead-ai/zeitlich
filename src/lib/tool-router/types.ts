import type {
  ActionLogEmit,
  ToolActionLogConfig,
} from '../action-log/types.ts';
import type {
  BackgroundToolLaunch,
  RunInBackground,
} from '../background-tool/background-tool.ts';
import type { SandboxCalls, SandboxUse } from '../sandbox/calls.ts';
import type { SandboxSnapshot } from '../sandbox/types.ts';
import type {
  SidecarContext,
  SidecarTurnOption,
  SidecarTurnSettings,
} from '../sidecar/guidance.ts';
import type { JsonValue } from '../state/types.ts';
import type { TokenUsage, ToolResultConfig } from '../types.ts';
import type { FileWrites } from '../virtual-fs/changes.ts';

import type { ActivityFunctionWithOptions } from '@temporalio/workflow';
import type { z } from 'zod';

/**
 * A tool definition with a name, description, and Zod schema for arguments.
 * Does not include a handler - use ToolWithHandler for tools with handlers.
 */
export interface ToolDefinition<
  TName extends string = string,
  TSchema extends z.ZodType = z.ZodType,
> {
  name: TName;
  description: string;
  schema: TSchema;
  /**
   * Anthropic only: constrain the model's arguments to `schema`. All strict
   * tools in a request share one grammar the API caps in size, so check the
   * agent's whole tool set before setting it.
   */
  strict?: boolean;
  max_uses?: number;
}

/**
 * A tool definition with an integrated handler function.
 * This is the primary type for defining tools in the router.
 */
export interface ToolWithHandler<
  TName extends string = string,
  TSchema extends z.ZodType = z.ZodType,
  TResult = unknown,
  TContext extends RouterContext = RouterContext,
  TToolResponse = JsonValue,
> {
  name: TName;
  description: string;
  schema: TSchema;
  handler: ToolHandler<z.infer<TSchema>, TResult, TContext, TToolResponse>;
  /** See {@link ToolDefinition.strict}. */
  strict?: boolean;
  max_uses?: number;
  /** Whether this tool is available to the agent (default: true). Disabled tools are excluded from definitions and rejected at parse time. */
  enabled?: boolean | (() => boolean);
  /** Per-tool lifecycle hooks (run in addition to global hooks) */
  hooks?: ToolHooks<z.infer<TSchema>, TResult>;
  /**
   * Action-log rules for this tool: its own `tool.start` / `tool.end`
   * kinds (unioned with the session's `actionLog.kinds`; `false` opts out
   * of those) and a `describe` that runs before the session's — the same
   * per-tool-first order as `hooks`.
   */
  actionLog?: ToolActionLogConfig;
  /**
   * Derives a `stateUpdate` from this call's args/result, declared on the
   * registration instead of a handler that may not be workflow-side code
   * (e.g. a `proxyActivities` handler) or one whose return type is shared
   * with something else (e.g. a subagent's own result schema).
   *
   * Runs only when the handler returned (not on skip/throw/unknown-tool/
   * rewind — same contract as `ToolHandlerResponse.stateUpdate`) and is
   * shallow-merged over it, so this can override or add keys the handler
   * itself didn't set. Applied through the same
   * `applyStateUpdate`/`stateUpdateResolvers` path.
   */
  stateUpdate?: (ctx: {
    args: z.infer<TSchema>;
    result: TResult;
    metadata?: Record<string, unknown>;
  }) => Record<string, JsonValue> | undefined;
  /**
   * Re-resolves the session's virtual-fs `fileTree` after this call, so the
   * next turn sees the files it changed. The tree is refreshed once per batch
   * of tool calls, after every call in it settled, however many asked. A
   * handler that threw may still have written files, so it asks too; a
   * predicate then sees `result: undefined`. A skipped call or a rewind does
   * not ask. Needs the session's `virtualFs`. A handler that returns
   * `fileWrites` refreshes without it; what a refresh finds beyond those
   * writes is news to the model.
   */
  refreshFileTree?: RefreshFileTreeOption<z.infer<TSchema>, TResult>;
  /**
   * With the session's `virtualFs.fileChanges` in `manual` mode: after this
   * call (and the batch's refresh), tell the model what changed, at the next
   * tool result or user message. Same option shape as `refreshFileTree`.
   */
  notifyFileChanges?: RefreshFileTreeOption<z.infer<TSchema>, TResult>;
  /** How the call meets the session's sandbox; see {@link SandboxUse}. */
  sandbox?: SandboxUse;
  /**
   * What the sidecar should check about this call, such as whether what it
   * submitted matches what the agent was asked: sent with the note on the
   * turn that made it and with the final report, never to the agent. Runs
   * only when the handler returned, like `stateUpdate`, and is kept on the
   * thread whether or not a sidecar runs, so an analysis after the run sees it.
   */
  sidecarContext?: SidecarContext<z.infer<TSchema>, TResult>;
  /**
   * How the sidecar is asked for the note on the turn that made this call,
   * such as a higher effort for a call worth checking closely; the next turn
   * goes back to the session's own. Runs only when the handler returned.
   */
  sidecarTurn?: SidecarTurnOption<z.infer<TSchema>, TResult>;
}

/** `true`, or a predicate over the call's args and result (`undefined` when it threw). */
export type RefreshFileTreeOption<TArgs = unknown, TResult = unknown> =
  boolean | ((ctx: { args: TArgs; result: TResult | undefined }) => boolean);

/**
 * `F` with bivariant parameters: a registry entry typed with it accepts a
 * function over narrower arguments, which a plain function type rejects.
 */
type Bivariant<F extends (...args: never[]) => unknown> = {
  bivarianceHack(...args: Parameters<F>): ReturnType<F>;
}['bivarianceHack'];

type BivariantHooks = {
  [K in keyof ToolHooks]-?: Bivariant<NonNullable<ToolHooks[K]>>;
};

/**
 * A map of tool keys to tool definitions with handlers.
 *
 * The entries hold tools of different argument and result types, so their
 * functions are bivariant. Type safety for individual tools is enforced by
 * `defineTool()` at the definition site and generic inference utilities like
 * `InferToolResults<T>` at the consumption site.
 */
export type ToolMap = Record<
  string,
  {
    name: string;
    description: string | (() => string);
    schema: z.ZodType | (() => z.ZodType);
    handler: Bivariant<ToolHandler<unknown, unknown, RouterContext, unknown>>;
    strict?: boolean;
    max_uses?: number;
    enabled?: boolean | (() => boolean);
    hooks?: Partial<BivariantHooks>;
    actionLog?: ToolActionLogConfig;
    stateUpdate?: Bivariant<
      (ctx: {
        args: unknown;
        result: unknown;
        metadata?: Record<string, unknown>;
      }) => Record<string, JsonValue> | undefined
    >;
    refreshFileTree?:
      | boolean
      | Bivariant<Exclude<RefreshFileTreeOption, boolean>>;
    notifyFileChanges?:
      | boolean
      | Bivariant<Exclude<RefreshFileTreeOption, boolean>>;
    sandbox?: SandboxUse;
    sidecarContext?: Bivariant<SidecarContext>;
    sidecarTurn?:
      | SidecarTurnSettings
      | Bivariant<Exclude<SidecarTurnOption, SidecarTurnSettings>>;
  }
>;

/**
 * Extract the tool names from a tool map (uses the tool's name property, not the key).
 */
export type ToolNames<T extends ToolMap> = T[keyof T]['name'];

/**
 * A raw tool call as received from the LLM before parsing.
 */
export interface RawToolCall {
  id?: string;
  name: string;
  args: unknown;
  /**
   * The response hit its output limit mid-call, so `args` is partial yet may
   * still parse. The session answers it with an error instead of running it.
   */
  incomplete?: boolean;
}

/**
 * A parsed tool call with validated arguments for a specific tool.
 */
export interface ParsedToolCall<
  TName extends string = string,
  TArgs = unknown,
> {
  id: string;
  name: TName;
  args: TArgs;
}

/**
 * Union type of all possible parsed tool calls from a tool map.
 */
export type ParsedToolCallUnion<T extends ToolMap> = {
  [K in keyof T]: ParsedToolCall<T[K]['name'], z.infer<T[K]['schema']>>;
}[keyof T];

/**
 * Function signature for appending tool results to a thread.
 */
export type AppendToolResultFn = ActivityFunctionWithOptions<
  (id: string, config: ToolResultConfig) => Promise<void>
>;

/**
 * The response from a tool handler.
 * Contains the content for the tool message and the result to return from processToolCalls.
 *
 * Tools that don't return additional data should use `data: null` (TResult defaults to null).
 * Tools that may fail to produce data should type TResult as `SomeType | null`.
 */
export interface ToolHandlerResponse<
  TResult = null,
  TToolResponse = JsonValue,
> {
  /** Content sent back to the LLM as the tool call response */
  toolResponse: TToolResponse;
  /** Data returned to the workflow and hooks for further processing */
  data: TResult;
  /**
   * When true, the tool result has already been appended to the thread
   * by the handler itself (e.g. via `withAutoAppend`), so the router
   * will skip the `appendToolResult` call. This avoids sending large
   * payloads through Temporal's activity payload limit.
   */
  resultAppended?: boolean;
  /** ID of the saved result; required when a hook replaces its content. */
  resultMessageId?: string;
  /**
   * When true, the session will rewind: any in-flight parallel tool
   * calls are cancelled and the LLM call is retried. The session reuses
   * the same `assistantMessageId` for the retry; the next `runAgent`
   * activity truncates the thread from that id on entry, wiping the
   * triggering assistant message and any tool results already appended
   * before re-invoking the LLM.
   *
   * The `toolResponse` for a rewinding tool call is ignored (never
   * appended) since the thread is rewound back to the pre-assistant
   * state on the next invocation.
   */
  rewind?: boolean;
  /** Token usage from the tool execution (e.g. child agent invocations) */
  usage?: TokenUsage;
  /** Thread ID used by the handler (surfaced to the LLM for subagent thread continuation) */
  threadId?: string;
  /** Sandbox ID created or used by the handler (e.g. child agent sandbox) */
  sandboxId?: string;
  /** Browser session ID created or used by the handler (e.g. child agent browser session) */
  browserSessionId?: string;
  /** Snapshot captured on exit when `sandboxShutdown === "snapshot"`. */
  snapshot?: SandboxSnapshot;
  /** Snapshot captured immediately after sandbox seeding (before the agent loop starts) when `sandbox.mode === "new"` and `sandboxShutdown === "snapshot"`. Intended as a reusable "base" for new threads that want to skip re-seeding. */
  baseSnapshot?: SandboxSnapshot;
  /** Unvalidated metadata passthrough from handler to hooks (e.g. infrastructure state) */
  metadata?: Record<string, unknown>;
  /**
   * JSON-serializable values shallow-merged into the current custom agent state
   * after this handler returns and before success hooks run.
   */
  stateUpdate?: Record<string, JsonValue>;
  /**
   * The virtual-fs files this call wrote for the model. The session
   * re-resolves its tree once the batch settles and counts them as the
   * model's own, so no file notice tells it of them. A handler wrapped with
   * `bindVirtualFs(...).wrap` gets this set from what it wrote.
   */
  fileWrites?: FileWrites;
  /**
   * Set by a handler that did not run the call, for a reason that came up
   * after the `PreToolUse` hooks had let it through, such as while it waited
   * its turn. The call is recorded as a hook's skip is, with this reason, and
   * no post hook runs; the rest of the response is ignored.
   */
  skipped?: { reason: string };
}

/**
 * Base context the router always injects into every handler invocation.
 * Handlers can rely on these fields being present without casting.
 */
export interface RouterContext {
  threadId: string;
  /** Redis key suffix for thread storage. Defaults to 'messages'. */
  threadKey?: string;
  /**
   * Id of the adapter whose shape the thread stores, for a tool activity
   * that saves its own result and is shared by sessions on different
   * providers. Absent when the router is driven without a session.
   */
  threadAdapter?: string;
  toolCallId: string;
  toolName: string;
  /** Let the workflow append after it has attached a file-change notice. */
  deferToolResultAppend?: boolean;
  /**
   * Turn this call was issued in. Absent when the router is driven manually
   * (tests, custom orchestrators) rather than from a session.
   *
   * Read by handlers that outlive their own call: a background subagent
   * fires its completion hooks long after `processToolCalls` returned, and
   * those hooks take the launching turn.
   */
  turn?: number;
  sandboxId?: string;
  /**
   * A lazy sandbox start under way as the call began, for a call that needs
   * no sandbox itself: resolves to its id, or undefined when it failed.
   */
  sandboxStarting?: Promise<string | undefined>;
  /** Browser session ID (when a browser session is configured for this session) */
  browserSessionId?: string;
  /**
   * Id of the assistant message that issued this tool call (the message
   * the session passed as `assistantMessageId` into `runAgent`). Present
   * for any tool call processed through `processToolCalls` from a
   * session; may be absent when the router is driven manually (e.g.
   * tests, custom orchestrators).
   *
   * Subagent handlers that fork the parent's thread mid-call use this
   * to truncate the orphan trailing assistant message from the forked
   * thread so the child's first model call sees a well-formed history.
   */
  assistantMessageId?: string;
  /**
   * Persist the parent session's current `PersistedThreadState` slice
   * (tasks + custom state) to the durable thread store. Wired up by
   * the session — absent for manually-driven routers (tests, custom
   * orchestrators).
   *
   * Subagent handlers invoke this before spawning a child that will
   * read the parent's thread (`newThreadSource: "from-parent"` or an
   * explicit parent threadId): the parent's slice otherwise only
   * lands in storage at session-exit time, so the child would load a
   * stale (or empty) snapshot. Best-effort — failures are logged by
   * the session but never thrown.
   */
  persistThreadState?: () => Promise<void>;
  /**
   * How many self-forks deep this session itself is, per agent name
   * (absent/empty for a top-level session), forwarded from
   * `ToolRouterOptions.forkDepths`. A named-subagent handler reads
   * this to compute the depth map it passes to a spawned child
   * (incrementing only the entry for the *target* subagent's own
   * `agentName`), which is how `buildSubagentRegistration` eventually cuts
   * off a self-referential subagent past its configured `maxDepth` without
   * affecting unrelated subagents.
   */
  forkDepths?: Record<string, number>;
  /** Absent when the router is driven without a session. */
  runInBackground?: RunInBackground;
}

/**
 * A handler function for a specific tool.
 * Receives the parsed args and a context that always includes {@link RouterContext}
 * fields, plus any additional properties when TContext extends RouterContext.
 */
export type ToolHandler<
  TArgs,
  TResult,
  TContext extends RouterContext = RouterContext,
  TToolResponse = JsonValue,
> = (
  args: TArgs,
  context: TContext,
) =>
  | ToolHandlerResponse<TResult, TToolResponse>
  | Promise<ToolHandlerResponse<TResult, TToolResponse>>;

/**
 * Activity-compatible tool handler that always returns a Promise.
 * Use this for tool handlers registered as Temporal activities.
 *
 * @example
 * ```typescript
 * const readHandler: ActivityToolHandler<
 *   FileReadArgs,
 *   ReadResult,
 *   RouterContext & { scopedNodes: FileNode[]; provider: FileSystemProvider }
 * > = async (args, context) => {
 *   // context.threadId, context.sandboxId etc. are always available
 *   return readHandler(args, context.scopedNodes, context.provider);
 * };
 * ```
 */
export type ActivityToolHandler<
  TArgs,
  TResult,
  TContext extends RouterContext = RouterContext,
  TToolResponse = JsonValue,
> = (
  args: TArgs,
  context: TContext,
) => Promise<ToolHandlerResponse<TResult, TToolResponse>>;

/**
 * Extract the args type for a specific tool name from a tool map.
 */
export type ToolArgs<T extends ToolMap, TName extends ToolNames<T>> = z.infer<
  Extract<T[keyof T], { name: TName }>['schema']
>;

/**
 * Extract the result type for a specific tool name from a tool map.
 */
export type ToolResult<T extends ToolMap, TName extends ToolNames<T>> =
  Extract<T[keyof T], { name: TName }>['handler'] extends ToolHandler<
    unknown,
    infer R,
    RouterContext,
    unknown
  >
    ? Awaited<R>
    : never;

// ============================================================================
// Tool Call Result Types
// ============================================================================

/**
 * The result of processing a tool call.
 */
export interface ToolCallResult<
  TName extends string = string,
  TResult = unknown,
> {
  toolCallId: string;
  name: TName;
  data: TResult;
  usage?: TokenUsage;
  /** Unvalidated metadata passthrough from handler to hooks (e.g. infrastructure state) */
  metadata?: Record<string, unknown>;
  /** State update returned by the handler, after it has been applied. */
  stateUpdate?: Record<string, JsonValue>;
  /** What the tool's `sidecarContext` asked the sidecar to check. */
  sidecarContext?: string;
  /** What the tool's `sidecarTurn` asked of the note on this turn. */
  sidecarTurn?: SidecarTurnSettings;
}

/**
 * Infer result types from a tool map based on handler return types.
 */
export type InferToolResults<T extends ToolMap> = {
  [K in keyof T as T[K]['name']]: T[K]['handler'] extends ToolHandler<
    never,
    infer R,
    never,
    unknown
  >
    ? Awaited<R>
    : never;
};

/**
 * Union of all possible tool call results based on handler return types.
 */
export type ToolCallResultUnion<TResults extends Record<string, unknown>> = {
  [TName in keyof TResults & string]: ToolCallResult<TName, TResults[TName]>;
}[keyof TResults & string];

/**
 * Context passed to processToolCalls for hook execution and handler invocation
 */
export interface ProcessToolCallsContext {
  /** Current turn number (for hooks) */
  turn?: number;
  /** Active sandbox ID (when a sandbox is configured for this session) */
  sandboxId?: string;
  /** Runs each call as its `sandbox` use says. */
  sandboxCalls?: SandboxCalls;
  /** Active browser session ID (when a browser session is configured for this session) */
  browserSessionId?: string;
  /**
   * Id of the assistant message that produced these tool calls. The
   * router forwards it into every handler's {@link RouterContext} so
   * handlers can reference the message they were issued from (e.g.
   * subagent forks that need to truncate the orphan assistant message
   * out of a parent-forked thread).
   */
  assistantMessageId?: string;
  /**
   * Optional callback that flushes the session's in-memory
   * `PersistedThreadState` slice to the durable thread store. The
   * router forwards it into every handler's {@link RouterContext}
   * verbatim. The session uses this to let mid-loop tool handlers
   * (notably subagents that fork or continue the parent's thread)
   * persist the parent's slice before the child reads it.
   */
  persistThreadState?: () => Promise<void>;
}

/**
 * Signal that a tool handler requested a rewind. Attached to the
 * {@link ProcessToolCallsResult} so the session can reuse the same
 * `assistantMessageId` for the retry; the next `runAgent` activity
 * then truncates the thread from that id on entry.
 */
export interface RewindSignal {
  toolCallId: string;
  toolName: string;
}

/**
 * Result returned by {@link ToolRouter.processToolCalls}.
 *
 * The object is a standard array of tool call results for successful
 * tool calls (cancelled or rewinding siblings are omitted), extended
 * with a `rewind` property when any tool in the batch requested a
 * rewind. Using an array-with-property lets existing code that treats
 * the return value as `ToolCallResultUnion[]` continue to work.
 */
export type ProcessToolCallsResult<TResults extends Record<string, unknown>> =
  ToolCallResultUnion<TResults>[] & { rewind?: RewindSignal };

/**
 * Result from PreToolUse hook - can block or modify execution
 */
export interface PreToolUseHookResult {
  /** Skip this tool call entirely */
  skip?: boolean;
  /**
   * Content to use as the tool response when `skip` is true, surfaced to
   * the LLM instead of the generic "Skipped by PreToolUse hook" default —
   * e.g. explaining that a target system is currently busy.
   */
  reason?: JsonValue;
  /** Modified args to use instead (must match schema) */
  modifiedArgs?: unknown;
  /**
   * Partial overrides merged into the {@link RouterContext} passed to the
   * handler (e.g. injecting hook-computed metadata). Merged shallowly,
   * global hook first, then per-tool hook.
   */
  modifiedContext?: Partial<RouterContext>;
}

/**
 * A success hook can replace the content sent to the model.
 */
export interface PostToolUseSuccessHookResult {
  /** Replace the content sent to the model; overwrites an auto-appended result. */
  modifiedContent?: JsonValue;
}

/** A failure hook can supply recovery content for the model. */
export interface PostToolUseFailureHookResult {
  /** Provide a fallback result instead of throwing */
  fallbackContent?: JsonValue;
  /** Whether to suppress the error (still logs, but continues) */
  suppress?: boolean;
}

/**
 * Per-tool lifecycle hooks - defined directly on a tool definition.
 * Runs in addition to global hooks (global pre → tool pre → execute → tool post → global post).
 */
export interface ToolHooks<TArgs = unknown, TResult = unknown> {
  /** Called before this tool executes - can skip or modify args */
  onPreToolUse?: (ctx: {
    args: TArgs;
    threadId: string;
    turn: number;
  }) => PreToolUseHookResult | Promise<PreToolUseHookResult>;
  /**
   * Called once after this tool settles, whichever way it went. Carries no
   * result — on a failed call there is none — so this is the lane for work
   * that has to happen either way, such as re-reading state a half-finished
   * handler may already have changed. Want the result? Use
   * `onPostToolUseSuccess`.
   */
  onPostToolUse?: (ctx: {
    args: TArgs;
    outcome: ToolCallOutcome;
    /** Present when `outcome` is `threw`, after failure hooks ran */
    error?: Error;
    threadId: string;
    turn: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }) => void | Promise<void>;
  /**
   * Called only when this tool's handler returned, so `result` is always real
   * and never the router's synthesised error payload.
   */
  onPostToolUseSuccess?: (ctx: {
    args: TArgs;
    result: TResult;
    threadId: string;
    turn: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }) =>
    | void
    | PostToolUseSuccessHookResult
    | Promise<void>
    | Promise<PostToolUseSuccessHookResult | undefined>;
  /** Called when this tool execution fails */
  onPostToolUseFailure?: (ctx: {
    args: TArgs;
    error: Error;
    threadId: string;
    turn: number;
  }) => PostToolUseFailureHookResult | Promise<PostToolUseFailureHookResult>;
}

/**
 * Context for PreToolUse hook - called before tool execution
 */
export interface PreToolUseHookContext<T extends ToolMap> {
  /** The tool call about to be executed */
  toolCall: ParsedToolCallUnion<T>;
  /** Thread identifier */
  threadId: string;
  /** Current turn number */
  turn: number;
}

/**
 * PreToolUse hook - called before tool execution, can block or modify
 */
export type PreToolUseHook<T extends ToolMap> = (
  ctx: PreToolUseHookContext<T>,
) => PreToolUseHookResult | Promise<PreToolUseHookResult>;

/**
 * How a tool call settled.
 *
 * Only `returned` means the handler produced a result. On the other two the
 * router synthesises an error payload in its place, so there is no result to
 * hand a hook.
 */
export type ToolCallOutcome = 'returned' | 'threw' | 'unknown-tool';

/** Fields every post-call hook receives. */
interface ToolCallHookContextBase<T extends ToolMap> {
  /**
   * The tool call that was executed. Widened past `T` because tools registered
   * through `plugins` — named subagent tools, skill tools — reach these hooks
   * too, and they are not in the caller's tool map.
   */
  toolCall: ParsedToolCallUnion<T> | ParsedToolCall;
  /** Thread identifier */
  threadId: string;
  /** Current turn number */
  turn: number;
  /** Execution duration in milliseconds */
  durationMs: number;
}

/**
 * Context for the PostToolUse hook. Carries no result: on a failed call there
 * is none, and a hook that wants one should be an `onPostToolUseSuccess`.
 */
export interface PostToolUseHookContext<T extends ToolMap>
  extends ToolCallHookContextBase<T> {
  /** How the call settled */
  outcome: ToolCallOutcome;
  /** Present when `outcome` is `threw`, after failure hooks ran */
  error?: Error;
}

/**
 * PostToolUse hook — called once per call that produced either a result or a
 * synthesised error. This is the lane for work that must happen either way,
 * such as re-reading state a half-finished handler may already have changed.
 *
 * A call a pre-hook skipped, one that requested a rewind, and one that was
 * cancelled never settle, so they never reach this hook.
 */
export type PostToolUseHook<T extends ToolMap> = (
  ctx: PostToolUseHookContext<T>,
) => void | Promise<void>;

/**
 * Context for PostToolUseSuccess hook - called after the handler returns
 */
export interface PostToolUseSuccessHookContext<
  T extends ToolMap,
  TResult = unknown,
> extends ToolCallHookContextBase<T> {
  /** The result from the tool handler */
  result: TResult;
}

/**
 * PostToolUseSuccess hook — called only when the handler returned, so `result`
 * is always real. Failures go to `onPostToolUseFailure`; work that has to
 * happen either way goes in `onPostToolUse`.
 */
export type PostToolUseSuccessHook<T extends ToolMap, TResult = unknown> = (
  ctx: PostToolUseSuccessHookContext<T, TResult>,
) =>
  | void
  | PostToolUseSuccessHookResult
  | Promise<void>
  | Promise<PostToolUseSuccessHookResult | undefined>;

/**
 * Context for PostToolUseFailure hook - called when tool execution fails
 */
export interface PostToolUseFailureHookContext<T extends ToolMap> {
  /** The tool call that failed */
  toolCall: ParsedToolCallUnion<T>;
  /** The error that occurred */
  error: Error;
  /** Thread identifier */
  threadId: string;
  /** Current turn number */
  turn: number;
}

/**
 * PostToolUseFailure hook - called when tool execution fails
 */
export type PostToolUseFailureHook<T extends ToolMap> = (
  ctx: PostToolUseFailureHookContext<T>,
) => PostToolUseFailureHookResult | Promise<PostToolUseFailureHookResult>;

/** Tool execution hooks — the subset of hooks consumed by the tool router. */
export interface ToolRouterHooks<T extends ToolMap, TResult = unknown> {
  /** Called before each tool execution - can block or modify */
  onPreToolUse?: PreToolUseHook<T>;
  /** Called once per settled tool call, whichever way it went */
  onPostToolUse?: PostToolUseHook<T>;
  /** Called after a handler returns — never after one throws */
  onPostToolUseSuccess?: PostToolUseSuccessHook<T, TResult>;
  /** Called when tool execution fails */
  onPostToolUseFailure?: PostToolUseFailureHook<T>;
}

/**
 * Options for creating a tool router.
 */
export interface ToolRouterOptions<T extends ToolMap> {
  /** Map of tools with their handlers */
  tools: T;
  /** Thread ID for appending tool results */
  threadId: string;
  /** Redis key suffix for thread storage. Defaults to 'messages'. */
  threadKey?: string;
  /** Function to append tool results to the thread (called automatically after each handler).
   *  Accepts a Temporal activity proxy with {@link ActivityFunctionWithOptions}. */
  appendToolResult: AppendToolResultFn;
  /**
   * Called for a result its handler saved itself (`resultAppended`), which
   * never passes through `appendToolResult`. The workflow may hold only a
   * placeholder for it, so this says where it was saved, not what it says. A
   * handler that names no `resultMessageId` is not reported.
   */
  onResultSaved?: (saved: {
    threadId: string;
    messageId: string;
    toolCallId: string;
    toolName: string;
  }) => void;
  /** Whether to process tools in parallel (default: true) */
  parallel?: boolean;
  /**
   * Whether the session was stopped: a call that has not started is then
   * skipped before its pre-hooks run.
   */
  isStopped?: () => boolean;
  /** Applies a returned tool state update to the current custom agent state. */
  applyStateUpdate?: (update: Record<string, JsonValue>) => void;
  /**
   * Re-resolves the session's `fileTree`; run once per batch in which a tool
   * asked through `refreshFileTree` or returned `fileWrites`.
   */
  refreshFileTree?: () => Promise<void>;
  /**
   * Counts a batch's `fileWrites` as known to the model, after the batch's
   * refresh; `messageId` is the turn whose calls wrote them.
   */
  learnFileWrites?: (writes: FileWrites, messageId: string | undefined) => void;
  /**
   * The file-change notice due on the result being appended, if any. Set by
   * `createSession` for `virtualFs.fileChanges`; it also makes a parallel
   * batch refresh before appending its results.
   */
  takeFileChangeNotice?: (messageId: string) => string | undefined;
  /** Manual-mode trigger, called once per batch in which a tool asked through `notifyFileChanges`. */
  notifyFileChanges?: () => void;
  /** Tool execution lifecycle hooks (pre/post tool use) */
  hooks?: ToolRouterHooks<T, ToolCallResultUnion<InferToolResults<T>>>;
  /** Additional tools to auto-register (e.g. subagent, skill tools built by register helpers) */
  plugins?: ToolMap[string][];
  /**
   * How many self-forks deep the current session is, per agent name
   * (absent/empty for a top-level session). Forwarded into every
   * handler's {@link RouterContext} so a subagent's named-tool handler can
   * compute the depth map to pass to a spawned child. Set by
   * `createSession` from `SessionConfig.forkDepths`.
   */
  forkDepths?: Record<string, number>;
  /** The thread's adapter id once the session has loaded the thread. */
  threadAdapter?: () => string | undefined;
  /**
   * Where a handler's {@link RouterContext.runInBackground} sends its work.
   * Set by `createSession`.
   */
  launchBackground?: (
    call: { toolName: string; toolCallId: string },
    launch: BackgroundToolLaunch,
  ) => string;
  /**
   * Action-log recording for tool calls, set by `createSession` when the
   * session opted in. `tool.start` is recorded before the pre-hooks and
   * `tool.end` on every exit path; `processToolCallsByName` records nothing.
   */
  actionLog?: {
    emit: ActionLogEmit;
    /**
     * Tools whose lifecycle another emitter records — the named subagent
     * tools, which the subagent handler records as `subagent.*` instead.
     */
    skipTools?: ReadonlySet<string>;
  };
}

/**
 * The tool router interface with full type inference for both args and results.
 */
export interface ToolRouter<T extends ToolMap> {
  /** Check if the router has any tools */
  hasTools(): boolean;

  /**
   * Parse and validate a raw tool call against the router's tools.
   * Returns a typed tool call with validated arguments.
   */
  parseToolCall(toolCall: RawToolCall): ParsedToolCallUnion<T>;

  /**
   * Check if a tool with the given name exists in the router.
   */
  hasTool(name: string): boolean;

  /**
   * Get all tool names in the router.
   */
  getToolNames(): ToolNames<T>[];

  /**
   * Get all tool definitions (without handlers) for passing to LLM.
   */
  getToolDefinitions(): ToolDefinition[];

  /**
   * Process all tool calls using the registered handlers.
   * Returns typed results based on handler return types.
   * @param toolCalls - Array of parsed tool calls to process
   * @param context - Optional context including turn number for hooks
   */
  processToolCalls(
    toolCalls: ParsedToolCallUnion<T>[],
    context?: ProcessToolCallsContext,
  ): Promise<ProcessToolCallsResult<InferToolResults<T>>>;

  /**
   * Process tool calls matching a specific name with a custom handler.
   * Useful for overriding the default handler for specific cases.
   */
  processToolCallsByName<TName extends ToolNames<T>, TResult>(
    toolCalls: ParsedToolCallUnion<T>[],
    toolName: TName,
    handler: ToolHandler<ToolArgs<T, TName>, TResult>,
    context?: ProcessToolCallsContext,
  ): Promise<ToolCallResult<TName, TResult>[]>;

  /**
   * Filter tool calls by name.
   */
  filterByName<TName extends ToolNames<T>>(
    toolCalls: ParsedToolCallUnion<T>[],
    name: TName,
  ): ParsedToolCall<TName, ToolArgs<T, TName>>[];

  /**
   * Check if any tool call matches the given name.
   */
  hasToolCall(toolCalls: ParsedToolCallUnion<T>[], name: ToolNames<T>): boolean;

  /**
   * Filter results by tool name.
   */
  getResultsByName<TName extends ToolNames<T>>(
    results: ToolCallResultUnion<InferToolResults<T>>[],
    name: TName,
  ): ToolCallResult<TName, ToolResult<T, TName>>[];
}
