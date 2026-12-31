import {
  handledTemporalFailure,
  toApplicationDefect,
} from '../../errors-temporal/index.ts';

import type {
  ActionLogBundle,
  ActionLogRelayMode,
  ActionLogSubagentStatus,
} from '../action-log/types.ts';
import type { BrowserSessionOps } from '../browser/types.ts';
import type {
  BrowserInit,
  SandboxInit,
  SubagentBrowserShutdown,
  SubagentSandboxShutdown,
  ThreadInit,
} from '../lifecycle.ts';
import type {
  SandboxCreateOptions,
  SandboxOps,
  SandboxSnapshot,
} from '../sandbox/types.ts';
import type { JsonValue } from '../state/types.ts';
import { getShortId } from '../thread/id.ts';
import type {
  RouterContext,
  ToolHandlerResponse,
} from '../tool-router/index.ts';
import type {
  AgentBrowserSessionEntry,
  AgentStatus,
  SessionExitReason,
} from '../types.ts';
import type { BackgroundSubagentRegistry } from './background.ts';
import { createBackgroundSubagentRegistry } from './background.ts';
import { createCacheLead } from './cache-lead.ts';
import {
  actionLogAppendSignal,
  browserSessionUpdateSignal,
  childBrowserReadySignal,
  childFirstModelResponseSignal,
  childSandboxReadySignal,
  taskUpdateSignal,
} from './signals.ts';
import type { SubagentArgs } from './tool.ts';
import { SUBAGENT_WAIT_TOOL_NAME } from './tool.ts';
import type {
  InferSubagentResult,
  ResolvedSubagentSandboxConfig,
  SubagentConfig,
  SubagentFnResult,
  SubagentHandlerResponse,
  SubagentParentRelayOptions,
  SubagentSandboxConfig,
  SubagentWorkflow,
  SubagentWorkflowInput,
} from './types.ts';
import { resolveSubagentLifecycle, resolveSubagentRelayMode } from './types.ts';

import type { Duration } from '@temporalio/common';
import type { SearchAttributes } from '@temporalio/workflow';
import {
  CancellationScope,
  condition,
  executeChild,
  isCancellation,
  log,
  setHandler,
  startChild,
  workflowInfo,
} from '@temporalio/workflow';
import type { z } from 'zod';

/**
 * Methods the parent's subagent handler invokes on a subagent's `proxy`.
 * Kept narrow so the handler's internal maps accept `SandboxOps<…, never>`
 * (e.g. Daytona) and `SandboxOps<…, "snapshot">` (adapters supporting
 * snapshot-driven continuations) alike.
 *
 * `destroySandbox` is base — always available.
 * `deleteSandboxSnapshot` is only called for continuations that produce
 * snapshots; it's stored separately and only populated when present on
 * the cfg-specific proxy.
 */
type ParentDestroyOps = Pick<
  SandboxOps<SandboxCreateOptions, unknown, never>,
  'destroySandbox'
>;
type ParentDeleteSnapshotOps = Pick<
  SandboxOps<SandboxCreateOptions, unknown, 'snapshot'>,
  'deleteSandboxSnapshot'
>;

/** Methods the parent's subagent handler invokes on a subagent's browser `proxy`. */
type ParentBrowserDestroyOps = Pick<BrowserSessionOps, 'destroyBrowser'>;

/**
 * Returns true iff the user's browser `shutdown` already keeps the session
 * alive past the child's own exit, mirroring `isSurvivalShutdown` for
 * sandboxes (but browsers only have `"keep"` / `"keep-until-parent-close"`
 * — no pause).
 */
function isSurvivalBrowserShutdown(
  s: SubagentBrowserShutdown | undefined,
): boolean {
  return s === 'keep' || s === 'keep-until-parent-close';
}

/**
 * Default `workflowRunTimeout` applied to every subagent child workflow
 * unless overridden via `SubagentConfig.workflowOptions.workflowRunTimeout`.
 *
 * Chosen as a safety bound: Temporal retries failing workflow tasks forever
 * by default, so a child that fails to initialize (e.g. missing workflow
 * export) or is otherwise broken will never reach a terminal state on its
 * own and the parent's named-tool call would hang indefinitely. A
 * bounded run timeout guarantees the child is eventually terminated and the
 * parent receives a structured `ChildWorkflowFailure` it can surface to the
 * agent. One hour is generous enough for realistic agent sessions while
 * still catching hangs; agents that legitimately need longer should set an
 * explicit `workflowOptions.workflowRunTimeout`.
 */
export const DEFAULT_SUBAGENT_WORKFLOW_RUN_TIMEOUT: Duration = '1h';

/** What a call answers that was still waiting to start when its session was stopped. */
export const SUBAGENT_NOT_STARTED_REASON =
  'Not started: the session was stopped.';

function resolveSandboxConfig(
  config?: SubagentSandboxConfig,
): ResolvedSubagentSandboxConfig {
  if (!config || config === 'none') {
    return { source: 'none', init: 'per-call', continuation: 'fork' };
  }
  if (config.source === 'inherit') {
    return {
      source: 'inherit',
      init: 'per-call',
      continuation: config.continuation,
      shutdown: config.shutdown,
    };
  }
  return {
    source: 'own',
    init: config.init ?? 'per-call',
    continuation: config.continuation,
    shutdown: config.shutdown,
  };
}

/**
 * Creates a Subagent tool handler that spawns child workflows for configured subagents.
 *
 * Sandbox and snapshot cleanup happens inside the parent via each subagent's
 * `sandbox.proxy` — the proxy factory is invoked once per subagent with
 * `scope = agentName` so it resolves to the same activities the child uses.
 *
 * @param subagents - Array of subagent configurations
 * @returns A tool handler function that can be used with the tool router
 */
export function createSubagentHandler<
  const T extends readonly SubagentConfig[],
>(
  subagents: [...T],
  options?: SubagentParentRelayOptions,
): {
  handler: (
    args: SubagentArgs,
    context: RouterContext,
  ) => Promise<ToolHandlerResponse<InferSubagentResult<T[number]> | null>>;
  destroySubagentSandboxes: () => Promise<void>;
  cleanupSubagentSnapshots: () => Promise<void>;
  destroySubagentBrowsers: () => Promise<void>;
  backgroundSubagents: BackgroundSubagentRegistry;
  /**
   * Requests cancellation; does not wait for the children to stop. Resources
   * the parent owns are moved onto the destroy lists first, since a cancelled
   * child never hands them back.
   */
  cancelBackgroundSubagents: () => void;
} {
  const { taskQueue: parentTaskQueue } = workflowInfo();

  const backgroundSubagents = createBackgroundSubagentRegistry();

  /**
   * Scope every background child is started in. Constructed here, in the
   * workflow root, and not inside a tool call: the router runs a tool batch
   * in a cancellable scope and cancels it on rewind, which would kill a
   * child whose own launch succeeded. Workflow cancellation still reaches
   * this scope, since the root is its parent.
   */
  const backgroundScope = new CancellationScope({ cancellable: true });

  /**
   * Sandbox ops proxy per subagent, built eagerly from `sandbox.proxy`
   * factories.
   *
   * Split into two maps so each accepts only the cap-narrowed slice the
   * parent actually consumes. `destroyOps` accepts every adapter (base
   * `destroySandbox` is always present); `deleteSnapshotOps` is only
   * populated for `continuation: "snapshot"` configs, and the
   * `SubagentSandboxConfig` type guarantees the proxy carries
   * `deleteSandboxSnapshot` when that continuation is selected.
   */
  const agentDestroyOps = new Map<string, ParentDestroyOps>();
  const agentDeleteSnapshotOps = new Map<string, ParentDeleteSnapshotOps>();
  for (const cfg of subagents) {
    const cfgSandbox = cfg.sandbox;
    if (!cfgSandbox || cfgSandbox === 'none') continue;
    if (cfgSandbox.continuation === 'snapshot') {
      // Pull the proxy here so the per-branch narrowing keeps
      // `deleteSandboxSnapshot` in the inferred return type.
      const proxy = cfgSandbox.proxy(cfg.agentName);
      agentDestroyOps.set(cfg.agentName, proxy);
      agentDeleteSnapshotOps.set(cfg.agentName, proxy);
    } else {
      const proxy = cfgSandbox.proxy(cfg.agentName);
      agentDestroyOps.set(cfg.agentName, proxy);
    }
  }

  /**
   * Browser-session ops proxy per subagent, built eagerly from
   * `browser.proxy` factories — mirrors `agentDestroyOps` above. Browser
   * providers are minimal-cap so there's only ever one map (no
   * snapshot-delete equivalent).
   */
  const agentBrowserDestroyOps = new Map<string, ParentBrowserDestroyOps>();
  for (const cfg of subagents) {
    const cfgBrowser = cfg.browser;
    if (!cfgBrowser || cfgBrowser === 'none') continue;
    agentBrowserDestroyOps.set(cfg.agentName, cfgBrowser.proxy(cfg.agentName));
  }

  /**
   * Sandboxes that outlived their child session and must be destroyed by the
   * parent at shutdown (shutdown = `pause-until-parent-close` /
   * `keep-until-parent-close`). Keyed by `persistent:<agent>` for lazy
   * shared sandboxes and by childWorkflowId otherwise.
   */
  const pendingDestroys = new Map<
    string,
    { agentName: string; sandboxId: string }
  >();
  /** Maps childThreadId → sandboxId for sandbox continuation across invocations (init: per-call) */
  const threadSandboxes = new Map<string, string>();
  /** Maps agentName → sandboxId for persistent sandboxes (init: once) */
  const persistentSandboxes = new Map<string, string>();
  /** Tracks agents whose first lazy sandbox creation is in-flight (guards concurrent init) */
  const persistentSandboxCreating = new Set<string>();
  /**
   * Latest failure from a lazy-creator call, keyed by agentName. Populated
   * when a creator's `executeChild` throws, consumed by concurrent waiters so
   * they fail deterministically instead of hanging on a condition predicate
   * that will never be satisfied. Cleared once observed by all current
   * waiters (on the next successful creator attempt).
   */
  const persistentSandboxCreationError = new Map<string, unknown>();
  /** Reverse lookup: childWorkflowId → agentName for in-flight lazy creators */
  const lazyCreatorAgent = new Map<string, string>();
  /** Reverse lookup: childWorkflowId → agentName for in-flight snapshot-base creators */
  const snapshotBaseCreatorAgent = new Map<string, string>();
  /** Maps childThreadId → latest snapshot for sandbox continuation via snapshots */
  const threadSnapshots = new Map<
    string,
    {
      agentName: string;
      snapshot: SandboxSnapshot;
    }
  >();
  /** Maps agentName → reusable base snapshot captured on first-ever call (init: once + continuation: "snapshot") */
  const persistentBaseSnapshot = new Map<string, SandboxSnapshot>();
  /** Tracks agents whose first snapshot-backed sandbox creation is in-flight */
  const persistentBaseSnapshotCreating = new Set<string>();
  /** Latest failure from a snapshot-base creator call, keyed by agentName. */
  const persistentBaseSnapshotCreationError = new Map<string, unknown>();

  /**
   * Browser sessions that outlived their child session and must be
   * destroyed by the parent at shutdown (`shutdown: "keep-until-parent-close"`),
   * keyed by `persistent:<agentName>:<key>`. Mirrors `pendingDestroys`.
   */
  const pendingBrowserDestroys = new Map<
    string,
    { agentName: string; browserSessionId: string }
  >();
  /** Maps `<agentName>:<key>` → browserSessionId for `init: "once-per-key"` reuse */
  const persistentBrowsers = new Map<string, string>();
  /** Tracks `<agentName>:<key>` composites whose first lazy browser creation is in-flight */
  const persistentBrowserCreating = new Set<string>();
  /**
   * Latest failure from a lazy browser-creator call, keyed by the same
   * composite. Mirrors `persistentSandboxCreationError`.
   */
  const persistentBrowserCreationError = new Map<string, unknown>();
  /** Reverse lookup: childWorkflowId → `<agentName>:<key>` for in-flight lazy browser creators */
  const browserLazyCreatorKey = new Map<string, string>();
  /**
   * Last `AgentBrowserSessionEntry` relayed for each browser session id,
   * cached from every `browserSessionUpdateSignal` this handler observes.
   * Lets `destroySubagentBrowsers` emit a final `closed` entry for a
   * session the parent destroys — the child that reported it has already
   * exited and can no longer report the closure itself.
   */
  const lastBrowserSessionEntry = new Map<string, AgentBrowserSessionEntry>();

  /**
   * Background children still running, together with whatever their readiness
   * signals have reported so far. Only the background path records here: a
   * foreground child is awaited inside its own tool call, so it always reaches
   * `settleChild` or `failChild` before the session can exit.
   */
  const runningBackgroundChildren = new Map<
    string,
    { launch: ChildLaunch; sandboxId?: string; browserSessionId?: string }
  >();

  setHandler(
    childSandboxReadySignal,
    ({ childWorkflowId, sandboxId, baseSnapshot }) => {
      const running = runningBackgroundChildren.get(childWorkflowId);
      if (running) running.sandboxId = sandboxId;
      const lazyAgent = lazyCreatorAgent.get(childWorkflowId);
      if (lazyAgent && !persistentSandboxes.has(lazyAgent)) {
        persistentSandboxes.set(lazyAgent, sandboxId);
        lazyCreatorAgent.delete(childWorkflowId);
      }
      const snapAgent = snapshotBaseCreatorAgent.get(childWorkflowId);
      if (snapAgent && baseSnapshot && !persistentBaseSnapshot.has(snapAgent)) {
        persistentBaseSnapshot.set(snapAgent, baseSnapshot);
        snapshotBaseCreatorAgent.delete(childWorkflowId);
      }
    },
  );

  setHandler(
    childBrowserReadySignal,
    ({ childWorkflowId, browserSessionId }) => {
      const running = runningBackgroundChildren.get(childWorkflowId);
      if (running) running.browserSessionId = browserSessionId;
      const lazyKey = browserLazyCreatorKey.get(childWorkflowId);
      if (lazyKey && !persistentBrowsers.has(lazyKey)) {
        persistentBrowsers.set(lazyKey, browserSessionId);
        browserLazyCreatorKey.delete(childWorkflowId);
      }
    },
  );

  /**
   * Which `promptCacheLead` subagent goes ahead of those launched with it,
   * by kind. Abandoned on a stop, so a call held back is let through to be
   * turned away.
   */
  const cacheLead = createCacheLead({
    now: Date.now,
    wait: (ready, timeoutMs) =>
      condition(() => (options?.isStopped?.() ?? false) || ready(), timeoutMs),
  });
  /**
   * Reverse lookup: childWorkflowId → cache-lead kind, until the child
   * settles, and whether it has reported a model response.
   */
  const cacheLeadChildren = new Map<
    string,
    { kind: string; responded: boolean }
  >();
  const cacheLeadKindOf = (
    config: SubagentConfig,
    args: SubagentArgs,
  ): string | undefined => {
    const lead = config.promptCacheLead;
    if (!lead || (config.thread ?? 'new') !== 'new') return undefined;
    return `${config.agentName}:${lead.key(args)}`;
  };

  setHandler(childFirstModelResponseSignal, ({ childWorkflowId }) => {
    const child = cacheLeadChildren.get(childWorkflowId);
    if (!child) return;
    child.responded = true;
    cacheLead.warmed(child.kind);
  });

  setHandler(actionLogAppendSignal, ({ entries, dropped }) => {
    options?.appendAction?.(entries, dropped ?? 0);
  });

  setHandler(taskUpdateSignal, (task) => {
    options?.reportTask?.(task);
  });

  setHandler(browserSessionUpdateSignal, (entry) => {
    // Only kept so the parent can synthesize a final `closed` entry for a
    // session it destroys itself; once the child has reported the closure
    // there's nothing left to synthesize, so drop it rather than retaining an
    // entry per session for the parent's whole lifetime.
    if (entry.status === 'closed') {
      lastBrowserSessionEntry.delete(entry.browserSessionId);
    } else {
      lastBrowserSessionEntry.set(entry.browserSessionId, entry);
    }
    options?.reportBrowserSession?.(entry);
  });

  /**
   * Everything the post-completion bookkeeping needs from one launch, so the
   * same code runs whether the child was awaited inline or settled later on
   * a background continuation.
   */
  interface ChildLaunch {
    config: SubagentConfig;
    args: SubagentArgs;
    childWorkflowId: string;
    allowsContinuation: boolean;
    sandboxCfg: ResolvedSubagentSandboxConfig;
    sandboxShutdownOverride?: SubagentSandboxShutdown;
    browserShutdownOverride?: SubagentBrowserShutdown;
    browserKey?: string;
    /** The browser session the child was told to continue, if any. */
    continuedBrowserSessionId?: string;
    isLazyCreator: boolean;
    isSnapshotBaseCreator: boolean;
    isLazyBrowserCreator: boolean;
    background: boolean;
    startedAtMs: number;
    /** How the child was asked to share its action log. */
    relayMode: ActionLogRelayMode;
    toolCallId: string;
    turn?: number;
    /** The kind a `promptCacheLead` child shares its prompt cache with. */
    cacheLeadKind?: string;
    /** Set once a `subagent.end` was recorded, whichever path got there first. */
    ended: boolean;
  }

  const resolveSandboxShutdown = (
    launch: ChildLaunch,
  ): SubagentSandboxShutdown =>
    launch.sandboxShutdownOverride ?? launch.sandboxCfg.shutdown ?? 'destroy';

  // `browserShutdownOverride` already resolves to `browserCfg.shutdown` on the
  // per-call path, so there is nothing further to fall back to.
  const resolveBrowserShutdown = (
    launch: ChildLaunch,
  ): SubagentBrowserShutdown => launch.browserShutdownOverride ?? 'destroy';

  const recordSubagentStart = (launch: ChildLaunch): void => {
    if (!options?.recordAction) return;
    const { config, args, childWorkflowId, background, relayMode, toolCallId } =
      launch;
    options.recordAction(
      {
        kind: 'subagent.start',
        subagent: config.agentName,
        toolCallId,
        childWorkflowId,
        background,
        ...((args.description as string | undefined) !== undefined && {
          description: args.description,
        }),
        actionLog: relayMode,
        ...(launch.turn !== undefined && { turn: launch.turn }),
      },
      { kind: 'subagent.start', args },
      config.actionLog,
    );
  };

  /**
   * Records the `subagent.end` for a launch once. A background child can
   * reach both a settle path and the last-resort catch, so the first caller
   * wins and the `ended` flag is set even when nothing records.
   */
  const recordSubagentEnd = (
    launch: ChildLaunch,
    outcome: {
      status: ActionLogSubagentStatus;
      childStatus?: AgentStatus;
      exitReason?: SessionExitReason;
      error?: unknown;
      result?: unknown;
      relayed?: ActionLogBundle;
    },
  ): void => {
    if (launch.ended) return;
    launch.ended = true;
    if (!options?.recordAction) return;
    const { config, args, childWorkflowId, background, toolCallId } = launch;
    const error =
      outcome.error === undefined
        ? undefined
        : outcome.error instanceof Error
          ? outcome.error
          : new Error(String(outcome.error));
    options.recordAction(
      {
        kind: 'subagent.end',
        subagent: config.agentName,
        toolCallId,
        childWorkflowId,
        background,
        status: outcome.status,
        ...(outcome.childStatus !== undefined && {
          childStatus: outcome.childStatus,
        }),
        ...(outcome.exitReason !== undefined && {
          exitReason: outcome.exitReason,
        }),
        durationMs: Date.now() - launch.startedAtMs,
        ...(error && { error: error.message }),
        ...(outcome.relayed && {
          relayed: {
            entries: outcome.relayed.entries.length,
            dropped: outcome.relayed.dropped,
          },
        }),
        ...(launch.turn !== undefined && { turn: launch.turn }),
      },
      {
        kind: 'subagent.end',
        args,
        ...(outcome.result !== undefined && { result: outcome.result }),
        ...(error && { error }),
      },
      config.actionLog,
    );
  };

  /**
   * Moves the parent-owned resources of a background child that is about to be
   * cancelled onto the destroy lists the session drains on its way out.
   *
   * `settleChild` normally registers them, and a cancelled child never gets
   * there — it rejects into `failChild`, which only releases creator state.
   * An `*-until-parent-close` sandbox or a kept browser would then be
   * stranded: the child leaves those alive by definition of the shutdown
   * mode, and the parent never learned it owned them. What the child
   * signalled is all there is to go on; one cancelled before it signalled
   * leaves nothing the parent could act on.
   */
  const retainCancelledChildResources = ({
    launch,
    sandboxId,
    browserSessionId,
  }: {
    launch: ChildLaunch;
    sandboxId?: string;
    browserSessionId?: string;
  }): void => {
    const { config, childWorkflowId, isLazyCreator, browserKey } = launch;
    const shutdown = resolveSandboxShutdown(launch);

    // Same keys `settleChild` derives, so a child that settles after all (it
    // won the race with the cancellation) overwrites its own entry instead of
    // adding a second one for the same sandbox.
    if (
      sandboxId &&
      (shutdown === 'pause-until-parent-close' ||
        shutdown === 'keep-until-parent-close')
    ) {
      const isSharedSandbox =
        persistentSandboxes.get(config.agentName) === sandboxId;
      const key =
        isLazyCreator || isSharedSandbox
          ? `persistent:${config.agentName}`
          : childWorkflowId;
      pendingDestroys.set(key, { agentName: config.agentName, sandboxId });
    }

    if (
      browserSessionId &&
      resolveBrowserShutdown(launch) === 'keep-until-parent-close'
    ) {
      const key = browserKey ? `persistent:${browserKey}` : childWorkflowId;
      pendingBrowserDestroys.set(key, {
        agentName: config.agentName,
        browserSessionId,
      });
    }
  };

  /**
   * Runs a background child's completion hook. These fire detached from any
   * tool call, so unlike the router's hooks a throw here would surface as an
   * unhandled rejection and could leave the task unsettled.
   */
  const runCompletionHook = async (
    agentName: string,
    childWorkflowId: string,
    run: () => void | Promise<void>,
  ): Promise<void> => {
    try {
      await run();
    } catch (err) {
      log.warn('background subagent hook failed', {
        subagent: agentName,
        childWorkflowId,
        ...handledTemporalFailure('subagent.background_hook', err),
      });
    }
  };

  /**
   * Clears in-flight creator bookkeeping after a child failed.
   *
   * Always runs, so a failing subagent never strands concurrent callers
   * waiting on `condition(() => persistentSandboxes.has(...))` — those
   * predicates are only satisfied on the success path. When we were the
   * creator, the error is published too, so callers already waiting fail
   * with the same error instead of hanging or silently retrying.
   */
  const failChild = (launch: ChildLaunch, err: unknown): void => {
    const {
      config,
      childWorkflowId,
      browserKey,
      isLazyCreator,
      isSnapshotBaseCreator,
      isLazyBrowserCreator,
      cacheLeadKind,
    } = launch;
    if (cacheLeadKind !== undefined) {
      cacheLeadChildren.delete(childWorkflowId);
      cacheLead.ended(cacheLeadKind);
    }
    if (isLazyCreator) {
      persistentSandboxCreating.delete(config.agentName);
      persistentSandboxCreationError.set(config.agentName, err);
      lazyCreatorAgent.delete(childWorkflowId);
    }
    if (isSnapshotBaseCreator) {
      persistentBaseSnapshotCreating.delete(config.agentName);
      persistentBaseSnapshotCreationError.set(config.agentName, err);
      snapshotBaseCreatorAgent.delete(childWorkflowId);
    }
    if (isLazyBrowserCreator && browserKey) {
      persistentBrowserCreating.delete(browserKey);
      persistentBrowserCreationError.set(browserKey, err);
      browserLazyCreatorKey.delete(childWorkflowId);
    }
    recordSubagentEnd(launch, {
      status: isCancellation(err) ? 'cancelled' : 'failed',
      error: err,
    });
  };

  /**
   * Applies a returned child's bookkeeping and shapes the tool response.
   * Shared by the foreground path and the background continuation.
   */
  const settleChild = (
    launch: ChildLaunch,
    childResult: SubagentFnResult<InferSubagentResult<T[number]> | null>,
  ): SubagentHandlerResponse<InferSubagentResult<T[number]> | null> => {
    const {
      config,
      args,
      childWorkflowId,
      allowsContinuation,
      sandboxCfg,
      browserKey,
      continuedBrowserSessionId,
      isLazyCreator,
      isSnapshotBaseCreator,
      isLazyBrowserCreator,
    } = launch;

    const effectiveShutdown = resolveSandboxShutdown(launch);
    const effectiveBrowserShutdown = resolveBrowserShutdown(launch);

    if (launch.cacheLeadKind !== undefined) {
      // A child that answered used the cache until just now. One that
      // returned without a model response wrote nothing others could read.
      const responded = cacheLeadChildren.get(childWorkflowId)?.responded;
      cacheLeadChildren.delete(childWorkflowId);
      if (responded) cacheLead.warmed(launch.cacheLeadKind);
      else cacheLead.ended(launch.cacheLeadKind);
    }

    log.info('subagent returned', {
      subagent: config.agentName,
      childWorkflowId,
      ...(childResult.usage && { usage: childResult.usage }),
    });

    const {
      toolResponse,
      data,
      usage,
      threadId: childThreadId,
      sandboxId: childSandboxId,
      snapshot: childSnapshot,
      baseSnapshot: childBaseSnapshot,
      browserSessionId: childBrowserSessionId,
      metadata,
      stateUpdate,
      status: reportedChildStatus,
      exitReason,
      actionLog: childActionLog,
    } = childResult;
    // A child cannot remain RUNNING after its workflow has returned.
    const childStatus =
      reportedChildStatus === 'RUNNING' ? 'FAILED' : reportedChildStatus;

    // An on-complete child's entries go in ahead of its own `subagent.end`,
    // so the log reads in the order things happened.
    if (childActionLog) {
      options?.appendAction?.(childActionLog.entries, childActionLog.dropped);
    }
    recordSubagentEnd(launch, {
      status:
        childStatus === 'CANCELLED'
          ? 'cancelled'
          : childStatus === 'FAILED'
            ? 'failed'
            : 'completed',
      ...(childStatus !== undefined && { childStatus }),
      ...(exitReason !== undefined && { exitReason }),
      result: data,
      ...(childActionLog && { relayed: childActionLog }),
    });

    // Registration-site derivation, mirroring `ToolWithHandler.stateUpdate`
    // — maps the child's raw result into the *parent's* custom-state shape,
    // which a subagent's own `resultSchema` often can't express (it's
    // shared with the child's own workflow body). Shallow-merged over the
    // child's own `stateUpdate` so a child-reported key (e.g. a discovered
    // queue) and a parent-derived key (e.g. values extracted from the
    // child's result) both land from the same call.
    const derivedStateUpdate = config.stateUpdate?.({
      args,
      result: data as InferSubagentResult<T[number]>,
      ...(metadata && { metadata }),
    });
    const mergedStateUpdate =
      stateUpdate || derivedStateUpdate
        ? { ...stateUpdate, ...derivedStateUpdate }
        : undefined;

    if (childSandboxId) {
      if (
        sandboxCfg.source === 'own' &&
        sandboxCfg.init === 'once' &&
        sandboxCfg.continuation !== 'snapshot' &&
        !persistentSandboxes.has(config.agentName)
      ) {
        // Fallback: signal may have already set this via childSandboxReadySignal
        persistentSandboxes.set(config.agentName, childSandboxId);
      } else if (
        allowsContinuation &&
        childThreadId &&
        sandboxCfg.source === 'own' &&
        sandboxCfg.continuation !== 'snapshot'
      ) {
        threadSandboxes.set(childThreadId, childSandboxId);
      }
    }

    // Track sandboxes that must be destroyed by the parent at shutdown.
    //
    // An `init: "once"` agent hands the same sandbox back on every call, so
    // keying by `childWorkflowId` would enter it once per invocation and
    // destroy it that many times at shutdown. Key it by the shared
    // `persistent:` slot whenever the child returned the sandbox this agent
    // reuses — not just on the creator's call — so the map holds one entry.
    if (
      childSandboxId &&
      (effectiveShutdown === 'pause-until-parent-close' ||
        effectiveShutdown === 'keep-until-parent-close')
    ) {
      const isSharedSandbox =
        persistentSandboxes.get(config.agentName) === childSandboxId;
      const key =
        isLazyCreator || isSharedSandbox
          ? `persistent:${config.agentName}`
          : childWorkflowId;
      pendingDestroys.set(key, {
        agentName: config.agentName,
        sandboxId: childSandboxId,
      });
    }

    // Store snapshots for future snapshot-driven continuation and final sweep.
    // Tag each with `agentName` so `cleanupSubagentSnapshots` knows which
    // sandbox ops to call for deletion.
    if (sandboxCfg.source === 'own' && sandboxCfg.continuation === 'snapshot') {
      if (childSnapshot && childThreadId) {
        threadSnapshots.set(childThreadId, {
          agentName: config.agentName,
          snapshot: childSnapshot,
        });
      }
      if (
        isSnapshotBaseCreator &&
        childBaseSnapshot &&
        !persistentBaseSnapshot.has(config.agentName)
      ) {
        persistentBaseSnapshot.set(config.agentName, childBaseSnapshot);
      }
    }

    if (
      childBrowserSessionId &&
      browserKey &&
      // A child that came back on a different session replaced one the
      // provider had reclaimed. One that came back on the session it was
      // given must not undo a replacement an overlapping child recorded.
      (!persistentBrowsers.has(browserKey) ||
        childBrowserSessionId !== continuedBrowserSessionId)
    ) {
      persistentBrowsers.set(browserKey, childBrowserSessionId);
    }

    // Track browser sessions that must be destroyed by the parent at
    // shutdown. Only `once-per-key` sessions can end up here — `per-call`
    // sessions always resolve to `"destroy"` unless the caller explicitly
    // opts into `"keep"`, which intentionally has no parent-side tracking
    // (the caller owns cleanup for that case, same as sandboxes).
    if (
      childBrowserSessionId &&
      effectiveBrowserShutdown === 'keep-until-parent-close'
    ) {
      const key = browserKey ? `persistent:${browserKey}` : childWorkflowId;
      pendingBrowserDestroys.set(key, {
        agentName: config.agentName,
        browserSessionId: childBrowserSessionId,
      });
    }

    if (isLazyCreator) {
      persistentSandboxCreating.delete(config.agentName);
      persistentSandboxCreationError.delete(config.agentName);
      lazyCreatorAgent.delete(childWorkflowId);
    }
    if (isSnapshotBaseCreator) {
      persistentBaseSnapshotCreating.delete(config.agentName);
      persistentBaseSnapshotCreationError.delete(config.agentName);
      snapshotBaseCreatorAgent.delete(childWorkflowId);
    }
    if (isLazyBrowserCreator && browserKey) {
      persistentBrowserCreating.delete(browserKey);
      persistentBrowserCreationError.delete(browserKey);
      browserLazyCreatorKey.delete(childWorkflowId);
    }

    const outcome = {
      ...(childStatus !== undefined && { status: childStatus }),
      ...(exitReason !== undefined && { exitReason }),
      ...(childThreadId !== undefined && { threadId: childThreadId }),
    };

    const shapeToolResponse = (content: JsonValue): JsonValue => {
      let response = content;
      if (childStatus === 'FAILED' || childStatus === 'CANCELLED') {
        const text =
          typeof content === 'string' ? content : JSON.stringify(content);
        response = `[${config.agentName} status: ${childStatus}${exitReason ? `; exit reason: ${exitReason}` : ''}]\n\n${text}`;
      }
      if (allowsContinuation && childThreadId) {
        const text =
          typeof response === 'string' ? response : JSON.stringify(response);
        response = `${text}\n\n[${config.agentName} Thread ID: ${childThreadId}]`;
      }
      return response;
    };

    if (!toolResponse) {
      return {
        ...outcome,
        toolResponse: shapeToolResponse(
          'Subagent workflow returned no response',
        ),
        data: null,
        ...(usage && { usage }),
        ...(childSandboxId && { sandboxId: childSandboxId }),
        ...(childBrowserSessionId && {
          browserSessionId: childBrowserSessionId,
        }),
        ...(metadata && { metadata }),
        ...(mergedStateUpdate && { stateUpdate: mergedStateUpdate }),
      };
    }

    const validated = (
      config.resultSchema ? config.resultSchema.safeParse(data) : null
    ) as z.ZodSafeParseResult<InferSubagentResult<T[number]>> | null;

    if (validated && !validated.success) {
      return {
        ...outcome,
        toolResponse: shapeToolResponse(
          `Subagent workflow returned invalid data: ${validated.error.message}`,
        ),
        data: null,
        ...(usage && { usage }),
        ...(childSandboxId && { sandboxId: childSandboxId }),
        ...(childBrowserSessionId && {
          browserSessionId: childBrowserSessionId,
        }),
        ...(metadata && { metadata }),
        ...(mergedStateUpdate && { stateUpdate: mergedStateUpdate }),
      };
    }

    return {
      ...outcome,
      toolResponse: shapeToolResponse(toolResponse),
      data: validated
        ? validated.data
        : (data as InferSubagentResult<T[number]> | null),
      ...(usage && { usage }),
      ...(childSandboxId && { sandboxId: childSandboxId }),
      ...(childBrowserSessionId && { browserSessionId: childBrowserSessionId }),
      ...(metadata && { metadata }),
      ...(mergedStateUpdate && { stateUpdate: mergedStateUpdate }),
    };
  };

  const launchSubagent = async (
    args: SubagentArgs,
    context: RouterContext,
    cacheLeadKind?: string,
  ): Promise<ToolHandlerResponse<InferSubagentResult<T[number]> | null>> => {
    const config = subagents.find((s) => s.agentName === args.subagent);

    if (!config) {
      throw new Error(
        `Unknown subagent: ${args.subagent}. Available: ${subagents.map((s) => s.agentName).join(', ')}`,
      );
    }

    // Agent-specific extras arrive as top-level arg keys. Re-validate
    // against the owning schema (the tool schema's parse-time refinement
    // already enforced it) and forward as one object.
    const params = config.paramsSchema
      ? config.paramsSchema.parse(
          Object.fromEntries(
            Object.keys(config.paramsSchema.shape).map((key) => [
              key,
              args[key],
            ]),
          ),
        )
      : undefined;

    const childWorkflowId = `${args.subagent}-${getShortId()}`;

    const { sandboxId: parentSandboxId } = context;
    const sandboxCfg = resolveSandboxConfig(config.sandbox);

    if (
      sandboxCfg.source !== 'none' &&
      !agentDestroyOps.has(config.agentName)
    ) {
      throw toApplicationDefect(
        new Error(
          `Subagent "${config.agentName}" uses a sandbox but no \`sandbox.proxy\` is configured on its SubagentConfig`,
        ),
      );
    }

    if (sandboxCfg.source === 'inherit' && !parentSandboxId) {
      throw new Error(
        `Subagent "${config.agentName}" is configured with sandbox: "inherit" but the parent has no sandbox`,
      );
    }

    // Narrow once: everything below only cares whether this subagent brings its
    // own browser session, and `'none'`/absent are the same answer.
    const browserCfg =
      config.browser && config.browser !== 'none' ? config.browser : undefined;
    if (browserCfg && !agentBrowserDestroyOps.has(config.agentName)) {
      throw toApplicationDefect(
        new Error(
          `Subagent "${config.agentName}" uses a browser session but no \`browser.proxy\` is configured on its SubagentConfig`,
        ),
      );
    }
    if (
      browserCfg &&
      (browserCfg.init ?? 'per-call') === 'once-per-key' &&
      !browserCfg.key
    ) {
      throw toApplicationDefect(
        new Error(
          `Subagent "${config.agentName}" browser config has init: "once-per-key" but no \`key\` resolver`,
        ),
      );
    }

    const threadMode = config.thread ?? 'new';
    const allowsContinuation = threadMode !== 'new';
    // The parent agent's tool call wins. When `threadId` is omitted,
    // `newThreadSource` decides what to fall back to: `"new"` (default)
    // starts fresh, `"from-parent"` continues/forks the parent's own
    // thread via `context.threadId`. Both paths still require
    // `thread: "fork" | "continue"` — `thread: "new"` always starts
    // fresh regardless of the source.
    const newThreadSource = config.newThreadSource ?? 'new';
    const usingParentFallback =
      allowsContinuation && !args.threadId && newThreadSource === 'from-parent';
    const continuationThreadId = !allowsContinuation
      ? undefined
      : (args.threadId ?? (usingParentFallback ? context.threadId : undefined));

    // --- Build thread init ---
    let thread: ThreadInit | undefined;
    if (continuationThreadId) {
      if (threadMode === 'fork') {
        // When falling back to the parent's thread for a fork, the
        // parent is mid-tool-call: its assistant message containing the
        // subagent's tool_use has already been persisted, but its
        // matching tool_result hasn't. Forking verbatim would leave an
        // orphan tool_use at the tail of the child thread, which most
        // model APIs reject on the very next call. Have the child's
        // session truncate that assistant message (and anything after)
        // immediately after the fork so the first model call sees a
        // well-formed history.
        thread = {
          mode: 'fork',
          threadId: continuationThreadId,
          ...(usingParentFallback && context.assistantMessageId
            ? {
                truncateAfterFork: {
                  fromMessageId: context.assistantMessageId,
                },
              }
            : {}),
        };
      } else {
        thread = {
          mode: 'continue',
          threadId: continuationThreadId,
        };
      }
    }

    // --- Build sandbox init ---
    let sandbox: SandboxInit | undefined;
    let sandboxShutdownOverride: SubagentSandboxShutdown | undefined;
    let isLazyCreator = false;
    let isSnapshotBaseCreator = false;

    if (sandboxCfg.source === 'inherit' && parentSandboxId) {
      if (sandboxCfg.continuation === 'fork') {
        sandbox = { mode: 'fork', sandboxId: parentSandboxId };
      } else if (sandboxCfg.continuation === 'snapshot') {
        throw new Error(
          `Subagent "${config.agentName}" has sandbox source "inherit" with continuation "snapshot" — snapshot continuation is only supported for source "own"`,
        );
      } else {
        sandbox = { mode: 'inherit', sandboxId: parentSandboxId };
      }
    } else if (
      sandboxCfg.source === 'own' &&
      sandboxCfg.continuation === 'snapshot'
    ) {
      // Snapshot-driven continuation: each call boots a fresh sandbox from a
      // stored snapshot (per-thread, or a per-agent base for new threads with
      // init: "once"). The session destroys its sandbox inline on exit;
      // stored snapshot IDs are cleaned up by the parent at shutdown.
      const isLazy = sandboxCfg.init === 'once';

      let baseSnap: SandboxSnapshot | undefined;
      if (continuationThreadId) {
        baseSnap = threadSnapshots.get(continuationThreadId)?.snapshot;
      }

      if (!baseSnap && isLazy) {
        baseSnap = persistentBaseSnapshot.get(config.agentName);
        if (!baseSnap) {
          if (persistentBaseSnapshotCreating.has(config.agentName)) {
            await condition(
              () =>
                persistentBaseSnapshot.has(config.agentName) ||
                persistentBaseSnapshotCreationError.has(config.agentName) ||
                !persistentBaseSnapshotCreating.has(config.agentName),
            );
            const creatorErr = persistentBaseSnapshotCreationError.get(
              config.agentName,
            );
            if (creatorErr !== undefined) {
              throw creatorErr;
            }
            baseSnap = persistentBaseSnapshot.get(config.agentName);
            if (!baseSnap) {
              persistentBaseSnapshotCreating.add(config.agentName);
              isSnapshotBaseCreator = true;
            }
          } else {
            persistentBaseSnapshotCreating.add(config.agentName);
            isSnapshotBaseCreator = true;
          }
        }
      }

      if (baseSnap) {
        sandbox = { mode: 'from-snapshot', snapshot: baseSnap };
      }
    } else if (sandboxCfg.source === 'own') {
      const isLazy = sandboxCfg.init === 'once';

      let baseSandboxId: string | undefined;
      if (isLazy) {
        baseSandboxId = persistentSandboxes.get(config.agentName);
        if (!baseSandboxId) {
          if (persistentSandboxCreating.has(config.agentName)) {
            // Another call is already creating — wait for it to finish.
            // Also break out if the creator failed, so we can either fail
            // fast with the same error or (if no one has re-claimed the
            // creator role yet) take over ourselves.
            await condition(
              () =>
                persistentSandboxes.has(config.agentName) ||
                persistentSandboxCreationError.has(config.agentName) ||
                !persistentSandboxCreating.has(config.agentName),
            );
            const creatorErr = persistentSandboxCreationError.get(
              config.agentName,
            );
            if (creatorErr !== undefined) {
              throw creatorErr;
            }
            baseSandboxId = persistentSandboxes.get(config.agentName);
            if (!baseSandboxId) {
              persistentSandboxCreating.add(config.agentName);
              isLazyCreator = true;
            }
          } else {
            // We're the first concurrent caller — claim the creator role
            persistentSandboxCreating.add(config.agentName);
            isLazyCreator = true;
          }
        }
      } else if (continuationThreadId) {
        baseSandboxId = threadSandboxes.get(continuationThreadId);
      }

      if (baseSandboxId) {
        sandbox = {
          mode: sandboxCfg.continuation === 'continue' ? 'continue' : 'fork',
          sandboxId: baseSandboxId,
        };
      }
    }

    // Resolve the lifecycle decision (auto-inject pause/snapshot, etc.)
    // through the SSOT — same table the type-level `SubagentRequiredCaps`
    // reads. Adding a new branch here means changing both. The matrix
    // in `src/lib/sandbox/capability-types.test.ts` enforces the
    // type-level / runtime agreement.
    {
      const lifecycle = resolveSubagentLifecycle(sandboxCfg, isLazyCreator);
      sandboxShutdownOverride = lifecycle.shutdownOverride;
    }

    // --- Build browser init ---
    // No SSOT/capability-matrix needed here (unlike sandboxes): browser
    // providers only ever create/destroy, so the only auto-injection rule
    // is "once-per-key must survive the child's own exit", handled
    // directly below.
    let browser: BrowserInit | undefined;
    let browserShutdownOverride: SubagentBrowserShutdown | undefined;
    let isLazyBrowserCreator = false;
    let browserKey: string | undefined;

    if (browserCfg) {
      const browserInitMode = browserCfg.init ?? 'per-call';
      const resolvedBrowserKey =
        browserInitMode === 'once-per-key' ? browserCfg.key?.(args) : undefined;

      if (
        browserInitMode === 'once-per-key' &&
        resolvedBrowserKey !== undefined
      ) {
        browserKey = `${config.agentName}:${resolvedBrowserKey}`;
        const key = browserKey;
        let baseBrowserSessionId = persistentBrowsers.get(key);
        if (!baseBrowserSessionId) {
          if (persistentBrowserCreating.has(key)) {
            // Another call is already creating — wait for it, mirroring
            // the sandbox lazy-creator wait/takeover dance above.
            await condition(
              () =>
                persistentBrowsers.has(key) ||
                persistentBrowserCreationError.has(key) ||
                !persistentBrowserCreating.has(key),
            );
            const creatorErr = persistentBrowserCreationError.get(key);
            if (creatorErr !== undefined) {
              throw creatorErr;
            }
            baseBrowserSessionId = persistentBrowsers.get(key);
            if (!baseBrowserSessionId) {
              persistentBrowserCreating.add(key);
              isLazyBrowserCreator = true;
            }
          } else {
            persistentBrowserCreating.add(key);
            isLazyBrowserCreator = true;
          }
        }

        if (baseBrowserSessionId) {
          browser = {
            mode: 'continue',
            browserSessionId: baseBrowserSessionId,
          };
        }

        // Auto-inject a surviving shutdown unless the caller already
        // specified one — the session must never destroy a browser the
        // parent expects to hand to the next call with this key.
        browserShutdownOverride = isSurvivalBrowserShutdown(browserCfg.shutdown)
          ? browserCfg.shutdown
          : 'keep-until-parent-close';
      } else {
        browserShutdownOverride = browserCfg.shutdown;
      }
    }

    // A parent that does not record has nowhere to put what a child relays,
    // so it asks for none — and the key is omitted entirely, which keeps
    // such a parent's child input identical to older code.
    const parentPath = options?.getAgentPath?.();
    const relayMode =
      parentPath === undefined
        ? 'none'
        : resolveSubagentRelayMode(config.actionLog);

    const workflowInput: SubagentWorkflowInput = {
      ...(thread && { thread }),
      ...(sandbox && { sandbox }),
      ...(browser && { browser }),
      ...(params && { params }),
      ...((relayMode !== 'none' || parentPath !== undefined) && {
        actionLog: { mode: relayMode, parentPath: parentPath ?? [] },
      }),
      // Keyed by the *target* agent's own name, not the caller's — depth is
      // "how many times has this specific agent appeared in its own fork
      // chain", so hopping through an unrelated subagent must never count
      // against a different self-forking agent's `maxDepth`.
      forkDepths: {
        ...context.forkDepths,
        [config.agentName]: (context.forkDepths?.[config.agentName] ?? 0) + 1,
      },
      sandboxShutdown:
        sandboxShutdownOverride ?? sandboxCfg.shutdown ?? undefined,
      // Only ever set when this subagent brings its own browser: the block
      // above assigns the override in both of its branches.
      ...(browserShutdownOverride && {
        browserShutdown: browserShutdownOverride,
      }),
      ...(cacheLeadKind !== undefined && { promptCacheLead: true as const }),
    };

    const resolvedContext =
      config.context === undefined
        ? undefined
        : typeof config.context === 'function'
          ? config.context(args)
          : config.context;

    // Resolve search attributes for the child. By default the parent's
    // attributes (read fresh, since they can change over the parent's
    // lifetime) form the base, then `workflowOptions.searchAttributes` and
    // finally `config.searchAttributes` are merged on top (increasing
    // precedence). Inheritance can be disabled via `inheritSearchAttributes`.
    const inheritSearchAttributes = config.inheritSearchAttributes ?? true;
    const mergedSearchAttributes: SearchAttributes = {
      ...(inheritSearchAttributes ? workflowInfo().searchAttributes : {}),
      ...(config.workflowOptions?.searchAttributes ?? {}),
      ...(config.searchAttributes ?? {}),
    };

    const childOpts = {
      // Apply a bounded run timeout by default so a child workflow that
      // fails to initialize or otherwise never reaches a terminal state
      // cannot hang the parent's named-tool call forever. Callers can
      // raise, lower, or disable it via `workflowOptions.workflowRunTimeout`.
      workflowRunTimeout: DEFAULT_SUBAGENT_WORKFLOW_RUN_TIMEOUT,
      ...(config.workflowOptions ?? {}),
      ...(Object.keys(mergedSearchAttributes).length > 0
        ? { searchAttributes: mergedSearchAttributes }
        : {}),
      workflowId: childWorkflowId,
      args:
        resolvedContext === undefined
          ? ([args.prompt, workflowInput] as const)
          : ([args.prompt, workflowInput, resolvedContext] as const),
      taskQueue: config.taskQueue ?? parentTaskQueue,
    };

    if (isLazyCreator) {
      lazyCreatorAgent.set(childWorkflowId, config.agentName);
    }
    if (isSnapshotBaseCreator) {
      snapshotBaseCreatorAgent.set(childWorkflowId, config.agentName);
    }
    if (isLazyBrowserCreator && browserKey) {
      browserLazyCreatorKey.set(childWorkflowId, browserKey);
    }
    if (cacheLeadKind !== undefined) {
      cacheLeadChildren.set(childWorkflowId, {
        kind: cacheLeadKind,
        responded: false,
      });
    }

    // The parent's `PersistedThreadState` slice (`tasks` + custom
    // state) only lands in storage in the session's `finally`. When
    // the child reads from the parent's thread (`from-parent`
    // fallback or an explicit args.threadId pointing at the parent),
    // that `loadThreadState` would otherwise see the prior session's
    // snapshot. Flush the live slice now via the session-supplied
    // callback so the child sees the parent's current state.
    if (
      continuationThreadId &&
      continuationThreadId === context.threadId &&
      context.persistThreadState
    ) {
      try {
        await context.persistThreadState();
      } catch (err) {
        log.warn('failed to persist parent thread state for subagent', {
          subagent: config.agentName,
          childWorkflowId,
          ...handledTemporalFailure('subagent.parent_state_flush', err),
        });
      }
    }

    // `toolCallId` is what ties this line — and the child it names — to that
    // call's own outcome. `assistantMessageId` is the per-turn id: lines
    // sharing one were dispatched by the same turn.
    log.info('subagent spawned', {
      subagent: config.agentName,
      childWorkflowId,
      toolCallId: context.toolCallId,
      ...(context.assistantMessageId && {
        assistantMessageId: context.assistantMessageId,
      }),
      threadMode,
      sandboxSource: sandboxCfg.source,
    });

    // Always clear in-flight creator bookkeeping, even if `executeChild`
    // throws. Otherwise a failing subagent would strand other concurrent
    // callers waiting on `condition(() => persistentSandboxes.has(...))` /
    // `persistentBaseSnapshot.has(...)` forever, because those conditions are
    // only ever satisfied on the success path below. When we were the
    // creator, also publish the error so any already-waiting concurrent
    // callers fail with the same error instead of silently retrying or
    // hanging.
    const launch: ChildLaunch = {
      config,
      args,
      childWorkflowId,
      allowsContinuation,
      sandboxCfg,
      ...(sandboxShutdownOverride !== undefined && { sandboxShutdownOverride }),
      ...(browserShutdownOverride !== undefined && { browserShutdownOverride }),
      ...(browserKey !== undefined && { browserKey }),
      ...(browser?.mode === 'continue' && {
        continuedBrowserSessionId: browser.browserSessionId,
      }),
      isLazyCreator,
      isSnapshotBaseCreator,
      isLazyBrowserCreator,
      background: args.background === true,
      startedAtMs: Date.now(),
      relayMode,
      toolCallId: context.toolCallId,
      ...(context.turn !== undefined && { turn: context.turn }),
      ...(cacheLeadKind !== undefined && { cacheLeadKind }),
      ended: false,
    };
    recordSubagentStart(launch);

    if (args.background === true) {
      // Creator flags for a shared sandbox, snapshot or browser were claimed
      // before we got here, so every exit from the launch has to release them
      // — a waiter parked on a creator condition would otherwise never wake.
      let handle: Awaited<ReturnType<typeof startChild>>;
      const { startedAtMs } = launch;
      // Recorded before the start resolves: the child signals its sandbox as
      // soon as it has one, and a signal arriving first would find no record
      // to attach the id to.
      runningBackgroundChildren.set(childWorkflowId, { launch });
      try {
        // Two writers on one message list: the parent keeps taking turns while
        // the child appends. Forking is fine — the child gets its own copy.
        if (
          threadMode === 'continue' &&
          continuationThreadId === context.threadId
        ) {
          throw new Error(
            `Subagent "${config.agentName}" continues the parent's own thread and cannot be launched in the background — the parent keeps writing to that thread while the subagent runs. Launch it in the foreground, or configure it with thread: "fork".`,
          );
        }

        handle = await backgroundScope.run(() =>
          startChild(
            config.workflow as unknown as SubagentWorkflow<z.ZodType, false>,
            childOpts,
          ),
        );
      } catch (err) {
        runningBackgroundChildren.delete(childWorkflowId);
        failChild(launch, err);
        throw err;
      }

      backgroundSubagents.register({
        taskId: childWorkflowId,
        agentName: config.agentName,
        childWorkflowId,
        description: args.description,
        startedAt: new Date(startedAtMs).toISOString(),
        status: 'running',
      });

      // Completion hooks take the launching turn, not whatever turn is
      // current when the child finishes.
      const launchTurn = context.turn ?? 0;

      void handle
        .result()
        .then(
          async (raw) => {
            runningBackgroundChildren.delete(childWorkflowId);
            const response = settleChild(
              launch,
              raw as SubagentFnResult<InferSubagentResult<T[number]> | null>,
            );
            if (response.usage) options?.reportUsage?.(response.usage);
            if (response.stateUpdate) {
              options?.applyStateUpdate?.(response.stateUpdate);
            }
            if (config.refreshFileTree) await options?.refreshFileTree?.();
            if (config.notifyFileChanges) options?.notifyFileChanges?.();
            await runCompletionHook(config.agentName, childWorkflowId, () =>
              config.hooks?.onPostExecutionSuccess?.({
                args,
                result: response.data,
                threadId: context.threadId,
                turn: launchTurn,
                durationMs: Date.now() - startedAtMs,
                ...(response.metadata && { metadata: response.metadata }),
              }),
            );
            backgroundSubagents.settle(childWorkflowId, {
              kind:
                response.status === 'FAILED' || response.status === 'CANCELLED'
                  ? 'failed'
                  : 'completed',
              toolResponse: response.toolResponse as JsonValue,
              data: response.data,
              ...(response.metadata && { metadata: response.metadata }),
              ...(response.status && { agentStatus: response.status }),
              ...(response.exitReason && { exitReason: response.exitReason }),
            });
          },
          async (err: unknown) => {
            runningBackgroundChildren.delete(childWorkflowId);
            failChild(launch, err);
            log.warn('background subagent failed', {
              subagent: config.agentName,
              childWorkflowId,
              ...handledTemporalFailure('subagent.background_child', err),
            });
            const error = err instanceof Error ? err : new Error(String(err));
            let fallbackContent: JsonValue | undefined;
            // A child that failed part-way may still have written files.
            if (config.refreshFileTree) await options?.refreshFileTree?.();
            if (config.notifyFileChanges) options?.notifyFileChanges?.();
            await runCompletionHook(
              config.agentName,
              childWorkflowId,
              async () => {
                const recovery = await config.hooks?.onExecutionFailure?.({
                  args,
                  error,
                  threadId: context.threadId,
                  turn: launchTurn,
                });
                if (recovery?.fallbackContent !== undefined) {
                  fallbackContent = recovery.fallbackContent as JsonValue;
                }
              },
            );
            backgroundSubagents.settle(childWorkflowId, {
              kind: 'failed',
              error,
              ...(fallbackContent !== undefined && { fallbackContent }),
            });
          },
        )
        .catch((err: unknown) => {
          // A throw in the continuation itself would leave the task pending
          // forever and hang the session-end wait.
          log.error('background subagent continuation failed', {
            subagent: config.agentName,
            childWorkflowId,
            ...handledTemporalFailure('subagent.background_continuation', err),
          });
          recordSubagentEnd(launch, { status: 'failed', error: err });
          backgroundSubagents.settle(childWorkflowId, {
            kind: 'failed',
            error: err instanceof Error ? err : new Error(String(err)),
          });
        });

      return {
        toolResponse: `Launched ${config.agentName} in the background as task ${childWorkflowId}. Its result will arrive as a notification when it finishes, or call ${SUBAGENT_WAIT_TOOL_NAME} with taskIds ["${childWorkflowId}"] to wait for it.`,
        data: null,
        metadata: {
          background: true,
          taskId: childWorkflowId,
          childWorkflowId,
        },
      };
    }

    let childResult: SubagentFnResult<InferSubagentResult<T[number]> | null>;
    try {
      childResult = (await executeChild(
        // Config stores the workflow as required-prompt (`string`); optional-
        // prompt agents pass `undefined`. Cast through unknown because the
        // two prompt generics do not overlap.
        config.workflow as unknown as SubagentWorkflow<z.ZodType, false>,
        childOpts,
      )) as SubagentFnResult<InferSubagentResult<T[number]> | null>;
    } catch (err) {
      failChild(launch, err);
      throw err;
    }

    return settleChild(launch, childResult);
  };

  const handler = async (
    args: SubagentArgs,
    context: RouterContext,
  ): Promise<ToolHandlerResponse<InferSubagentResult<T[number]> | null>> => {
    const config = subagents.find((s) => s.agentName === args.subagent);
    const cacheLeadKind = config && cacheLeadKindOf(config, args);
    if (cacheLeadKind === undefined) return launchSubagent(args, context);

    await cacheLead.enter(cacheLeadKind);
    if (options?.isStopped?.()) {
      cacheLead.ended(cacheLeadKind);
      return {
        toolResponse: SUBAGENT_NOT_STARTED_REASON,
        data: null,
        skipped: { reason: SUBAGENT_NOT_STARTED_REASON },
      };
    }
    try {
      return await launchSubagent(args, context, cacheLeadKind);
    } catch (err) {
      // A launch that failed before its child started reaches no `failChild`.
      cacheLead.ended(cacheLeadKind);
      throw err;
    }
  };

  const destroySubagentSandboxes = async (): Promise<void> => {
    const entries = [...pendingDestroys.values()];
    pendingDestroys.clear();
    await Promise.all(
      entries.map(async ({ agentName, sandboxId }) => {
        const ops = agentDestroyOps.get(agentName);
        if (!ops) {
          log.warn(
            'Skipping sandbox destroy — no sandbox.proxy registered for agent',
            { agentName, sandboxId },
          );
          return;
        }
        try {
          await ops.destroySandbox(sandboxId);
        } catch (err) {
          log.warn('Failed to destroy subagent sandbox', {
            agentName,
            sandboxId,
            ...handledTemporalFailure('subagent.sandbox_destroy', err),
          });
        }
      }),
    );
  };

  const destroySubagentBrowsers = async (): Promise<void> => {
    const entries = [...pendingBrowserDestroys.values()];
    pendingBrowserDestroys.clear();
    persistentBrowsers.clear();
    await Promise.all(
      entries.map(async ({ agentName, browserSessionId }) => {
        const ops = agentBrowserDestroyOps.get(agentName);
        if (!ops) {
          log.warn(
            'Skipping browser session destroy — no browser.proxy registered for agent',
            { agentName, browserSessionId },
          );
          return;
        }
        try {
          await ops.destroyBrowser(browserSessionId);
        } catch (err) {
          log.warn('Failed to destroy subagent browser session', {
            agentName,
            browserSessionId,
            ...handledTemporalFailure('subagent.browser_destroy', err),
          });
        } finally {
          // The child that reported this session has already exited (this
          // only runs for `keep-until-parent-close` sessions), so it can no
          // longer report the closure itself — emit a final `closed` entry
          // on its behalf from the last state the parent observed.
          const lastEntry = lastBrowserSessionEntry.get(browserSessionId);
          if (lastEntry) {
            options?.reportBrowserSession?.({
              ...lastEntry,
              status: 'closed',
              currentAction: null,
            });
            lastBrowserSessionEntry.delete(browserSessionId);
          }
        }
      }),
    );
  };

  const cleanupSubagentSnapshots = async (): Promise<void> => {
    const tagged: { agentName: string; snapshot: SandboxSnapshot }[] = [];
    for (const entry of threadSnapshots.values()) tagged.push(entry);
    for (const [agentName, snapshot] of persistentBaseSnapshot.entries()) {
      tagged.push({ agentName, snapshot });
    }
    threadSnapshots.clear();
    persistentBaseSnapshot.clear();

    await Promise.all(
      tagged.map(async ({ agentName, snapshot }) => {
        const ops = agentDeleteSnapshotOps.get(agentName);
        if (!ops) {
          log.warn(
            'Skipping snapshot delete — no sandbox.proxy registered for agent',
            { agentName },
          );
          return;
        }
        try {
          await ops.deleteSandboxSnapshot(snapshot);
        } catch (err) {
          log.warn('Failed to delete subagent snapshot', {
            agentName,
            ...handledTemporalFailure('subagent.snapshot_delete', err),
          });
        }
      }),
    );
  };

  return {
    handler,
    destroySubagentSandboxes,
    cleanupSubagentSnapshots,
    destroySubagentBrowsers,
    backgroundSubagents,
    cancelBackgroundSubagents: (): void => {
      // Claim what the doomed children created before killing them — a
      // cancelled child never reaches `settleChild`, and the session drains
      // the destroy lists right after this returns.
      for (const entry of runningBackgroundChildren.values()) {
        retainCancelledChildResources(entry);
      }
      runningBackgroundChildren.clear();
      backgroundScope.cancel();
    },
  };
}
