import type { ActionLogConfig, ActionLogRelay } from '../action-log/types.ts';
import type { SessionExit } from '../agent-run.ts';
import type {
  BrowserCreateOptions,
  BrowserSessionOps,
} from '../browser/types.ts';
import type { HookErrorPolicy } from '../hooks/error-policy.ts';
import type { Hooks } from '../hooks/types.ts';
import type {
  BrowserInit,
  LineageInit,
  SandboxInit,
  SubagentBrowserShutdown,
  SubagentSandboxShutdown,
  ThreadInit,
  ThreadMode,
  ThreadRegistry,
} from '../lifecycle.ts';
import type { MemoryConfig } from '../memory/types.ts';
import type { ModelSettingsType } from '../model/settings.ts';
import type { SidecarActivity } from '../model/sidecar.ts';
import type { RunAgentActivity } from '../model/types.ts';
import type { ModelPriceTable } from '../pricing.ts';
import type { PromptBlock } from '../prompt/types.ts';
import type { SandboxSyncResult } from '../sandbox/sync-types.ts';
import type {
  SandboxCapability,
  SandboxCreateOptions,
  SandboxOps,
  SandboxSnapshot,
} from '../sandbox/types.ts';
import type {
  SidecarGuidance,
  SidecarTurnSettings,
} from '../sidecar/guidance.ts';
import type { SidecarTurnRange } from '../sidecar/prompt.ts';
import type { RunAnalysis, SidecarEntry } from '../sidecar/types.ts';
import type { Skill } from '../skills/types.ts';
import type {
  AgentStateManager,
  JsonSerializable,
  LoadedThreadState,
  LoadThreadStateOptions,
  PersistedThreadState,
  PersistedThreadStateChanges,
  SaveThreadStateResult,
} from '../state/types.ts';
import type { SettledBackgroundSubagent } from '../subagent/background.ts';
import type { SubagentConfig } from '../subagent/types.ts';
import type { ModelOnly } from '../thread/model-only.ts';
import type {
  InferToolResults,
  ToolCallResultUnion,
  ToolMap,
} from '../tool-router/types.ts';
import type {
  AgentStatus,
  SessionExitReason,
  ToolResultConfig,
} from '../types.ts';
import type { FileEntryMetadata, VirtualFsOps } from '../virtual-fs/types.ts';
import type { SessionBudget } from './budget.ts';
import type { FileChangesConfig } from './file-changes.ts';

import type { ActivityInterfaceFor } from '@temporalio/workflow';
import type { z } from 'zod';

/** Options shared by thread message append activities. */
export interface AppendMessageOptions {
  /** ISO-8601 UTC timestamp to store on the message envelope. */
  createdAt?: string;
}

/** Options for {@link ThreadOps.appendHumanMessage}. */
export interface AppendHumanMessageOptions extends AppendMessageOptions {
  /** Text the model reads before the message content; no reader is shown it. */
  prefix?: string;
  /** Set when the session or the run wrote the whole message, so no reader is shown it. */
  modelOnly?: ModelOnly;
}

/** Result of {@link ThreadOps.forkThread} when fork hooks rewrote the thread. */
export interface ForkedThread {
  /** Ids of the new thread's messages, in order. */
  messageIds: string[];
}

/**
 * Thread operations required by a session.
 * Consumers provide these — typically by wrapping Temporal activities.
 *
 * `TContent` is the SDK-native content type for human messages.
 * Each adapter supplies its own type (e.g. Anthropic ContentBlockParam[],
 * Google GenAI Part[]). Defaults to `string`.
 */
export interface ThreadOps<TContent = string> {
  /** Initialize an empty thread */
  initializeThread(threadId: string, threadKey?: string): Promise<void>;
  /**
   * Append a human message to the thread. `options.prefix` is text the model
   * reads before `content` (e.g. a file-change notice).
   */
  appendHumanMessage(
    threadId: string,
    id: string,
    content: TContent,
    threadKey?: string,
    options?: AppendHumanMessageOptions,
  ): Promise<void>;
  /** Append a tool result to the thread */
  appendToolResult(id: string, config: ToolResultConfig): Promise<void>;
  /** Append the model's response to the thread */
  appendAgentMessage(
    threadId: string,
    id: string,
    message: unknown,
    threadKey?: string,
    options?: AppendMessageOptions,
  ): Promise<void>;
  /** Append a system message to the thread */
  appendSystemMessage(
    threadId: string,
    id: string,
    content: unknown,
    threadKey?: string,
    options?: AppendMessageOptions,
  ): Promise<void>;
  /**
   * Copy all messages AND the persisted state slice (tasks + custom
   * state) from `sourceThreadId` into a new thread at `targetThreadId`.
   * Adapters that have `onForkPrepareThread` and/or `onForkTransform`
   * hooks configured apply them once to the new thread's messages
   * before returning.
   *
   * Resolves to the ids of the new thread's messages when an
   * `onForkPrepareThread` hook rewrote it, so the session can tell which
   * of the source's messages survived; nothing for a plain copy.
   */
  forkThread(
    sourceThreadId: string,
    targetThreadId: string,
    threadKey?: string,
  ): Promise<ForkedThread | undefined>;
  /**
   * Truncate the thread starting at `messageId`: that message and every
   * message after it are removed. If `messageId` is not present the call
   * is a no-op.
   *
   * The `runAgent` activity invokes this on entry with the pre-generated
   * `assistantMessageId`. On the happy path the id is not yet in the
   * thread and the call is a no-op. On a rewind retry (same assistant
   * id reused) or a Temporal workflow reset-to-this-activity the id is
   * present, so the bad assistant + any tool results it produced are
   * wiped and the call is then replayable.
   */
  truncateThread(
    threadId: string,
    messageId: string,
    threadKey?: string,
  ): Promise<void>;
  /**
   * {@link truncateThread}, and refuse `messageId` from then on: the session
   * calls it with the assistant id of a model call it interrupted, whose
   * activity can still finish and try to write its response.
   */
  discardMessage(
    threadId: string,
    messageId: string,
    threadKey?: string,
  ): Promise<void>;
  /**
   * Load the persisted state slice (tasks + custom state) associated with
   * the thread, alongside the adapter's id. Called on session start: for
   * `continue`/`fork` threads to rehydrate {@link AgentStateManager}, and for
   * `new` threads solely to learn the adapter id (`state` is `null`).
   *
   * Returns a {@link LoadedThreadState} whose `state` is `null` when no slice
   * has been saved yet; `adapter` is always the adapter's `ADAPTER_ID`.
   */
  loadThreadState(
    threadId: string,
    threadKey?: string,
    options?: LoadThreadStateOptions,
  ): Promise<LoadedThreadState>;
  /**
   * Write the persisted state slice for the thread: a whole slice
   * overwrites it, {@link PersistedThreadStateChanges} are applied to it.
   * Called from the session's `finally` block on every exit path so that
   * "finish, store, continue later" works regardless of exit reason.
   * Resolves to `undefined` when replaying a save made by code that
   * returned nothing.
   */
  saveThreadState(
    threadId: string,
    state: PersistedThreadState | PersistedThreadStateChanges,
    threadKey?: string,
  ): Promise<SaveThreadStateResult | undefined>;
  /**
   * Restore the thread's contents from the durable cold tier (if any)
   * into Redis. Called once on session entry for `mode: "continue"`
   * and `mode: "fork"` so the rest of the loop reads the freshest data.
   *
   * Adapters configured without a cold-store implementation treat this
   * as a no-op. Implementations must be **idempotent** — Temporal
   * retries the activity on transient failures, and a thread that is
   * already hot must not be wiped.
   */
  hydrateThread(threadId: string, threadKey?: string): Promise<void>;
  /**
   * Archive the thread's contents to the durable cold tier and
   * (optionally) drop the hot-tier Redis keys. Called once in the
   * session's `finally` block on every exit path, after
   * `saveThreadState`.
   *
   * Adapters configured without a cold-store implementation treat this
   * as a no-op. Implementations must be **idempotent** — the cold
   * tier is last-writer-wins and a retried flush must converge.
   */
  flushThread(threadId: string, threadKey?: string): Promise<void>;
}

/**
 * Composes an adapter prefix + workflow scope for activity naming.
 *
 * The adapter prefix stays first (camelCase); the workflow scope is
 * capitalised and appended. When `TScope` is empty the adapter prefix
 * is used as-is.
 *
 * @example
 * ```typescript
 * ScopedPrefix<"codingAgent", "googleGenAI"> // "googleGenAICodingAgent"
 * ScopedPrefix<"", "googleGenAI">            // "googleGenAI"
 * ```
 */
export type ScopedPrefix<
  TScope extends string,
  TAdapter extends string,
> = TScope extends '' ? TAdapter : `${TAdapter}${Capitalize<TScope>}`;

/**
 * Maps generic {@link ThreadOps} method names to adapter-prefixed names.
 *
 * @example
 * ```typescript
 * type GoogleOps = PrefixedThreadOps<"googleGenAI">;
 * // → { googleGenAIInitializeThread, googleGenAIAppendHumanMessage, … }
 * ```
 */
export type PrefixedThreadOps<TPrefix extends string, TContent = string> = {
  [K in keyof ThreadOps<TContent> as `${TPrefix}${Capitalize<K & string>}`]: ThreadOps<TContent>[K];
};

// Session sandbox-lifecycle decision table (SSOT)
//
// `createSession` dispatches gated sandbox methods based on
// `(sandbox.mode, sandboxShutdown)`. When a
// caller omits either field, the session uses the documented defaults
// (`sandbox: { mode: "new" }` and `sandboxShutdown: "destroy"`),
// which trigger only base ops (`createSandbox` / `destroySandbox`).
//
// Two surfaces have to agree on what gated methods may fire for a
// given config:
//
//   1. The runtime — what the session dispatches per `(mode,
//      shutdown)` pair.
//   2. The type level — what caps `sandboxOps` has to advertise.
//
// `SessionRequiredCaps<TInit, TShutdown>` is the SSOT for the type
// level; `resolveSessionLifecycle(init, shutdown)` is the runtime mirror. A new
// branch in `createSession` requires extending **both**.

/**
 * Caps the session's sandbox-init dispatch may invoke for a given
 * `(mode, shutdown)`. Mirror of the `resolveSessionLifecycle`-driven
 * dispatch in `createSession`.
 *
 * The conditional branches are written non-distributively (each cap
 * checked against the input `M` / `S` rather than over a union) so
 * that the *omitted* case (defaults: M = "new", S = "destroy") flows
 * through to `never`, not to "I don't know, assume everything."
 */
type _SessionInitCaps<M, S> =
  | (M extends 'fork' ? 'fork' : never)
  | (M extends 'from-snapshot' ? 'restore' : never)
  | (M extends 'continue'
      ? S extends 'pause-until-parent-close'
        ? 'resume'
        : never
      : never);

/**
 * Caps the session's exit dispatch may invoke. `"inherit"` mode keeps
 * `sandboxOwned = false` so exit-shutdown caps NEVER fire — mirror of
 * the `resolvedShutdown` switch on sandbox exit in `createSession`.
 */
type _SessionExitCaps<M, S> = M extends 'inherit'
  ? never
  :
      | (S extends 'snapshot' ? 'snapshot' : never)
      | (S extends 'pause' | 'pause-until-parent-close' ? 'pause' : never);

/**
 * Cap captured on entry for `mode: "new"` + `shutdown: "snapshot"` (the
 * seeding-base-snapshot path). Mirror of the base-snapshot capture in
 * `createSession`.
 */
type _SessionSeedCaps<M, S> = M extends 'new'
  ? S extends 'snapshot'
    ? 'snapshot'
    : never
  : never;

/**
 * Resolves an omitted `sandbox` field to the runtime default
 * `{ mode: "new" }`, and an omitted `sandboxShutdown` field to the
 * runtime default `"destroy"`. The two `_Resolve…` helpers are the
 * sole bridge between "user didn't set the field" and the SSOT below
 * — keeping the defaults out of the conditional table itself.
 */
type _ResolveInit<TInit> = [TInit] extends [undefined]
  ? { mode: 'new' }
  : Exclude<TInit, undefined> extends infer Defined
    ? // If the user passed `SandboxInit | undefined` (the wide default),
      // collapse `undefined` to the runtime default.
      undefined extends TInit
      ? Defined | { mode: 'new' }
      : Defined
    : never;

type _ResolveShutdown<TShutdown> = [TShutdown] extends [undefined]
  ? 'destroy'
  : Exclude<TShutdown, undefined> extends infer Defined
    ? undefined extends TShutdown
      ? Defined | 'destroy'
      : Defined
    : never;

/**
 * Sandbox capabilities a session actually invokes on its
 * `sandboxOps`, derived from the literal types of the surrounding
 * `sandbox` and `sandboxShutdown` fields.
 *
 * `TInit` / `TShutdown` default to `undefined` so an un-parameterised
 * `SessionRequiredCaps` resolves to the caps the runtime *defaults*
 * (`{ mode: "new" }` + `"destroy"`) actually require — i.e.
 * `never`. This lets a narrow adapter (e.g. `proxyDaytonaSandboxOps`)
 * satisfy `sandboxOps?: SandboxOps<…, SessionRequiredCaps<…>>` when
 * the caller doesn't pin literals, matching what's runtime-safe.
 *
 * Pin literals via `as const` or by ascribing `SessionConfig<…, TInit,
 * TShutdown>` to tighten the requirement on a per-call basis.
 */
export type SessionRequiredCaps<
  TInit extends SandboxInit | undefined = undefined,
  TShutdown extends SubagentSandboxShutdown | undefined = undefined,
> =
  _ResolveInit<TInit> extends infer M
    ? _ResolveShutdown<TShutdown> extends infer S
      ? M extends { mode: infer Mode }
        ? S extends SubagentSandboxShutdown
          ?
              | _SessionInitCaps<Mode, S>
              | _SessionExitCaps<Mode, S>
              | _SessionSeedCaps<Mode, S>
          : never
        : never
      : never
    : never;

/**
 * Runtime mirror of `SessionRequiredCaps`. Returns the names of the
 * gated `sandboxOps` methods the session will invoke for a given
 * `(sandboxInit, sandboxShutdown)` pair (after resolving documented
 * defaults).
 */
export function resolveSessionLifecycle(
  init: SandboxInit | undefined,
  shutdown: SubagentSandboxShutdown | undefined,
): { mode: SandboxInit['mode']; shutdown: SubagentSandboxShutdown } {
  const resolvedInit: SandboxInit = init ?? { mode: 'new' };
  const resolvedShutdown: SubagentSandboxShutdown = shutdown ?? 'destroy';
  return {
    mode: resolvedInit.mode,
    shutdown: resolvedShutdown,
  };
}

/**
 * How the session runs its sidecar. Calls go out in the background after a
 * committed turn, at most one in flight; a turn that lands while one runs is
 * covered by the next call, since the thread it sends holds it anyway. The
 * final call runs once the loop has ended, before the thread state is saved.
 */
export interface SidecarConfig {
  /** The `sidecar<Scope>` activity, from `proxySidecar`. */
  run: SidecarActivity;
  /** Sent with every sidecar call; see {@link SessionConfig.modelSettings}. */
  modelSettings?: ModelSettingsType;
  /** The per-turn instruction; defaults to `sidecarTurnInstruction`. */
  turnInstruction?: (
    range: SidecarTurnRange,
    guidance?: SidecarGuidance,
  ) => string;
  /** The final instruction; defaults to `sidecarFinalInstruction()`. `false` skips the final call. */
  finalInstruction?: string | false;
  /** Effort and output cap for turn notes; a call's `sidecarTurn` overrides them for its turn's note. */
  turnSettings?: SidecarTurnSettings;
  /** Output tokens for the final call and its retry, reasoning included; turn notes take `turnSettings`. Defaults to 12288. */
  finalMaxTokens?: number;
  /** Entries kept on the thread state; the oldest are dropped past it. Defaults to 50. */
  maxEntries?: number;
  /** Characters kept per entry. Defaults to 1500. */
  maxTextChars?: number;
  /** Called with each entry as it lands, for a host that pushes them live. */
  onEntry?: (entry: SidecarEntry) => void | Promise<void>;
  /**
   * The session ends without waiting on its sidecar: a turn note still out is
   * cancelled and the final call is left to the host, which makes it from the
   * stored thread once the run has ended (`analyseRecordedRun`). The exit
   * reports `analysisDeferred` when that call is owed.
   */
  finalAfterRun?: boolean;
}

/**
 * Configuration for a Zeitlich agent session.
 *
 * @typeParam T - Tool map
 * @typeParam M - SDK-native message type returned by the model invoker
 * @typeParam TContent - SDK-native content type for human messages (defaults to `string`)
 * @typeParam TInit - Literal type of `sandbox` (a {@link SandboxInit}
 *   variant or `undefined`). Defaults to the wide union; pin it via
 *   `as const` on the call site to narrow the cap requirement on
 *   `sandboxOps`.
 * @typeParam TShutdown - Literal type of `sandboxShutdown`. Defaults
 *   to the wide union; pin it via `as const` on the call site to
 *   narrow the cap requirement on `sandboxOps`.
 */
export interface SessionConfig<
  T extends ToolMap,
  M = unknown,
  TContent = string,
  TInit extends SandboxInit | undefined = SandboxInit | undefined,
  TShutdown extends SubagentSandboxShutdown | undefined =
    | SubagentSandboxShutdown
    | undefined,
  TCtx = unknown,
  TMeta = FileEntryMetadata,
> {
  /** The name of the agent, should be unique within the workflows */
  agentName: string;
  /** Metadata for the session */
  metadata?: Record<string, unknown>;
  /**
   * Sent with every model call, for a `runAgent` invoker that picks its model
   * by them (`createModelSettingsInvoker`). An invoker with a fixed model
   * ignores them.
   */
  modelSettings?: ModelSettingsType;
  /** Marks a session that redoes earlier output on feedback; recorded, never a metric tag. */
  revision?: true;
  agentKind?: string;
  /**
   * A Keyword search attribute, registered on the namespace, that the session
   * sets to its run group's id. Executions started by this one inherit it,
   * which is how they join the group; unset, groups end at each Temporal tree.
   * An execution a plain workflow starts joins that workflow's tree unless
   * the start passes `lineage: { group: 'new' }`.
   */
  groupSearchAttribute?: string;
  /** Run group opt-in; see {@link LineageInit}. */
  lineage?: LineageInit;
  /** Whether to append the system prompt as message to the thread */
  appendSystemPrompt?: boolean;
  /**
   * The system prompt: text, or the blocks a `cacheAfter` render returns.
   * The Anthropic invoker lifts their cache point to `cache_control`; the
   * OpenAI invoker joins them.
   */
  systemPrompt?: string | readonly PromptBlock[];
  /** How many turns to run the session for */
  maxTurns?: number;
  /**
   * Turns each message {@link ZeitlichSession.sendMessage} takes adds to
   * `maxTurns`, so a session that answers several messages gives each its own
   * budget. Defaults to 0: they share the session's.
   */
  turnsPerMessage?: number;
  /**
   * Prices for estimating what the session spent, keyed by model. With it,
   * the session's usage reports `estimatedCostUsd` and `unpricedModels`.
   */
  pricing?: ModelPriceTable;
  /**
   * The shape the final answer must take. The model is constrained to it where
   * the provider supports that, the answer is checked against it, and a valid
   * one is returned as {@link SessionResult.output}.
   */
  outputSchema?: z.ZodType;
  /**
   * How many times an answer that fails `outputSchema` is sent back for
   * another try before the session fails. Defaults to 2.
   */
  outputRetries?: number;
  /**
   * Checked before each turn: once a limit is reached, the session ends with
   * `budget_exceeded`.
   */
  budget?: SessionBudget;
  /** Workflow-specific runAgent activity (with tools pre-bound) */
  runAgent: RunAgentActivity<M>;
  /**
   * The sidecar analyser: a cheap model sent the agent's own thread after
   * each committed turn, and once more at the end. See {@link SidecarConfig}.
   */
  sidecar?: SidecarConfig;
  /**
   * What this agent adds to what its sidecar is asked: instructions,
   * finding categories and kinds of reference of its own. Kept with the thread's request prefix
   * whether or not `sidecar` is set, so an analysis made after the run asks
   * the same. The checks a single call asks for go on the tool, as
   * `sidecarContext`.
   */
  sidecarGuidance?: SidecarGuidance;
  /** Thread operations (initialize, append messages, parse tool calls) */
  threadOps: ActivityInterfaceFor<ThreadOps<TContent>>;
  /** Tool router for processing tool calls (optional if agent has no tools) */
  tools?: T;
  /** Subagent configurations */
  subagents?: SubagentConfig[];
  /**
   * Let the model launch subagents without waiting for them: adds a
   * `background` flag to each subagent's tool schema and registers the
   * companion `SubagentWait` tool.
   *
   * Defaults to false, which leaves those tools byte-identical to a build
   * without the feature so an existing prompt cache still matches.
   */
  subagentBackground?: boolean;
  /**
   * Builds the message injected when background subagents finish between
   * turns. Defaults to a plain-text `<subagent-notification>` block, which
   * every bundled thread adapter accepts as human-message content.
   */
  buildSubagentNotification?: (
    entries: SettledBackgroundSubagent[],
  ) => TContent | Promise<TContent>;
  /**
   * How many self-forks deep this session itself is, per agent name
   * (absent/empty for a top-level session). Set by a reusable session
   * body from the `forkDepths` its own `WorkflowSessionInput` carried
   * through — see `defineForkedSubagentWorkflow`. Forwarded to
   * `buildSubagentRegistration` (to cut off a self-referential subagent
   * past its own `maxDepth`, without affecting unrelated subagents) and to
   * the tool router (so a named-subagent handler can compute the depth map
   * to pass to a spawned child).
   */
  forkDepths?: Record<string, number>;
  /** Skills available to this agent (metadata + instructions, loaded before session creation) */
  skills?: Skill[];
  /** Session lifecycle hooks */
  hooks?: Hooks<T, ToolCallResultUnion<InferToolResults<T>>, TContent>;
  /**
   * Decides what happens when a hook throws. Without it, a throwing hook fails
   * the run. See {@link HookErrorDecision}.
   */
  onHookError?: HookErrorPolicy;
  /**
   * The action log's master switch. Absent: nothing is recorded, `note()`
   * is a no-op and entries relayed by children are dropped. `{}`: the store
   * is on for `note()` and relayed entries, and harness kinds are recorded
   * only where switched on — collectively through `kinds` here, or per
   * tool / subagent through their own `actionLog`. Saved with the thread
   * state and restored on `continue` / `fork`.
   */
  actionLog?: ActionLogConfig;
  /**
   * The channel to the parent's action log. Set by `defineSubagentWorkflow`
   * and forwarded by spreading `...sessionInput`; kept apart from
   * `actionLog` so a body writing `{ ...sessionInput, actionLog: {...} }`
   * cannot overwrite it. Never set by hand.
   */
  actionLogRelay?: ActionLogRelay;
  /** Whether to process tools in parallel */
  processToolsInParallel?: boolean;
  /**
   * Build context message content from agent-specific context.
   * Returns SDK-native content for the initial human message.
   * `createSession` takes exactly one of this and `contextMessage`.
   */
  buildContextMessage?: () => TContent | Promise<TContent>;
  /**
   * The initial human message as text. Called when the session starts, so it
   * can read state or call activities.
   */
  contextMessage?: string extends TContent
    ? () => string | Promise<string>
    : never;

  /**
   * Thread initialization strategy (default: `{ mode: "new" }`).
   *
   * - `{ mode: "new" }` — start a fresh thread.
   * - `{ mode: "new", threadId: "..." }` — start a fresh thread with a specific ID.
   * - `{ mode: "continue", threadId: "..." }` — append to an existing thread in-place.
   * - `{ mode: "fork", threadId: "..." }` — fork an existing thread and continue in the copy.
   */
  thread?: ThreadInit;
  /**
   * Redis key suffix for thread storage. Defaults to `"messages"`.
   *
   * Controls the Redis key layout: `thread:${threadId}:${threadKey}`.
   * Use different keys to isolate storage across sessions sharing the
   * same adapter instance.
   */
  threadKey?: string;

  /**
   * Sandbox lifecycle operations (optional — omit for agents that don't
   * need a sandbox).
   *
   * The `TCaps` argument is derived from {@link SessionRequiredCaps}
   * over the literal types of the surrounding `sandbox` and
   * `sandboxShutdown` fields. With the default wide
   * `TInit` / `TShutdown`, this resolves to the full
   * {@link SandboxCapability} union (current behaviour). When the
   * caller pins those literals via `as const`, the cap requirement
   * tightens so a narrow adapter (e.g. Daytona's
   * `SandboxOps<…, never>`) can satisfy combinations that don't need
   * a gated method.
   */
  sandboxOps?: SandboxOps<
    SandboxCreateOptions,
    unknown,
    SessionRequiredCaps<TInit, TShutdown> & SandboxCapability
  >;
  /**
   * Sandbox initialization strategy.
   *
   * - `{ mode: "new" }` — create a fresh sandbox.
   * - `{ mode: "continue", sandboxId: "..." }` — resume a paused sandbox (session owns it).
   * - `{ mode: "fork", sandboxId: "..." }` — fork from an existing sandbox.
   * - `{ mode: "inherit", sandboxId: "..." }` — use a parent's sandbox without ownership.
   * - `{ mode: "lazy" }` — create one on the first tool call that needs it.
   *
   * When omitted and `sandboxOps` is provided, defaults to `{ mode: "new" }`.
   */
  sandbox?: TInit;
  /**
   * What to do with the sandbox when this session exits.
   *
   * Defaults to `"destroy"` when omitted.
   * Has no effect when the sandbox is inherited (`sandbox.mode === "inherit"`).
   */
  sandboxShutdown?: TShutdown;
  /**
   * Called as soon as the sandbox is created (or resumed/forked), before the
   * agent loop starts; for a lazy sandbox, once a call starts it. Useful for signalling sandbox readiness to a parent.
   *
   * `baseSnapshot` is only populated when the sandbox was freshly created
   * this run and `sandboxShutdown === "snapshot"` — i.e. when the session
   * captured a seed snapshot intended for reuse.
   */
  onSandboxReady?: (args: {
    sandboxId: string;
    baseSnapshot?: SandboxSnapshot;
  }) => void;
  /** Called once, when the session's first model response is back. */
  onFirstModelResponse?: () => void;
  /**
   * Called right before `runSession` returns, with the session's sandbox
   * outputs. Useful for callers (e.g. `defineSubagentWorkflow`) that want to
   * forward these fields to their own return value without requiring user
   * code to manually thread them through.
   */
  onSessionExit?: (result: SessionExit) => void;
  /** Installed by the workflow wrappers; forwarded by spreading `...sessionInput`. */
  threadRegistry?: ThreadRegistry;

  /**
   * Browser-session lifecycle operations (optional — omit for agents that
   * don't need a browser). Browser providers are minimal-cap, so the ops only
   * expose `createBrowser` / `destroyBrowser`.
   *
   * Can be used alongside `sandboxOps` for agents that need both a sandbox
   * (for execution) and a browser (for web interaction).
   */
  browserOps?: BrowserSessionOps<BrowserCreateOptions, unknown>;
  /**
   * Browser-session initialization strategy.
   *
   * - `{ mode: "new" }` — create a fresh browser session.
   * - `{ mode: "continue", browserSessionId }` — take ownership of a running session.
   * - `{ mode: "inherit", browserSessionId }` — use a parent's session without ownership.
   *
   * When omitted and `browserOps` is provided, defaults to `{ mode: "new" }`.
   */
  browser?: BrowserInit;
  /**
   * What to do with the browser session when this session exits.
   *
   * Defaults to `"destroy"` when omitted. Has no effect when the session is
   * inherited (`browser.mode === "inherit"`).
   *
   * `"keep-until-parent-close"` behaves like `"keep"` at the session level
   * (no destroy on exit) — it exists so a subagent workflow can forward the
   * parent's `SubagentBrowserConfig` shutdown value straight through without
   * a translation step; the parent's subagent handler is what eventually
   * destroys the session (see `destroySubagentBrowsers`).
   */
  browserShutdown?: SubagentBrowserShutdown;
  /**
   * Called as soon as the browser session is created (or continued/inherited),
   * before the agent loop starts. Useful for signalling readiness to a parent.
   *
   * May be async: the session awaits it before starting the agent loop, so a
   * hook can safely run activities (e.g. binding the browser session id to an
   * external lease) with the return value guaranteed to settle first.
   */
  onBrowserReady?: (args: {
    browserSessionId: string;
    /**
     * True when this run actually created the session (fresh `"new"`, or a
     * `"continue"` whose stored id was no longer alive and got replaced).
     * False when an existing session was genuinely reused.
     */
    freshlyCreated: boolean;
  }) => void | Promise<void>;
  /**
   * Called during session teardown for an OWNED browser session (not for
   * `inherit`), only when the session actually destroys it
   * (`browserShutdown === "destroy"`). Symmetric to {@link onBrowserReady} —
   * the place to release an external resource acquired around the browser
   * (e.g. an exclusive per-system session lease). Does NOT fire for `"keep"`
   * / `"keep-until-parent-close"` — the browser (and any resource held
   * around it) is still alive, so releasing here would be premature.
   *
   * Awaited and run in a non-cancellable scope alongside the browser teardown,
   * so it still runs when the session is cancelled/superseded — a caller does
   * not need its own cleanup scope.
   */
  onBrowserClose?: (args: { browserSessionId: string }) => void | Promise<void>;

  /**
   * A virtual filesystem over the host's own file store, independent of any
   * sandbox. Its tree is resolved on start and after each `refreshFileTree`,
   * into `stateManager.getFileTree()`.
   */
  virtualFs?: {
    /** From `proxyVirtualFsOps`, paired with the worker's `bindVirtualFs(...).activities`. */
    ops: VirtualFsOps<TCtx, TMeta>;
    /** Passed to every resolver call. */
    ctx: TCtx;
    /**
     * Tell the model about the files: the tree in the first message, then
     * each change prepended to a later tool result or user message. The
     * files it was told about are persisted with the thread, so a continued
     * or forked thread is told what changed in between.
     */
    fileChanges?: FileChangesConfig<TMeta>;
    /**
     * Stores the files the agent's commands made in the session's sandbox
     * into this filesystem as the session ends, on every exit, before the
     * thread's state is saved: runs the `createSandboxSyncActivity` activity.
     * What it stored counts as the model's own writes; `fileChanges` names
     * the files it left in its next notice.
     */
    syncSandbox?: (sandboxId: string) => Promise<SandboxSyncResult>;
  };

  /**
   * The agent's memory: index files loaded once at the start of the session.
   * A new thread's opening message leads with all of them; a continued or
   * forked thread's with what changed since it was last told, if anything.
   * What each thread was told is persisted with it.
   */
  memory?: MemoryConfig;
}

export type SessionResult<
  M,
  TState extends JsonSerializable<TState>,
  HasSandbox extends boolean = boolean,
  TContent = unknown,
> = {
  threadId: string;
  /** How this session's thread began — see {@link ThreadMode}. */
  threadMode: ThreadMode;
  /** The thread this one was forked from; only for `threadMode === "fork"`. */
  sourceThreadId?: string;
  finalMessage: M | null;
  /** The text of the final message, when it has any. */
  answerText?: string;
  /** The final answer parsed by `outputSchema`, when the session has one. */
  output?: unknown;
  exitReason: SessionExitReason;
  /** Final agent status from the state manager. */
  status: AgentStatus;
  /** Thread adapter id reported by `loadThreadState`. */
  threadAdapter?: string;
  usage: ReturnType<AgentStateManager<TState>['getTotalUsage']>;
  /** What the sidecar made of the run, when one ran. */
  analysis?: RunAnalysis;
  /** The sidecar's final call is the host's to make; see `SidecarConfig.finalAfterRun`. */
  analysisDeferred?: true;
  /**
   * Snapshot captured on exit when `sandboxShutdown === "snapshot"`.
   */
  snapshot?: SandboxSnapshot;
  /**
   * Snapshot captured right after `createSandbox` returns (post-create hooks
   * included, before the agent loop starts) when `sandbox.mode === "new"` and
   * `sandboxShutdown === "snapshot"`. Intended as a reusable "base" for new
   * threads that want to skip the post-create bootstrap.
   */
  baseSnapshot?: SandboxSnapshot;
  /** Active browser session ID, when a browser session was configured. */
  browserSessionId?: string;
  /**
   * Messages handed to {@link ZeitlichSession.sendMessage} that the session
   * ended without delivering, in the order they were sent: it hit `maxTurns`,
   * parked waiting for input, or finished as they arrived. The caller decides
   * where they go next.
   */
  undeliveredMessages: { message: TContent; modelOnly?: ModelOnly }[];
} & (HasSandbox extends true
  ? { sandboxId: string }
  : { sandboxId?: undefined });

/**
 * When a message from {@link ZeitlichSession.sendMessage} reaches the model.
 *
 * - `queue`: once the agent has finished the answer it is giving. The session
 *   carries on with the message instead of completing.
 * - `interrupt`: before the next model call. A model call already running is
 *   cancelled and its response discarded, then made again with the message in
 *   the thread. Tool calls already running finish first, so every tool call
 *   keeps its result.
 */
export type MessageDelivery = 'queue' | 'interrupt';

export interface SendMessageOptions {
  /** Defaults to `queue`. */
  delivery?: MessageDelivery;
  /**
   * Whether the message adds `turnsPerMessage` to the session's turns.
   * Defaults to true. False for a message the host sends on its own account
   * while an answer is under way: it asks for no answer of its own, and is
   * not returned in `undeliveredMessages` when no turn delivers it.
   */
  ownTurns?: boolean;
  /** Set when the host wrote the message on its own account, so no reader is shown it. */
  modelOnly?: ModelOnly;
}

export interface StopOptions {
  /**
   * Whether subagents and tools at work in the background are cancelled.
   * Defaults to false: the session then ends once they have finished.
   */
  cancelBackground?: boolean;
}

export interface ZeitlichSession<
  M = unknown,
  HasSandbox extends boolean = boolean,
  TContent = unknown,
> {
  runSession<T extends JsonSerializable<T>>(args: {
    stateManager: AgentStateManager<T, unknown>;
  }): Promise<SessionResult<M, T, HasSandbox, TContent>>;
  /**
   * Hands the session a message from whoever it is working for, delivered as
   * {@link SendMessageOptions.delivery} says. Call it from the workflow's own
   * update or signal handler.
   *
   * `false` once the session has stopped taking messages, as it ends: the
   * message was not taken, and belongs to whatever runs next. A message taken
   * but never delivered comes back in `undeliveredMessages`.
   */
  sendMessage(message: TContent, options?: SendMessageOptions): boolean;
  /** Messages {@link sendMessage} took that no turn has delivered yet. */
  pendingMessages(): number;
  /**
   * Parks the session at the first safe point: it exits `waiting_for_input`
   * and the thread stays continuable. A running model call is cancelled and
   * its response discarded, and no further model call starts; a final answer
   * that already arrived still ends it `completed`, without asking
   * `onBeforeComplete`. Running tool calls finish and keep their results;
   * requested calls not yet started are skipped with
   * `STOPPED_CALL_REASON`.
   *
   * `false` when nothing was stopped: the session has stopped taking
   * messages, or an answer has just ended and the messages waiting behind it
   * are being delivered. Those are answered as if the stop had not come.
   *
   * Subagents and tools at work in the background are waited for like any
   * other running call, unless {@link StopOptions.cancelBackground} says to
   * cancel them: nothing reports their results to a parked session.
   */
  stop(options?: StopOptions): boolean;
  isStopped(): boolean;
  /**
   * With `virtualFs.fileChanges` in `manual` mode: prepend what changed to
   * the next tool result or user message. A no-op otherwise.
   */
  notifyFileChanges(): void;
}
