import type { ThreadMode } from '../lifecycle.ts';
import type { JsonValue } from '../state/types.ts';
import type { SubagentArgs } from '../subagent/tool.ts';
import type { AgentStatus, SessionExitReason, TokenUsage } from '../types.ts';

// ============================================================================
// Attribution
// ============================================================================

/**
 * Who recorded an entry. Stamped once, by the session that produced the
 * entry; a relayed entry keeps its origin attribution verbatim at every hop,
 * so a grandchild's entry read from the root still says which grandchild
 * wrote it.
 */
export interface ActionLogAgent {
  /** `SessionConfig.agentName` of the recording session. */
  name: string;
  /** Temporal workflow id of the recording session. */
  workflowId: string;
  /**
   * Workflow ids from the root agent down to and including `workflowId`.
   * `path.length - 1` is the nesting depth; `path.at(-2)` is the parent.
   * Workflow ids rather than names so forty parallel forks sharing one
   * `name` still tell apart — a `subagent.start` entry on the parent maps
   * each `childWorkflowId` back to its agent name.
   */
  path: string[];
}

// ============================================================================
// Entries
// ============================================================================

interface ActionLogEntryBase {
  /**
   * `${agent.workflowId}#${seq}`. Unique across the whole agent tree because
   * workflow ids are, and computed without the workflow PRNG so recording an
   * entry never shifts the ids of children started later (see the
   * determinism note on `createActionLogStore`).
   */
  id: string;
  /** Monotonic per recording agent; orders same-millisecond entries. */
  seq: number;
  /**
   * ISO 8601. Safe to compute with `new Date()` inside workflow code — the
   * Temporal TS SDK patches `Date` to stay replay-deterministic.
   */
  at: string;
  agent: ActionLogAgent;
  /** Turn the entry was recorded in; absent for entries outside the loop. */
  turn?: number;
  /**
   * Human label from a `describe` hook or `note()`. Zeitlich never derives
   * one from tool args or results: every viewer of the run can read the log,
   * so what goes in it is the consumer's call.
   */
  label?: string;
  /** Consumer-chosen structured payload from `describe` or `note()`. */
  data?: JsonValue;
}

export type ActionLogToolStatus =
  'completed' | 'failed' | 'skipped' | 'rewound' | 'cancelled';

export type ActionLogSubagentStatus = 'completed' | 'failed' | 'cancelled';

/** How a child's action log reaches its parent — see `SubagentActionLogConfig.relay`. */
export type ActionLogRelayMode = 'live' | 'on-complete' | 'none';

/**
 * One structured, append-only record of something the harness did. Paired
 * events (`tool.start`/`tool.end`, `subagent.start`/`subagent.end`) are two
 * entries linked by `toolCallId`, never one entry updated in place: relay and
 * on-complete bundles stay append-only, and an unmatched `*.start` is exactly
 * the "in progress" state a live view wants to show.
 */
export type ActionLogEntry =
  | (ActionLogEntryBase & {
      kind: 'session.start';
      threadMode: ThreadMode;
      /**
       * The thread this session writes to — the way from a finished run's
       * log to its messages. Absent on entries recorded before it was added.
       */
      threadId?: string;
    })
  | (ActionLogEntryBase & {
      kind: 'session.end';
      exitReason: SessionExitReason;
      turns: number;
      durationMs: number;
    })
  | (ActionLogEntryBase & { kind: 'human.message' })
  | (ActionLogEntryBase & { kind: 'turn.start'; turn: number })
  | (ActionLogEntryBase & {
      kind: 'turn.end';
      turn: number;
      /** `interrupted`: a message sent to interrupt cancelled its model call. */
      outcome: 'committed' | 'rewound' | 'interrupted';
      toolCallCount: number;
      durationMs: number;
      /** The model that served the turn, as `<provider>:<model>`. */
      model?: string;
      usage?: TokenUsage;
    })
  | (ActionLogEntryBase & {
      kind: 'tool.start';
      tool: string;
      toolCallId: string;
    })
  | (ActionLogEntryBase & {
      kind: 'tool.end';
      tool: string;
      toolCallId: string;
      /** id of the matching `tool.start`, when one was recorded. */
      startId?: string;
      status: ActionLogToolStatus;
      durationMs: number;
      /** `error.message` or the skip reason — never the tool's result. */
      error?: string;
    })
  | (ActionLogEntryBase & {
      kind: 'subagent.start';
      subagent: string;
      toolCallId: string;
      childWorkflowId: string;
      background: boolean;
      /** The model's own one-line description of the task, from the tool call. */
      description?: string;
      /** How the child was asked to share its log. */
      actionLog: ActionLogRelayMode;
    })
  | (ActionLogEntryBase & {
      kind: 'subagent.end';
      subagent: string;
      toolCallId: string;
      childWorkflowId: string;
      background: boolean;
      status: ActionLogSubagentStatus;
      /** The child's own reported status (a child may return `FAILED` on its normal path). */
      childStatus?: AgentStatus;
      exitReason?: SessionExitReason;
      durationMs: number;
      error?: string;
      /** Only for `on-complete` children: what their bundle contributed. */
      relayed?: { entries: number; dropped: number };
    })
  | (ActionLogEntryBase & { kind: 'note' });

export type ActionLogKind = ActionLogEntry['kind'];

/**
 * The kinds the harness records on its own. `note` is excluded: a note is
 * written explicitly through `stateManager.actionLog.note()` and is on
 * whenever the store is, so it is never something to switch.
 */
export type ActionLogLifecycleKind = Exclude<ActionLogKind, 'note'>;

export type ToolActionLogKind = 'tool.start' | 'tool.end';
export type SubagentActionLogKind = 'subagent.start' | 'subagent.end';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** An entry before the store stamps `id`, `seq`, `at` and `agent`. */
export type ActionLogDraft = DistributiveOmit<
  ActionLogEntry,
  'id' | 'seq' | 'at' | 'agent'
>;

// ============================================================================
// Describe hook
// ============================================================================

/**
 * What `describe` gets to look at beyond the draft itself. Args and results
 * are handed to the hook so it can pick viewer-safe context out of them; the
 * store never sees them.
 */
export type ActionLogDescribeContext =
  | {
      kind: 'tool.start';
      toolCall: { id: string; name: string; args: unknown };
    }
  | {
      kind: 'tool.end';
      toolCall: { id: string; name: string; args: unknown };
      status: ActionLogToolStatus;
      /** The handler's `data`, when it returned. */
      result?: unknown;
      error?: Error;
      metadata?: Record<string, unknown>;
    }
  | { kind: 'subagent.start'; args: SubagentArgs }
  | {
      kind: 'subagent.end';
      args: SubagentArgs;
      result?: unknown;
      error?: Error;
    }
  | { kind: 'human.message'; message: unknown }
  | { kind: 'session.start' | 'session.end' | 'turn.start' | 'turn.end' };

export interface ActionLogDescribeResult {
  /** Human-readable line for the entry. */
  label?: string;
  /** Record nothing for this event. */
  suppress?: boolean;
  /** Structured, JSON-serializable payload stored on the entry as `data`. */
  data?: JsonValue;
}

/**
 * Labels, annotates or suppresses an entry the harness is about to record.
 *
 * Runs synchronously inside workflow code before every tool call, so it has
 * to be pure and deterministic — no IO, no randomness, nothing that could
 * differ on replay. A throw is logged and treated as "no description"; it
 * never fails the run.
 */
export type ActionLogDescribe = (
  draft: ActionLogDraft,
  ctx: ActionLogDescribeContext,
) => ActionLogDescribeResult | undefined;

// ============================================================================
// Configuration
// ============================================================================

/**
 * The session's master switch. A session records nothing unless its config
 * carries this. `{}` turns the store on for `note()` and for entries relayed
 * from children, but records no harness event: each kind is switched on
 * either here (for every tool and subagent) or on the individual tool or
 * subagent definition.
 */
export interface ActionLogConfig {
  /**
   * Harness kinds recorded collectively — for every tool, subagent, turn and
   * session event. Absent means none; a tool or subagent can still turn its
   * own kinds on, and can opt out of these with `actionLog: false`.
   */
  kinds?: readonly ActionLogLifecycleKind[];
  /** Session-wide hook; runs after a tool's or subagent's own `describe`. */
  describe?: ActionLogDescribe;
  /** Bound on stored entries (oldest evicted first). Defaults to `DEFAULT_MAX_ACTION_LOG_ENTRIES`. */
  maxEntries?: number;
}

/**
 * Per-definition recording rules. `kinds` are unioned with the session's;
 * `describe` runs before the session's, so the definition closest to the
 * call labels it first and the session hook fills whatever it left blank.
 */
export interface ActionLogItemRules<
  K extends ActionLogLifecycleKind = ActionLogLifecycleKind,
> {
  kinds?: readonly K[];
  describe?: ActionLogDescribe;
}

/**
 * What a tool or subagent definition carries under `actionLog`. `false`
 * removes it from the session's collective kinds entirely.
 */
export type ActionLogItemConfig<
  K extends ActionLogLifecycleKind = ActionLogLifecycleKind,
> = false | ActionLogItemRules<K>;

export type ToolActionLogConfig = ActionLogItemConfig<ToolActionLogKind>;

/**
 * A subagent's recording rules plus how its own log reaches the parent.
 * `relay` defaults to `none`, and only matters once both sessions record:
 * a child that records nothing has nothing to share, and a parent that
 * records nothing has nowhere to put it.
 */
export type SubagentActionLogConfig =
  | false
  | (ActionLogItemRules<SubagentActionLogKind> & {
      relay?: ActionLogRelayMode;
    });

/**
 * Records a draft through the resolved `describe` chain and the store.
 * `item` is the tool's or subagent's own `actionLog`; session-level events
 * pass none. Returns the stored entry, or `undefined` when the kind is off
 * for this item, a hook suppressed it, or the log is off.
 */
export type ActionLogEmit = (
  draft: ActionLogDraft,
  ctx: ActionLogDescribeContext,
  item?: ActionLogItemConfig,
) => ActionLogEntry | undefined;

// ============================================================================
// Relay (child → parent)
// ============================================================================

/** One `actionLogAppend` signal from a child to its parent. */
export interface ActionLogRelayPayload {
  /** The sender's workflow id, so the parent can correlate with a launch. */
  childWorkflowId: string;
  /** In the order they were appended on the child, attribution untouched. */
  entries: ActionLogEntry[];
  /**
   * Entries the child evicted before sending. Only on the first batch an
   * `on-complete` child sends when it fails and cannot return its bundle.
   */
  dropped?: number;
}

/** A copy of a log: its entries and how many older ones were evicted. */
export interface ActionLogSnapshot {
  entries: ActionLogEntry[];
  dropped: number;
}

/** What an `on-complete` child hands back with its result. */
export type ActionLogBundle = ActionLogSnapshot;

/** Result of the `getActionLog` query. */
export type ActionLogPage = ActionLogSnapshot;

/**
 * A child's channel to its parent's action log, built by
 * `defineSubagentWorkflow` and subscribed to the child's store by
 * `createSession`. Bodies never call it.
 */
export interface ActionLogRelay {
  readonly mode: ActionLogRelayMode;
  /** The parent's `agent.path`; the child appends its own workflow id. */
  readonly parentPath: string[];
  /** Called with every entry appended to the child's own log — own, relayed or noted. */
  push(entry: ActionLogEntry): void;
  /**
   * Called with evictions reported from below (a grandchild's bundle cap),
   * so the count keeps travelling up. `live`: rides on the next batch.
   * `on-complete`: added to the bundle. `none`: ignored.
   */
  markDropped(count: number): void;
  /** `live`: send what is pending and await every in-flight signal. Otherwise a resolved no-op. */
  flush(): Promise<void>;
  /**
   * The child is failing and will return no result. `on-complete`: send the
   * accumulated bundle as signal batches instead, so the parent still gets
   * it. `live`: same as `flush`. `none`: a resolved no-op.
   */
  flushOnFailure(): Promise<void>;
  /** `on-complete`: the capped bundle. Otherwise `undefined`. */
  bundle(): ActionLogBundle | undefined;
}

/** Arguments of the `getActionLog` query. */
export interface ActionLogQueryArgs {
  /** Return only the entries recorded after this entry id; the full buffer when unknown or evicted. */
  afterId?: string;
}
