import { isCancellation } from '../runtime/workflow.ts';
import type { ActionLogRelay } from './action-log/types.ts';
import {
  type AgentRunFacts,
  type SessionExit,
  toAgentRunFacts,
} from './agent-run.ts';
import {
  emitAgentStatusSearchAttribute,
  resolveTerminalAgentStatus,
} from './agent-status.ts';
import type {
  LineageInit,
  SandboxInit,
  SandboxShutdown,
  ThreadInit,
  ThreadRegistry,
} from './lifecycle.ts';
import type { ModelPriceTable } from './pricing.ts';

/**
 * Session config fields derived from a main workflow input, ready to spread
 * into `createSession`.
 */
export interface WorkflowSessionInput {
  revision?: true;
  agentKind?: string;
  groupSearchAttribute?: string;
  /** Agent name — spread directly into `createSession` */
  agentName: string;
  /** Thread initialization strategy */
  thread?: ThreadInit;
  /** Run group opt-in, as the starter passed it. */
  lineage?: LineageInit;
  /** Sandbox initialization strategy */
  sandbox?: SandboxInit;
  /** Sandbox shutdown policy (default: "destroy") */
  sandboxShutdown?: SandboxShutdown;
  /** Model prices, spread into `createSession` with the rest. */
  pricing?: ModelPriceTable;
  /**
   * How many self-forks deep this run is, per agent name (absent/empty for
   * a genuine top-level start). Only ever present when this
   * `WorkflowSessionInput` actually originated from
   * `SubagentSessionInput.forkDepths` — i.e. this "main" body is being run
   * as a self-forked subagent via `defineForkedSubagentWorkflow`. A body
   * that spreads `...sessionConfig` into `createSession` (the documented
   * pattern) forwards this for free, letting `buildSubagentRegistration`
   * cut off the self-referential subagent once its own `maxDepth` is
   * reached (or, with `maxDepthMessage`, keep it registered and refuse the
   * call), without affecting unrelated subagents.
   */
  forkDepths?: Record<string, number>;
  /**
   * The channel to the parent's action log. Like `forkDepths`, only present
   * when this body runs as a forked subagent and the parent asked for a
   * relay; spreading `...sessionConfig` into `createSession` forwards it.
   */
  actionLogRelay?: ActionLogRelay;
  /**
   * Called by the session right before `runSession` returns. Installed by
   * `defineWorkflow` to capture sandbox / thread / usage outputs and forward
   * them to the workflow's `onSessionExit` config hook. Spread into
   * `createSession` via `...sessionInput`.
   */
  onSessionExit?: (result: SessionExit) => void;
  threadRegistry?: ThreadRegistry;
}

/** Raw workflow input fields that map into `WorkflowSessionInput`. */
export interface WorkflowInput {
  /** Marks a run that redoes earlier output on feedback. */
  revision?: true;
  /** Thread initialization strategy (default: `{ mode: "new" }`) */
  thread?: ThreadInit;
  /** Run group opt-in, for a starter that is not an agent itself. */
  lineage?: LineageInit;
  /** Sandbox initialization strategy */
  sandbox?: SandboxInit;
}

export interface WorkflowConfig<TResult = unknown> {
  agentKind?: string;
  groupSearchAttribute?: string;
  /** Model prices, put on the session input so each session reports its cost. */
  pricing?: ModelPriceTable;
  /** Workflow name — used as the Temporal workflow function name */
  name: string;
  /**
   * Sandbox shutdown policy applied when the main agent session exits.
   *
   * - `"destroy"` (default) — destroy the sandbox on exit.
   * - `"pause"` — pause the sandbox so it can be resumed later.
   * - `"keep"` — leave the sandbox running (no-op on exit).
   */
  sandboxShutdown?: SandboxShutdown;
  /**
   * Called right before the underlying session exits, with the sandbox /
   * thread outputs and normalized token usage. Mirrors the capture logic in
   * `defineSubagentWorkflow`; useful for emitting metrics or persisting
   * sandbox / thread ids without threading them through the handler result.
   */
  onSessionExit?: (
    result: Omit<AgentRunFacts, 'usage'> &
      Pick<SessionExit, 'sandboxId' | 'snapshot'> & {
        usage: Omit<AgentRunFacts['usage'], 'turns'>;
      },
  ) => void;
  /**
   * Called once after the handler resolves and **awaited** before the workflow
   * returns, with the facts of the last session to exit and the usage of
   * every session the handler ran, and the handler's result. `status` is the
   * published `agentStatus`: `RUNNING` is already `FAILED`, and a handler
   * `COMPLETED` or `FAILED` has already won.
   *
   * Unlike {@link onSessionExit} this runs outside the session, so an
   * implementation is free to schedule Temporal commands (it is where the
   * `agent_run` row is written).
   *
   * Not called when the handler returned without running a session, or when it
   * threw — there is no agent run to report.
   *
   * Bookkeeping must never fail the work: an implementation that throws fails
   * the workflow, so it owns swallowing its own errors.
   */
  onRunComplete?: (run: AgentRunFacts, result: TResult) => Promise<void>;
  /** Put on the session input, so every session the handler runs uses it. */
  threadRegistry?: ThreadRegistry;
}

/**
 * Wraps a main workflow function, translating workflow input fields into
 * session-compatible fields that can be spread directly into `createSession`.
 *
 * The wrapper:
 * - Accepts a `config` with at least a `name` (used for Temporal workflow naming)
 * - Accepts a handler `fn` receiving `(input, sessionInput)`
 * - Derives thread / sandbox init from `workflowInput`
 * - Applies the configured `sandboxShutdown` policy
 * - Reports the finished run to `onRunComplete`, if configured
 */
function overridingStatus(result: unknown): 'COMPLETED' | 'FAILED' | undefined {
  if (typeof result !== 'object' || result === null || !('status' in result)) {
    return undefined;
  }
  const { status } = result;
  // These override the session. Any other returned status is the session's own.
  return status === 'COMPLETED' || status === 'FAILED' ? status : undefined;
}

export function defineWorkflow<TInput, TResult>(
  config: WorkflowConfig<TResult>,
  fn: (input: TInput, sessionInput: WorkflowSessionInput) => Promise<TResult>,
): (input: TInput, workflowInput?: WorkflowInput) => Promise<TResult> {
  const workflow = async (
    input: TInput,
    workflowInput: WorkflowInput = {},
  ): Promise<TResult> => {
    // Stays undefined when the handler never runs a session, which is what
    // keeps `onRunComplete` from reporting a run that has no conversation.
    let capturedRun: AgentRunFacts | undefined;

    const sessionInput: WorkflowSessionInput = {
      ...(workflowInput.revision && { revision: true }),
      ...(config.agentKind !== undefined && { agentKind: config.agentKind }),
      ...(config.groupSearchAttribute !== undefined && {
        groupSearchAttribute: config.groupSearchAttribute,
      }),
      agentName: config.name,
      sandboxShutdown: config.sandboxShutdown ?? 'destroy',
      ...(config.pricing && { pricing: config.pricing }),
      ...(config.threadRegistry && { threadRegistry: config.threadRegistry }),
      ...(workflowInput.thread && { thread: workflowInput.thread }),
      ...(workflowInput.lineage && { lineage: workflowInput.lineage }),
      ...(workflowInput.sandbox && { sandbox: workflowInput.sandbox }),
      // Installed unconditionally; only a body that spreads `sessionInput` calls it.
      onSessionExit: (exit): void => {
        capturedRun = toAgentRunFacts(exit, capturedRun);
        const session = toAgentRunFacts(exit);
        const { turns: _turns, ...usage } = session.usage;
        config.onSessionExit?.({
          ...(exit.sandboxId !== undefined && { sandboxId: exit.sandboxId }),
          ...(exit.snapshot !== undefined && { snapshot: exit.snapshot }),
          ...session,
          usage,
        });
      },
    };

    let result: TResult;
    try {
      result = await fn(input, sessionInput);
    } catch (error) {
      emitAgentStatusSearchAttribute(
        isCancellation(error) ? 'CANCELLED' : 'FAILED',
      );
      throw error;
    }

    const terminalStatus = resolveTerminalAgentStatus(
      overridingStatus(result) ?? capturedRun?.status,
    );
    emitAgentStatusSearchAttribute(terminalStatus);

    if (config.onRunComplete && capturedRun) {
      await config.onRunComplete(
        { ...capturedRun, status: terminalStatus },
        result,
      );
    }

    return result;
  };

  Object.defineProperty(workflow, 'name', { value: config.name });

  return workflow;
}
