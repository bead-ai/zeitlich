import type {
  ActionLogBundle,
  ActionLogDescribeContext,
  ActionLogDraft,
  ActionLogEntry,
  ActionLogItemConfig,
  ActionLogRelay,
  ActionLogRelayMode,
  SubagentActionLogConfig,
} from '../action-log/types.ts';
import type { SessionExit } from '../agent-run.ts';
import type { BrowserSessionOps } from '../browser/types.ts';
import type {
  BrowserInit,
  LineageInit,
  SandboxInit,
  SubagentBrowserShutdown,
  SubagentSandboxShutdown,
  ThreadInit,
  ThreadRegistry,
} from '../lifecycle.ts';
import type { ModelPriceTable } from '../pricing.ts';
import type {
  SandboxCapability,
  SandboxCreateOptions,
  SandboxOps,
  SandboxSnapshot,
} from '../sandbox/types.ts';
import type { SidecarContext, SidecarTurnOption } from '../sidecar/guidance.ts';
import type { JsonValue } from '../state/types.ts';
import type {
  PostToolUseFailureHookResult,
  PreToolUseHookResult,
  ToolHandlerResponse,
} from '../tool-router/types.ts';
import type {
  AgentBrowserSessionEntry,
  AgentStatus,
  SessionExitReason,
  TokenUsage,
  WorkflowTask,
} from '../types.ts';
import type { SubagentArgs } from './tool.ts';

import type {
  ChildWorkflowOptions,
  SearchAttributes,
} from '@temporalio/workflow';
import type { z } from 'zod';

/**
 * Subset of {@link ChildWorkflowOptions} that callers may override when a
 * subagent is invoked. `workflowId`, `taskQueue`, and `args` are managed by
 * the subagent handler itself and therefore cannot be set here.
 *
 * `typeInfo` is also omitted: the handler always passes a workflow function to
 * `executeChild`, and Temporal 1.23 forbids call-site type info on that
 * overload (it is taken from the function's `defineWorkflowOptions` instead).
 *
 * Configuring `workflowRunTimeout` (or `workflowExecutionTimeout`) is strongly
 * recommended: it is the only reliable way to guarantee that a child workflow
 * which fails during initialization or repeatedly fails workflow tasks will
 * eventually be terminated, allowing the parent's named-tool call to fail
 * deterministically instead of hanging forever waiting for a result.
 */
export type SubagentChildWorkflowOptions = Omit<
  ChildWorkflowOptions,
  'workflowId' | 'taskQueue' | 'args' | 'typeInfo'
>;

/** ToolHandlerResponse with threadId required (subagents must always surface their thread) */
export type SubagentHandlerResponse<
  TResult = null,
  TToolResponse = JsonValue,
> = ToolHandlerResponse<TResult, TToolResponse> & {
  /** Agent status published by the child workflow. */
  status?: AgentStatus;
  /** How the child session ended, including a returned turn-limit failure. */
  exitReason?: SessionExitReason;
  /** Thread adapter id backing the child session, when configured. */
  threadAdapter?: string;
  /**
   * The child's action log, only when its `actionLog.relay` is
   * `on-complete`. Written by `defineSubagentWorkflow` after the body's own
   * result, so a body cannot set it.
   */
  actionLog?: ActionLogBundle;
};

/**
 * Raw workflow input fields passed from parent to child workflow.
 * `defineSubagentWorkflow` maps this into `SubagentSessionInput`.
 */
export interface SubagentWorkflowInput {
  /** Thread initialization strategy forwarded from the parent */
  thread?: ThreadInit;
  /** Run group opt-in, for a starter that is not an agent itself. */
  lineage?: LineageInit;
  /** Sandbox initialization strategy forwarded from the parent */
  sandbox?: SandboxInit;
  /** Sandbox shutdown override from the parent (takes precedence over workflow default) */
  sandboxShutdown?: SubagentSandboxShutdown;
  /** Set when the parent waits to hear of this child's first model response — see {@link SubagentConfig.promptCacheLead}. */
  promptCacheLead?: true;
  /** Browser-session initialization strategy forwarded from the parent */
  browser?: BrowserInit;
  /** Browser shutdown override from the parent (takes precedence over workflow default) */
  browserShutdown?: SubagentBrowserShutdown;
  /**
   * Agent-specific extra params supplied by the parent's tool call,
   * validated against the definition's `paramsSchema` before forwarding.
   */
  params?: Record<string, unknown>;
  /**
   * How many self-forks deep this child is, per agent name: `1` for the
   * first time a given agent name is forked into itself, `2` for the next,
   * etc. Keyed by agent name (rather than a single scalar) so that hopping
   * through an unrelated subagent never counts against a different
   * self-forking agent's `maxDepth` — only an agent's own fork chain
   * increments its own entry. Set by `createSubagentHandler` from the
   * parent's own map — user code never sets this. Consumed by
   * `defineSubagentWorkflow` to populate `SubagentSessionInput.forkDepths`,
   * which a reusable session body forwards back into `createSession` so
   * `buildSubagentRegistration` can drop a self-referential subagent once
   * `maxDepth` is reached, preventing unbounded fork recursion.
   */
  forkDepths?: Record<string, number>;
  /**
   * How the child shares its action log and where it sits in the agent
   * tree. Set by `createSubagentHandler`; absent when the parent neither
   * records nor asked for a relay, and from parents running older code.
   */
  actionLog?: { mode: ActionLogRelayMode; parentPath: string[] };
}

/**
 * Prompt argument of a subagent body. Required (`string`) by default;
 * `string | undefined` when `requirePrompt` is `false`.
 */
export type SubagentPrompt<TRequirePrompt extends boolean = true> =
  TRequirePrompt extends false ? string | undefined : string;

export type SubagentWorkflow<
  TResult extends z.ZodType = z.ZodType,
  TRequirePrompt extends boolean = true,
> = (
  prompt: SubagentPrompt<TRequirePrompt>,
  workflowInput: SubagentWorkflowInput,
  context?: Record<string, unknown>,
) => Promise<SubagentHandlerResponse<z.infer<TResult> | null>>;

/**
 * A subagent workflow with embedded metadata (name, description, resultSchema).
 * Created by `defineSubagentWorkflow` — pass directly to `defineSubagent`.
 *
 * `TParams` carries the definition's `paramsSchema` type (when declared) so
 * `defineSubagent` can derive a precise `args` type for lifecycle hooks — see
 * {@link SubagentArgsFor}.
 *
 * `TRequirePrompt` is `false` when the definition sets `requirePrompt: false`,
 * which types the body's first argument as `string | undefined`.
 */
export type SubagentDefinition<
  TResult extends z.ZodType = z.ZodType,
  TContext extends Record<string, unknown> = Record<string, unknown>,
  TParams extends z.ZodObject<z.ZodRawShape> | undefined = undefined,
  TRequirePrompt extends boolean = true,
> = ((
  prompt: SubagentPrompt<TRequirePrompt>,
  workflowInput: SubagentWorkflowInput,
  context?: TContext,
) => Promise<SubagentHandlerResponse<z.infer<TResult> | null>>) & {
  readonly agentName: string;
  readonly description: string;
  readonly resultSchema?: TResult;
  readonly paramsSchema?: TParams;
  /**
   * Default `SubagentConfig.requirePrompt` this definition carries — set on
   * `defineSubagentWorkflow` / `defineForkedSubagentWorkflow` so a caller
   * doesn't have to repeat it on every `defineSubagent(...)` site.
   * `defineSubagent` uses this as a fallback; an explicit override still wins.
   */
  readonly requirePrompt?: TRequirePrompt;
  /**
   * Default `SubagentConfig.thread` / `newThreadSource` / `maxDepth` /
   * `maxDepthMessage` this definition carries — set by
   * `defineForkedSubagentWorkflow` so a caller doesn't have to repeat them on
   * every `defineSubagent(...)` site. `defineSubagent` uses these as
   * fallbacks; explicit overrides still win.
   */
  readonly thread?: 'new' | 'fork' | 'continue';
  readonly newThreadSource?: 'new' | 'from-parent';
  readonly maxDepth?: number;
  readonly maxDepthMessage?: string;
};

/**
 * The `args` shape passed to a subagent's lifecycle hooks (`onPreExecution`,
 * `onPostExecutionSuccess`, `onExecutionFailure`).
 *
 * Base named-tool fields (`subagent`, `description`, `prompt`,
 * `threadId`) are always typed (`prompt` is required unless `TRequirePrompt`
 * is `false`); agent-specific fields fall back to `unknown` via
 * `SubagentArgs`'s index signature *unless* the subagent declares a
 * `paramsSchema` — in which case those fields' inferred types are merged in,
 * so e.g. `args.filePaths` is `string[]` instead of `unknown`.
 */
export type SubagentArgsFor<
  TParams extends z.ZodObject<z.ZodRawShape> | undefined,
  TRequirePrompt extends boolean = true,
> = SubagentArgs &
  (TRequirePrompt extends false ? { prompt?: string } : { prompt: string }) &
  (TParams extends z.ZodObject<z.ZodRawShape> ? z.infer<TParams> : unknown);

/**
 * Context value or factory — resolved at invocation time when a function is
 * provided. The factory receives the tool call's `args` (after
 * `onPreExecution`'s `modifiedArgs`, if any) so it can derive context fields
 * from the parent-supplied params — e.g. resolving `filePaths` to concrete
 * file IDs — mirroring {@link SubagentBrowserKeyResolver}'s access to `args`.
 */
export type SubagentContext =
  Record<string, unknown> | ((args: SubagentArgs) => Record<string, unknown>);

/** Infer the z.infer'd result type from a SubagentConfig, or null if no schema */
export type InferSubagentResult<T extends SubagentConfig> =
  T extends SubagentConfig<infer S> ? z.infer<S> : null;

// ============================================================================
// Subagent sandbox-lifecycle decision table (SSOT)
//
// `createSubagentHandler` (`src/lib/subagent/handler.ts`) auto-injects
// `sandboxShutdown` for some `(source, continuation, init, shutdown)`
// combinations (`mustSurvive` + `alreadySurvives` rules). The child
// session then dispatches gated sandbox methods based on the resolved
// `(sandbox.mode, sandboxShutdown)` pair (`src/lib/session/session.ts`).
//
// Two surfaces have to agree on what gated methods may fire for a given
// config:
//
//   1. The runtime — what the parent injects + what the child session
//      dispatches.
//   2. The type level — what caps the proxy field has to advertise.
//
// `SubagentRequiredCaps<C>` is the SSOT for the type level.
// `resolveSubagentLifecycle(cfg)` below is the SSOT for the runtime; it
// returns the specific `(mode, shutdown)` to inject and is the only
// place the auto-injection rules live. Adding a new runtime branch
// requires extending **both** — the matrix in
// `src/lib/sandbox/capability-types.test.ts` then locks the agreement.
//
// `Continuation`-only / `Shutdown`-only sub-types live below as helpers
// `_ChildModeCaps` / `_ChildShutdownCaps` so each branch reads cleanly.
// ============================================================================

/** Shutdown classes that the runtime treats equivalently for cap purposes. */
type _ShutdownPauseLike = 'pause' | 'pause-until-parent-close';
type _ShutdownKeepLike = 'keep' | 'keep-until-parent-close';

/**
 * Caps the child session's sandbox-init dispatch invokes for a given
 * `(mode, shutdown)`. Mirror of the `resolveSessionLifecycle`-driven dispatch
 * in `src/lib/session/session.ts`.
 */
type _ChildModeCaps<Mode, Shutdown> =
  // mode "fork" → forkSandbox
  | (Mode extends 'fork' ? 'fork' : never)
  // mode "from-snapshot" → restoreSandbox
  | (Mode extends 'from-snapshot' ? 'restore' : never)
  // mode "continue" + shutdown "pause-until-parent-close" → resumeSandbox
  | (Mode extends 'continue'
      ? Shutdown extends 'pause-until-parent-close'
        ? 'resume'
        : never
      : never);

/**
 * Caps the child session's exit dispatch invokes for a given `shutdown`.
 * Only fires when `sandboxOwned` is true (mode != "inherit"). Mirror of the
 * `resolvedShutdown` switch on exit in `src/lib/session/session.ts`.
 */
type _ChildShutdownCaps<Mode, Shutdown> =
  // mode="inherit" → sandboxOwned=false → no exit-shutdown caps fire
  Mode extends 'inherit'
    ? never
    :
        | (Shutdown extends _ShutdownPauseLike ? 'pause' : never)
        | (Shutdown extends 'snapshot' ? 'snapshot' : never);

/**
 * Caps captured on entry for `mode: "new"` + `shutdown: "snapshot"`
 * (the seeding-base-snapshot path). Mirror of the base-snapshot capture in
 * `src/lib/session/session.ts`.
 */
type _ChildSeedCaps<Mode, Shutdown> = Mode extends 'new'
  ? Shutdown extends 'snapshot'
    ? 'snapshot'
    : never
  : never;

/**
 * Total caps a single child-session invocation calls for the specific
 * `(mode, shutdown)` pair the parent passes. The proxy field's required
 * cap union is the union of this across every `(mode, shutdown)` the
 * runtime might inject for the given config.
 */
type _ChildSessionCaps<Mode, Shutdown> =
  | _ChildModeCaps<Mode, Shutdown>
  | _ChildShutdownCaps<Mode, Shutdown>
  | _ChildSeedCaps<Mode, Shutdown>;

/**
 * Resolves the user's `shutdown` value through the auto-injection rules
 * for `(source: "own", continuation: "continue")`. Mirror of the
 * `mustSurvive` branch of `resolveSubagentLifecycle`:
 *
 *   - `pause` / `pause-until-parent-close` / `keep` / `keep-until-parent-close`
 *     → propagate (`alreadySurvives = true`).
 *   - everything else (undefined, "destroy", "snapshot") → injected
 *     `"pause"` (subsequent calls) or `"pause-until-parent-close"`
 *     (creator first call). Type-level: union both.
 */
type _ContinueShutdown<S> = S extends _ShutdownPauseLike | _ShutdownKeepLike
  ? S
  : 'pause' | 'pause-until-parent-close';

/**
 * Resolves the user's `shutdown` value through the auto-injection rules
 * for `(source: "own", continuation: "fork", init: "once")`. Same shape
 * as `_ContinueShutdown` because both are `mustSurvive` paths.
 */
type _ForkOnceShutdown<S> = _ContinueShutdown<S>;

/**
 * Modes the child session may be invoked under for `(source: "own",
 * continuation: "continue")`. First call has no `baseSandboxId` (mode
 * "new"); subsequent calls reuse it (mode "continue"). The type takes
 * the union — the matrix can't tell first vs. subsequent statically.
 */
type _OwnContinueModes = 'new' | 'continue';

/**
 * Modes the child session may be invoked under for `(source: "own",
 * continuation: "fork")`. Same first-vs-subsequent shape as continue.
 */
type _OwnForkModes = 'new' | 'fork';

/**
 * Modes the child session may be invoked under for `(source: "own",
 * continuation: "snapshot")`. First call (no base snapshot yet) uses
 * "new"; subsequent calls (or `init: "once"` after the first creator
 * publishes a base) use "from-snapshot".
 */
type _OwnSnapshotModes = 'new' | 'from-snapshot';

/**
 * Caps required on a subagent's `proxy` for the parent's own gated
 * calls. The parent only ever calls `destroySandbox` (base) and
 * `deleteSandboxSnapshot` (`continuation: "snapshot"` cleanup).
 */
type _ParentLocalCaps<C> = C extends { continuation: 'snapshot' }
  ? 'snapshot'
  : never;

/**
 * **SSOT type.** The full cap union a subagent's `proxy` must expose,
 * derived from `(source, continuation, init, shutdown)`.
 *
 * The shape mirrors the rows of the runtime decision table in
 * `resolveSubagentLifecycle` below: each branch here corresponds to
 * exactly one runtime branch, and adding a new runtime branch requires
 * adding a matching branch here. The
 * `(adapter × continuation × shutdown × init × source)` matrix in
 * `src/lib/sandbox/capability-types.test.ts` enforces agreement.
 */
export type SubagentRequiredCaps<C> = C extends 'none'
  ? never
  : C extends { source: 'inherit'; continuation: 'continue' }
    ? // mode="inherit", sandboxOwned=false → no gated calls regardless
      // of shutdown value.
      never
    : C extends { source: 'inherit'; continuation: 'fork' }
      ? // mode="fork" + user shutdown propagates verbatim (no
        // auto-injection on the inherit path).
          | 'fork'
          | _ChildSessionCaps<
              'fork',
              C extends { shutdown: infer S } ? S : 'destroy'
            >
          | _ParentLocalCaps<C>
      : C extends { source: 'own'; continuation: 'snapshot' }
        ? // override = "snapshot" always; modes vary across calls.
          _ChildSessionCaps<_OwnSnapshotModes, 'snapshot'> | _ParentLocalCaps<C>
        : C extends { source: 'own'; continuation: 'continue' }
          ? // mustSurvive=true; injection rules apply.
              | _ChildSessionCaps<
                  _OwnContinueModes,
                  _ContinueShutdown<
                    C extends { shutdown: infer S } ? S : undefined
                  >
                >
              | _ParentLocalCaps<C>
          : C extends {
                source: 'own';
                continuation: 'fork';
                init?: infer I;
              }
            ? // mustSurvive iff init=once.
                | 'fork'
                | _ChildSessionCaps<
                    _OwnForkModes,
                    I extends 'once'
                      ? _ForkOnceShutdown<
                          C extends { shutdown: infer S } ? S : undefined
                        >
                      : C extends { shutdown: infer S }
                        ? S extends undefined
                          ? 'destroy'
                          : S
                        : 'destroy'
                  >
                | _ParentLocalCaps<C>
            : never;

// ============================================================================
// Subagent lifecycle SSOT — runtime mirror of `SubagentRequiredCaps`
//
// `resolveSubagentLifecycle` is the runtime side of the same table
// `SubagentRequiredCaps` reads at the type level. Whenever
// `createSubagentHandler` (`src/lib/subagent/handler.ts`) needs to
// decide which `(sandbox.mode, sandboxShutdown)` to inject for the
// child, it calls this function — so the auto-injection rules
// (`mustSurvive`, `alreadySurvives`, snapshot override) live in
// **one** place. Adding a new branch to the runtime means changing
// this function AND the matching branch in `SubagentRequiredCaps`;
// the `(adapter × continuation × shutdown × init × source)` matrix
// in `src/lib/sandbox/capability-types.test.ts` enforces the agree.
// ============================================================================

/**
 * Resolved sandbox config after normalising defaults. The handler
 * passes one of these into `resolveSubagentLifecycle`.
 */
export interface ResolvedSubagentSandboxConfig {
  source: 'none' | 'inherit' | 'own';
  init: 'per-call' | 'once';
  continuation: 'continue' | 'fork' | 'snapshot';
  shutdown?: SubagentSandboxShutdown;
}

/**
 * Output of `resolveSubagentLifecycle`. The handler reads
 * `shutdownOverride` to decide what to forward to the child workflow,
 * and `mustSurvive` / `isLazyCreator` to drive the in-handler
 * bookkeeping (pendingDestroys, persistentSandboxes, etc.).
 */
export interface ResolvedSubagentLifecycle {
  /**
   * Sandbox shutdown the parent forwards to the child workflow. May
   * be auto-injected (`"pause"` / `"pause-until-parent-close"` /
   * `"snapshot"`) when the user's literal would not survive long
   * enough for the parent's continuation strategy.
   */
  shutdownOverride: SubagentSandboxShutdown | undefined;
  /**
   * Whether the parent must keep the sandbox alive past the child
   * session's exit. Drives the `pendingDestroys` map population.
   */
  mustSurvive: boolean;
}

/**
 * Returns true iff the user's `shutdown` already keeps the sandbox
 * alive (so the handler doesn't need to auto-inject one).
 *
 * Mirror of the type-level `_ShutdownPauseLike` / `_ShutdownKeepLike`
 * checks above.
 */
function isSurvivalShutdown(s: SubagentSandboxShutdown | undefined): boolean {
  return (
    s === 'pause' ||
    s === 'pause-until-parent-close' ||
    s === 'keep' ||
    s === 'keep-until-parent-close'
  );
}

/**
 * The single runtime decision-table consumer. Returns the shutdown the
 * parent should forward to the child plus survival metadata.
 *
 * Branches must agree, one-for-one, with `SubagentRequiredCaps<C>` in
 * this file. The matrix in `capability-types.test.ts` covers each
 * branch.
 */
export function resolveSubagentLifecycle(
  cfg: ResolvedSubagentSandboxConfig,
  isLazyCreator: boolean,
): ResolvedSubagentLifecycle {
  // none / inherit: no auto-injection. Handler still calls
  // destroySandbox on child exit when mode=inherit, but
  // `sandboxOwned` stays false in the child session so no exit-
  // shutdown caps fire. Parent's pendingDestroys is driven entirely
  // by the user's shutdown propagating verbatim.
  if (cfg.source !== 'own') {
    return {
      shutdownOverride: cfg.shutdown,
      mustSurvive: false,
    };
  }

  // own + snapshot: handler always overrides shutdown to "snapshot".
  // No survival flag (snapshots are cleaned up via deleteSandboxSnapshot,
  // not via pendingDestroys).
  if (cfg.continuation === 'snapshot') {
    return {
      shutdownOverride: 'snapshot',
      mustSurvive: false,
    };
  }

  // own + (continue | fork): mustSurvive iff isLazyCreator OR
  // continuation === "continue" OR (init === "once" + fork).
  const isLazy = cfg.init === 'once';
  const mustSurvive =
    isLazyCreator ||
    cfg.continuation === 'continue' ||
    (isLazy && cfg.continuation === 'fork');

  if (!mustSurvive) {
    return { shutdownOverride: cfg.shutdown, mustSurvive: false };
  }

  // mustSurvive: auto-inject only if the user's shutdown doesn't
  // already survive.
  if (isSurvivalShutdown(cfg.shutdown)) {
    return { shutdownOverride: cfg.shutdown, mustSurvive };
  }
  return {
    shutdownOverride: isLazyCreator ? 'pause-until-parent-close' : 'pause',
    mustSurvive,
  };
}

/** Continuation values supported when `source` is `"inherit"`. */
type InheritContinuation = 'continue' | 'fork';
/** Continuation values supported when `source` is `"own"`. */
type OwnContinuation = 'continue' | 'fork' | 'snapshot';

/**
 * Caps required on a subagent's `proxy` when `source: "inherit"`,
 * threaded through the SSOT.
 *
 * The `inherit` source has no `init` field, and the `shutdown` field
 * is the user's literal (or `"destroy"` if omitted). We don't have a
 * way to detect "omitted" in the field type itself, so this row
 * resolves the user's `S | undefined` directly — `undefined` is treated
 * as `"destroy"` to match the `?? 'destroy'` fallback in
 * `src/lib/subagent/handler.ts`.
 */
type _InheritCaps<C extends InheritContinuation, S> = SubagentRequiredCaps<{
  source: 'inherit';
  continuation: C;
  shutdown: S extends undefined ? 'destroy' : S;
}>;

/**
 * Variants for `source: "inherit"`. Continuation × shutdown-presence ×
 * shutdown-literal all distribute, with omitted vs. specified
 * `shutdown` encoded as separate variants — for the same reason
 * `OwnVariant` does (forbid TS from matching a permissive cell when
 * the user omits the field).
 */
type InheritVariant<TOptions extends SandboxCreateOptions> =
  InheritContinuation extends infer C
    ? C extends InheritContinuation
      ?
          | { _s: undefined; shutdown?: never }
          | (SubagentSandboxShutdown extends infer SL
              ? SL extends SubagentSandboxShutdown
                ? { _s: SL; shutdown: SL }
                : never
              : never) extends infer S
        ? S extends {
            _s: SubagentSandboxShutdown | undefined;
            shutdown?: SubagentSandboxShutdown;
          }
          ? Omit<S, '_s'> & {
              source: 'inherit';
              continuation: C;
              proxy: (
                scope: string,
              ) => SandboxOps<
                TOptions,
                unknown,
                _InheritCaps<C, S['_s']> & SandboxCapability
              >;
            }
          : never
        : never
      : never
    : never;

type _OwnCaps<
  C extends OwnContinuation,
  I extends 'per-call' | 'once' | undefined,
  S,
> = SubagentRequiredCaps<{
  source: 'own';
  continuation: C;
  init: I extends undefined ? 'per-call' : I;
  shutdown: S;
}>;

/**
 * Variants for `source: "own"`. Continuation × init-presence × shutdown-
 * presence × shutdown-literal all distribute, so each cell gets its
 * own variant with a precisely-typed `proxy`.
 *
 * Critical: omitted vs. specified `init` / `shutdown` are encoded as
 * *separate* variants. The omitted variant uses `init?: never` /
 * `shutdown?: never` so the field is forbidden when the user doesn't
 * write one — without this, TS would infer `field?: undefined` and
 * happily match an unrelated permissive variant whose caps don't
 * cover the auto-injection.
 */
type OwnVariant<TOptions extends SandboxCreateOptions> =
  OwnContinuation extends infer C
    ? C extends OwnContinuation
      ? // Init: omitted (never present) | "per-call" required | "once" required.

          | { _i: undefined; init?: never }
          | { _i: 'per-call'; init: 'per-call' }
          | { _i: 'once'; init: 'once' } extends infer I
        ? I extends {
            _i: 'per-call' | 'once' | undefined;
            init?: 'per-call' | 'once';
          }
          ? // Shutdown: omitted | one of the literal values required.

              | { _s: undefined; shutdown?: never }
              | (SubagentSandboxShutdown extends infer SL
                  ? SL extends SubagentSandboxShutdown
                    ? { _s: SL; shutdown: SL }
                    : never
                  : never) extends infer S
            ? S extends {
                _s: SubagentSandboxShutdown | undefined;
                shutdown?: SubagentSandboxShutdown;
              }
              ? Omit<I, '_i'> &
                  Omit<S, '_s'> & {
                    source: 'own';
                    continuation: C;
                    proxy: (
                      scope: string,
                    ) => SandboxOps<
                      TOptions,
                      unknown,
                      _OwnCaps<C, I['_i'], S['_s']> & SandboxCapability
                    >;
                  }
              : never
            : never
          : never
        : never
      : never
    : never;

/**
 * Sandbox configuration for a subagent.
 *
 * - `"none"` — no sandbox (default).
 * - `{ source: "inherit", continuation, proxy }` — reuse the parent's sandbox.
 *   `continuation: "continue"` shares the parent sandbox directly;
 *   `continuation: "fork"` forks from the parent on every call.
 * - `{ source: "own", init?, continuation, proxy }` — the child gets its own
 *   sandbox. `init: "per-call"` (default) creates fresh each call (thread
 *   continuation uses the previous sandbox). `init: "once"` creates on the
 *   first call and stores it for all subsequent calls.
 *
 * `proxy` is a factory that returns workflow-safe sandbox ops matching the
 * subagent's own activities. Called once inside `createSubagentHandler` with
 * `scope = agentName`, so the returned proxy resolves to the same activity
 * prefix the child session uses. The parent uses it to destroy lingering
 * sandboxes and delete stored snapshots at shutdown.
 *
 * The `proxy` field's required `TCaps` is derived from
 * {@link SubagentRequiredCaps} — the SSOT that mirrors
 * `resolveSubagentLifecycle` in the handler. It folds in `shutdown` and
 * `init` (including the handler's auto-injected `"pause"` /
 * `"pause-until-parent-close"` overrides), so any `(adapter, source,
 * continuation, init, shutdown)` cell that can't execute at runtime
 * fails to typecheck at the `defineSubagent` site.
 *
 * `TOptions` defaults to {@link SandboxCreateOptions} so the wide,
 * un-parameterised `SubagentSandboxConfig` keeps working for callers
 * that don't need adapter-specific options.
 */
export type SubagentSandboxConfig<
  TOptions extends SandboxCreateOptions = SandboxCreateOptions,
> = 'none' | InheritVariant<TOptions> | OwnVariant<TOptions>;

// ============================================================================
// Subagent browser-session lifecycle
//
// Browser providers are minimal-cap (create/destroy only — see
// `src/lib/browser/types.ts`), so unlike the sandbox config above this
// doesn't need a capability-matrix SSOT: there is no fork/pause/snapshot
// to gate. The only lifecycle decision is *reuse scope* — one session
// per call (`"per-call"`, the default) or one session per resolved key,
// shared across every call with that key for the parent's whole
// lifetime (`"once-per-key"`), analogous to the sandbox's `init: "once"`
// but keyed by an arbitrary value (e.g. a target system id) rather than
// by `agentName` alone.
// ============================================================================

/**
 * Resolves the reuse key for `init: "once-per-key"` from the parent's
 * named-tool call args (before `paramsSchema` validation — the same
 * flat shape the tool schema exposes). Required when `init` is
 * `"once-per-key"`. Returning `undefined` falls back to a fresh
 * (`"per-call"`) session for that invocation.
 */
type SubagentBrowserKeyResolver = (args: {
  subagent: string;
  description: string;
  prompt?: string;
  threadId?: string | null;
  [key: string]: unknown;
}) => string | undefined;

/**
 * Browser-session configuration for a subagent.
 *
 * - `"none"` (default) — no browser session.
 * - `{ source: "own", init?, key?, shutdown?, proxy }` — the child gets its
 *   own browser session. `init: "per-call"` (default) creates a fresh
 *   session each call. `init: "once-per-key"` creates one session per
 *   `key(args)` value and reuses it across every future call that
 *   resolves to the same key, until the parent session itself ends.
 *
 * `proxy` is a factory that returns workflow-safe browser ops matching the
 * subagent's own activities. Called once inside `createSubagentHandler`
 * with `scope = agentName`, so the returned proxy resolves to the same
 * activity prefix the child session uses. The parent uses it to destroy
 * lingering browser sessions at shutdown.
 */
export type SubagentBrowserConfig =
  | 'none'
  | {
      source: 'own';
      /**
       * `"per-call"` (default) creates a fresh browser session on every
       * call. `"once-per-key"` creates one session per `key(args)` value
       * and reuses it — the browser stays open (and, for providers that
       * support it, logged in) across every subsequent call sharing that
       * key, for as long as the parent session runs.
       */
      init?: 'per-call' | 'once-per-key';
      /** Required when `init` is `"once-per-key"`. */
      key?: SubagentBrowserKeyResolver;
      /**
       * Shutdown policy for the child session's owned browser.
       *
       * - `init: "per-call"` defaults to `"destroy"`.
       * - `init: "once-per-key"` is auto-injected to `"keep-until-parent-close"`
       *   when the caller doesn't already specify a survival value, so the
       *   session never destroys a browser the parent still needs.
       */
      shutdown?: SubagentBrowserShutdown;
      proxy: (scope: string) => BrowserSessionOps;
    };

/**
 * Configuration for a subagent that can be spawned by the parent workflow.
 *
 * @template TResult - Zod schema type for validating the child workflow's result
 */
export interface SubagentConfig<TResult extends z.ZodType = z.ZodType> {
  /** Identifier used in Task tool's subagent parameter */
  agentName: string;
  /** Description shown to the parent agent explaining what this subagent does */
  description: string;
  /** Whether this subagent is available (default: true). Disabled subagents are excluded from the named tools. */
  enabled?: boolean | (() => boolean);
  /** Temporal workflow function or type name (used with executeChild) */
  workflow: SubagentWorkflow<TResult>;
  /** Optional task queue - defaults to parent's queue if not specified */
  taskQueue?: string;
  /**
   * Optional child workflow options forwarded to `executeChild` when the
   * subagent is spawned. Use this to configure timeouts, retry policies, or
   * parent-close behavior for the child workflow.
   *
   * **Recommended:** configure a `workflowRunTimeout` (or
   * `workflowExecutionTimeout`) so that a child workflow that fails to
   * initialize — or repeatedly fails workflow tasks without ever reaching a
   * terminal state — is eventually terminated by the Temporal server. Without
   * such a timeout, the parent's named-tool call can hang indefinitely
   * waiting for the child to finish. When Temporal terminates the child, the
   * tool call fails with a structured `ChildWorkflowFailure` that the router's
   * failure hooks can handle just like any other tool error.
   *
   * `workflowId`, `taskQueue`, `args`, and `typeInfo` are managed by the
   * subagent handler and cannot be overridden here. (`typeInfo` is taken from
   * the workflow function; Temporal forbids supplying it at the call site.)
   *
   * Search attributes are handled separately — see {@link searchAttributes} and
   * {@link inheritSearchAttributes}. Any `searchAttributes` set here are merged
   * on top of the inherited/defined attributes (and lose to `searchAttributes`).
   */
  workflowOptions?: SubagentChildWorkflowOptions;
  /**
   * Search attributes to attach to the child workflow execution.
   *
   * These are merged on top of the parent's search attributes (see
   * {@link inheritSearchAttributes}), so keys defined here override inherited
   * keys of the same name. They also take precedence over any
   * `workflowOptions.searchAttributes`.
   *
   * @example
   * ```ts
   * defineSubagent(researcherWorkflow, {
   *   searchAttributes: { Team: ["research"], Tier: ["premium"] },
   * });
   * ```
   */
  searchAttributes?: SearchAttributes;
  /**
   * Whether the child workflow inherits the parent's search attributes
   * (`workflowInfo().searchAttributes`). Defaults to `true`.
   *
   * When `true`, the parent's search attributes are used as the base and then
   * merged with `workflowOptions.searchAttributes` and {@link searchAttributes}
   * (in increasing order of precedence). Set to `false` to start from an empty
   * set and attach only explicitly-configured attributes.
   */
  inheritSearchAttributes?: boolean;
  /** Optional Zod schema to validate the child workflow's result. If omitted, result is passed through as-is. */
  resultSchema?: TResult;
  /**
   * Agent-specific extra params for the named subagent tool call. Fields
   * merge into that agent's own object schema as declared (required stays
   * required). Carried on the definition (see `defineSubagentWorkflow`),
   * like `resultSchema`. The child receives the validated object via
   * `sessionInput.params`.
   */
  paramsSchema?: z.ZodObject<z.ZodRawShape>;
  /**
   * Per-subagent toggle for whether the named tool call takes a `prompt`.
   * Defaults to `true`. Set to `false` on the specific subagents that
   * derive their task from `paramsSchema`, context, or a forked/continued
   * parent thread — the field is then left out of that agent's tool schema,
   * so the model can't spend tokens on one.
   *
   * The child workflow receives `string` when prompt is required and
   * `string | undefined` when this is `false`.
   */
  requirePrompt?: boolean;
  /** Optional context passed to the subagent — a static object or a function evaluated at invocation time */
  context?: SubagentContext;
  /** Per-subagent lifecycle hooks */
  hooks?: SubagentHooks;
  /**
   * Re-resolves the parent's virtual-fs `fileTree` after the child settles,
   * for a subagent that writes files the parent should see. A child that
   * failed part-way may still have written some, so it refreshes too. A
   * foreground call shares its batch's single refresh with the other tool
   * calls (see `ToolWithHandler.refreshFileTree`). A background child
   * refreshes when it settles, not at launch, before its
   * `onPostExecutionSuccess` / `onExecutionFailure`. Needs the parent
   * session's `virtualFs`.
   */
  refreshFileTree?: boolean;
  /**
   * Has subagents launched together share the prompt cache. A model cannot
   * read a cache entry another request is still writing, so of the calls
   * made at once each would write what all of them open with. With this set,
   * the first goes ahead and the others start once its first model response
   * is back, when it ends, or after a while regardless; none waits while a
   * subagent of the kind had a model response in the last few minutes.
   *
   * It pays where the children's first requests share a long cached prefix:
   * a cache point on the system prompt, or
   * `promptCache.sharedOpening` on the child's Anthropic invoker. Children
   * whose tools or system prompt differ by call share nothing: `key` tells
   * those kinds apart. Applies to `thread: "new"` only, since a fork or
   * a continuation opens with a thread of its own.
   */
  promptCacheLead?: { key: (args: SubagentArgs) => string };
  /**
   * With the parent session's `virtualFs.fileChanges` in `manual` mode: once
   * the child settled (and the tree refreshed), tell the model what changed,
   * at the next tool result or user message.
   */
  notifyFileChanges?: boolean;
  /**
   * Action-log rules for this subagent: which of `subagent.start` /
   * `subagent.end` the parent records for it (unioned with the session's
   * `actionLog.kinds`; `false` opts out of those), a `describe` that runs
   * before the session's, and `relay` — how the child's own log reaches
   * this parent (default `none`). Decided by parent code, never the model.
   */
  actionLog?: SubagentActionLogConfig;
  /**
   * Derives a `stateUpdate` from this call's args/result, mirroring
   * `ToolWithHandler.stateUpdate`. Exists for the same reason: a subagent's
   * `result` often comes back through a schema shared with its own
   * workflow body (`resultSchema`), so mapping it into the *parent's*
   * custom-state shape can't live in the child.
   *
   * Runs whenever the child returns data (including a `status: "FAILED"`
   * return, matching `onPostExecutionSuccess` — see its doc), and is
   * shallow-merged over the child's own `stateUpdate` (derivation wins on a
   * shared key), so a child-reported key (e.g. a discovered queue) and a
   * parent-derived key (e.g. values extracted from the child's result) can
   * both land from the same call.
   */
  stateUpdate?: (ctx: {
    args: SubagentArgs;
    result: z.infer<TResult> | null;
    metadata?: Record<string, unknown>;
  }) => Record<string, JsonValue> | undefined;
  /**
   * What the parent's sidecar should check about this call, from its args
   * and the child's result, mirroring `ToolWithHandler.sidecarContext`. Runs
   * when the child returned in the foreground; a background launch has
   * nothing to check yet.
   */
  sidecarContext?: SidecarContext<SubagentArgs, z.infer<TResult> | null>;
  /**
   * How the parent's sidecar is asked for the note on this call's turn,
   * mirroring `ToolWithHandler.sidecarTurn`. A background launch asks
   * nothing.
   */
  sidecarTurn?: SidecarTurnOption<SubagentArgs, z.infer<TResult> | null>;
  /**
   * Thread mode for this subagent.
   *
   * - `"new"` (default) — always start a fresh thread.
   * - `"fork"` — the parent can pass a `threadId`; messages are copied into
   *   a new thread and the subagent continues there.
   * - `"continue"` — the parent can pass a `threadId`; the subagent appends
   *   directly to the existing thread in-place.
   */
  thread?: 'new' | 'fork' | 'continue';
  /**
   * Where the subagent's thread comes from when the parent's tool call
   * omits `threadId`. Only meaningful in combination with
   * `thread: "fork"` or `"continue"`.
   *
   * - `"new"` (default) — start a fresh thread (the prior behavior).
   * - `"from-parent"` — use the parent's own `threadId` (from
   *   `RouterContext`). With `thread: "fork"` the parent's conversation
   *   is copied into a new thread; with `thread: "continue"` the
   *   subagent appends to the parent's thread in-place.
   *
   * Has no effect when `thread` is `"new"` (or omitted). A `threadId`
   * supplied by the parent agent always wins — `newThreadSource` only
   * applies when none is provided.
   */
  newThreadSource?: 'new' | 'from-parent';
  /**
   * Upper bound on how many self-forks deep this subagent may be invoked
   * from. `buildSubagentRegistration` drops a subagent from the named
   * tools (and the handler's lookup) once the registering session's own
   * fork depth *for this subagent's own `agentName`* reaches this value —
   * so a session running as the Nth self-fork of this specific agent stops
   * offering the (N+1)th. Unrelated subagents (including other
   * self-forking ones with their own `agentName`) are never affected,
   * since depth is tracked per agent name rather than as a single scalar.
   *
   * Only meaningful for subagents produced by `defineForkedSubagentWorkflow`,
   * which sets this from its own `maxDepth` (default `1`, i.e. one level of
   * self-forking) — a subagent that doesn't fork into itself has no need
   * for a bound and leaves this `undefined`.
   */
  maxDepth?: number;
  /**
   * What to answer a call with once `maxDepth` is reached, instead of
   * dropping the subagent altogether.
   *
   * Dropping it removes the named tool from the session, so a forked
   * session's prompt no longer matches its parent's and the whole prefix
   * has to be re-read by the model. Setting a message keeps the named tool
   * byte-for-byte — the depth bound is enforced at call time instead, by
   * returning this string as the tool response without spawning a child
   * (and without running the subagent's own hooks, since no run happened).
   *
   * Word it so the model knows not to retry, e.g.
   * `"Only available to the main agent."`.
   */
  maxDepthMessage?: string;
  /**
   * Sandbox strategy for this subagent.
   *
   * @see {@link SubagentSandboxConfig}
   *
   * @example
   * ```ts
   * import { proxyMySandboxOps } from "./my-sandbox/workflow.ts";
   *
   * const researcher: SubagentConfig = {
   *   agentName: "researcher",
   *   workflow: researcherWorkflow,
   *   sandbox: {
   *     source: "own",
   *     continuation: "snapshot",
   *     proxy: proxyMySandboxOps,
   *   },
   * };
   * ```
   */
  sandbox?: SubagentSandboxConfig;
  /**
   * Browser-session strategy for this subagent.
   *
   * @see {@link SubagentBrowserConfig}
   *
   * @example
   * ```ts
   * defineSubagent(browserAgent, {
   *   browser: {
   *     source: "own",
   *     init: "once-per-key",
   *     key: (args) => args.system,
   *     proxy: proxyAgentCoreBrowserOps,
   *   },
   * });
   * ```
   */
  browser?: SubagentBrowserConfig;
}

/**
 * Per-subagent lifecycle hooks - defined on a SubagentConfig.
 * Runs in addition to global hooks (global pre → subagent pre → execute → subagent post → global post).
 */
export interface SubagentHooks<TArgs = unknown, TResult = unknown> {
  /** Called before this subagent executes - can skip or modify args */
  onPreExecution?: (ctx: {
    args: TArgs;
    threadId: string;
    turn: number;
  }) => PreToolUseHookResult | Promise<PreToolUseHookResult>;
  /**
   * Called after the child workflow returns. A child that fails terminally
   * goes to `onExecutionFailure` instead, so `result` here is never the
   * router's synthesised error payload.
   *
   * It is still nullable, and a child that returns `status: 'FAILED'` on its
   * normal path, with data the parent needs, reaches this hook like any other
   * return.
   */
  onPostExecutionSuccess?: (ctx: {
    args: TArgs;
    result: TResult;
    threadId: string;
    turn: number;
    durationMs: number;
    /** Unvalidated metadata from the child workflow (e.g. infrastructure state) */
    metadata?: Record<string, unknown>;
  }) => void | Promise<void>;
  /** Called when this subagent execution fails */
  onExecutionFailure?: (ctx: {
    args: TArgs;
    error: Error;
    threadId: string;
    turn: number;
  }) => PostToolUseFailureHookResult | Promise<PostToolUseFailureHookResult>;
}

/**
 * Response returned from a subagent workflow `fn`.
 *
 * When `TSandboxShutdown` is `"pause-until-parent-close"` or
 * `"keep-until-parent-close"`, the parent needs the `sandboxId` to destroy
 * the sandbox at its own shutdown, so the field becomes required.
 */
export type SubagentFnResult<
  TResult = null,
  TSandboxShutdown extends SubagentSandboxShutdown = SubagentSandboxShutdown,
> = SubagentHandlerResponse<TResult> &
  (TSandboxShutdown extends
    | 'pause-until-parent-close'
    | 'keep-until-parent-close'
    ? { sandboxId: string }
    : { sandboxId?: string });

/** Payload sent by a child workflow as soon as its sandbox is ready */
export interface ChildSandboxReadySignalPayload {
  childWorkflowId: string;
  sandboxId: string;
  /**
   * Present only when the session captured a seed snapshot on this run
   * (`continuation === "snapshot"` + fresh creation). Allows the parent to
   * publish the reusable base snapshot to concurrent waiters without
   * blocking on the child workflow's completion.
   */
  baseSnapshot?: SandboxSnapshot;
}

/**
 * Payload sent by a child workflow as soon as its browser session is
 * ready, mirroring {@link ChildSandboxReadySignalPayload}. Lets the parent
 * publish an `init: "once-per-key"` browser session id to concurrent
 * waiters without blocking on the child workflow's completion.
 */
export interface ChildBrowserReadySignalPayload {
  childWorkflowId: string;
  browserSessionId: string;
}

export interface ChildFirstModelResponseSignalPayload {
  childWorkflowId: string;
}

/**
 * Relays for child → parent live-state signals (`actionLogAppendSignal`,
 * `browserSessionUpdateSignal`, `taskUpdateSignal`). Wired by
 * `buildSubagentRegistration` / `createSubagentHandler` so any agent with
 * subagents gets them for free.
 */
export interface SubagentParentRelayOptions {
  /**
   * Records a `subagent.start` / `subagent.end` entry on the parent's action
   * log, through the subagent's own `actionLog` rules and the session's.
   */
  recordAction?: (
    draft: ActionLogDraft,
    ctx: ActionLogDescribeContext,
    item: ActionLogItemConfig | undefined,
  ) => ActionLogEntry | undefined;
  /**
   * Appends entries a child relayed, verbatim, and counts the entries the
   * child evicted before they got here so the gap stays visible.
   */
  appendAction?: (entries: readonly ActionLogEntry[], dropped: number) => void;
  /**
   * The parent's own `agent.path`, forwarded to children so their entries
   * stay attributable from the root. `undefined` while the parent does not
   * record, which also keeps the child's input identical to older code.
   */
  getAgentPath?: () => string[] | undefined;
  reportBrowserSession?: (entry: AgentBrowserSessionEntry) => void;
  reportTask?: (task: WorkflowTask) => void;
  /**
   * Token usage of a background subagent. A foreground call returns `usage`
   * on its `ToolHandlerResponse`, but a background child settles long after
   * that response was consumed.
   */
  reportUsage?: (usage: TokenUsage) => void;
  /** Whether the parent session was stopped: a call still waiting to start is then not started. */
  isStopped?: () => boolean;
  /** A background subagent's merged `stateUpdate`; the router applies a foreground call's inline. */
  applyStateUpdate?: (update: Record<string, JsonValue>) => void;
  /** Re-resolves the parent's `fileTree` when a background child with `refreshFileTree` settles; the router does a foreground call's. */
  refreshFileTree?: () => Promise<void>;
  /** Manual-mode file-change trigger, called when a background child with `notifyFileChanges` settles. */
  notifyFileChanges?: () => void;
  /**
   * How many self-forks deep the registering session itself is, per agent
   * name (absent/`0` for a name that has never been forked into on this
   * path). `buildSubagentRegistration` uses this to drop any subagent
   * whose own `agentName` has already reached its `maxDepth`, so its
   * named tool is never offered past the configured recursion bound —
   * without affecting unrelated subagents. Subagents carrying a
   * `maxDepthMessage` stay registered and have their calls refused with
   * that message instead.
   */
  forkDepths?: Record<string, number>;
}

/**
 * The relay mode a subagent's `actionLog` asks for: `none` unless it names
 * one, and always `none` for a subagent that opted out with `false`.
 */
export function resolveSubagentRelayMode(
  actionLog: SubagentActionLogConfig | undefined,
): ActionLogRelayMode {
  if (!actionLog) return 'none';
  return actionLog.relay ?? 'none';
}

export interface SubagentRegistrationOptions
  extends SubagentParentRelayOptions {
  /** Defaults to false, which leaves the tool surface byte-identical to a session without the feature. */
  background?: boolean;
}

/**
 * Session config fields passed from parent to child workflow.
 */
export interface SubagentSessionInput {
  agentKind?: string;
  groupSearchAttribute?: string;
  /** Agent name — spread directly into `createSession` */
  agentName: string;
  /** Model prices, spread into `createSession` with the rest. */
  pricing?: ModelPriceTable;
  /** Thread initialization strategy */
  thread?: ThreadInit;
  /** Run group opt-in, as the starter passed it. */
  lineage?: LineageInit;
  /** Sandbox initialization strategy */
  sandbox?: SandboxInit;
  /** Sandbox shutdown policy (default: "destroy") */
  sandboxShutdown?: SubagentSandboxShutdown;
  /** Browser-session initialization strategy */
  browser?: BrowserInit;
  /** Browser shutdown policy (default: "destroy") */
  browserShutdown?: SubagentBrowserShutdown;
  /**
   * Agent-specific extra params from the parent's tool call, validated
   * against the definition's `paramsSchema`. Typed as the schema's inferred
   * shape — and always present — for a body defined with one; see
   * {@link SubagentSessionInputFor}.
   */
  params?: Record<string, unknown>;
  /**
   * How many self-forks deep this session is, per agent name, forwarded
   * verbatim from `SubagentWorkflowInput.forkDepths` by
   * `defineSubagentWorkflow`. A reusable session body that spreads
   * `...sessionInput` into a main workflow's `WorkflowSessionInput` carries
   * this through to `createSession`, so `buildSubagentRegistration` can cut
   * off a self-referential subagent past its own `maxDepth` without
   * affecting unrelated subagents.
   */
  forkDepths?: Record<string, number>;
  /**
   * Called by the session as soon as the sandbox is created, before the
   * agent loop starts. `baseSnapshot` is populated only when the session
   * captured a seed snapshot (fresh creation + `sandboxShutdown === "snapshot"`).
   */
  onSandboxReady?: (args: {
    sandboxId: string;
    baseSnapshot?: SandboxSnapshot;
  }) => void;
  /**
   * Called by the session as soon as the browser session is created (or
   * continued), before the agent loop starts — mirrors `onSandboxReady`.
   * `freshlyCreated` is true for a genuinely new session (including a
   * `"continue"` whose stored id turned out to be dead and got
   * transparently replaced) and false when an existing session was
   * actually reused — `defineSubagentWorkflow` only signals the parent's
   * `init: "once-per-key"` bookkeeping in the former case.
   */
  onBrowserReady?: (args: {
    browserSessionId: string;
    freshlyCreated: boolean;
  }) => void;
  /** Called by the session once, when its first model response is back. */
  onFirstModelResponse?: () => void;
  /**
   * Called by the session right before `runSession` returns. Installed by
   * `defineSubagentWorkflow` to capture sandbox/browser outputs and
   * auto-forward them to the subagent's final result so user code never
   * has to thread `sandboxId` / `snapshot` / `browserSessionId` manually.
   */
  onSessionExit?: (result: SessionExit) => void;
  threadRegistry?: ThreadRegistry;
  /**
   * The child's channel to the parent's action log, built from
   * `SubagentWorkflowInput.actionLog`. Spread into `createSession` via
   * `...sessionInput`; absent when the parent sent no relay settings.
   */
  actionLogRelay?: ActionLogRelay;
  /**
   * Relays a browser-session update (opened, current action, closed) to the
   * parent's `browserSessions` via `browserSessionUpdateSignal`.
   * Fire-and-forget — delivery failures are logged, never thrown, so they
   * can't fail the child's tool call.
   */
  reportBrowserSession: (entry: AgentBrowserSessionEntry) => void;
  /**
   * Relays a task the child created or updated into the parent's `tasks` via
   * `taskUpdateSignal`, upserted by id. Fire-and-forget — delivery failures
   * are logged, never thrown, so they can't fail the child's tool call.
   */
  reportTask: (task: WorkflowTask) => void;
}

/**
 * The `sessionInput` a subagent body receives, narrowed by the definition's
 * `paramsSchema`.
 *
 * Declaring a schema makes `params` that schema's inferred type and drops the
 * `?`, so a body reads `sessionInput.params.filePath` directly instead of
 * re-parsing a bag of `unknown`. That is not an assertion:
 * `defineSubagentWorkflow` parses the parent-supplied params against the very
 * same schema before calling the body, so a child that reaches its body has
 * params matching this type. Without a `paramsSchema`, the loose optional
 * record stays.
 */
export type SubagentSessionInputFor<
  TParams extends z.ZodObject<z.ZodRawShape> | undefined,
> =
  TParams extends z.ZodObject<z.ZodRawShape>
    ? Omit<SubagentSessionInput, 'params'> & { params: z.infer<TParams> }
    : SubagentSessionInput;
