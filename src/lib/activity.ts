import { toApplicationFailure } from '../errors-temporal/index.ts';

import type {
  SidecarActivity,
  SidecarActivityInput,
  SidecarResponse,
} from './model/sidecar.ts';
import {
  AGENT_STATE_QUERY,
  MODEL_REQUEST_STATE_QUERY,
  VIRTUAL_FS_STATE_QUERY,
} from './state/handler-names.ts';
import {
  isQueryNotRegistered,
  isQueryResultTooLarge,
  QueryResultTooLarge,
} from './state/query-result-too-large.ts';
import type { JsonValue } from './state/types.ts';
import type {
  ActivityToolHandler,
  RouterContext,
  ToolHandlerResponse,
} from './tool-router/types.ts';
import type {
  BaseAgentState,
  ModelRequestState,
  RunAgentConfig,
  TokenCounts,
  UsageByModel,
} from './types.ts';
import { addUsageByModel } from './usage.ts';

import { Context } from '@temporalio/activity';
import type { WorkflowClient } from '@temporalio/client';

/**
 * Safely retrieve Temporal activity heartbeat, cancellation signal and
 * attempt number. Outside a Temporal activity (e.g. tests) there is no
 * heartbeat or signal, and the attempt is 1.
 */
export function getActivityContext(): {
  heartbeat?: () => void;
  signal?: AbortSignal;
  heartbeatTimeoutMs?: number;
  attempt: number;
} {
  try {
    const ctx = Context.current();
    return {
      // Re-sends the billed usage so a plain heartbeat never clears it.
      heartbeat: () => ctx.heartbeat(billedUsageDetails(ctx)),
      signal: ctx.cancellationSignal,
      ...(ctx.info.heartbeatTimeoutMs !== undefined && {
        heartbeatTimeoutMs: ctx.info.heartbeatTimeoutMs,
      }),
      attempt: ctx.info.attempt,
    };
  } catch {
    return { attempt: 1 };
  }
}

// Usage a provider billed for an attempt that then failed travels to the next
// attempt in the activity's heartbeat details, the one record Temporal keeps
// across attempts. The last heartbeat before a failure is the one kept.
const BILLED_USAGE_DETAILS_KEY = 'zeitlichBilledUsage';
const billedUsageByContext = new WeakMap<Context, UsageByModel>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads earlier attempts' billed usage, ignoring details someone else set. */
function parseBilledUsage(details: unknown): UsageByModel {
  if (!isRecord(details)) return {};
  const carried = details[BILLED_USAGE_DETAILS_KEY];
  if (!isRecord(carried)) return {};
  const usage: UsageByModel = {};
  for (const [model, counts] of Object.entries(carried)) {
    if (!isRecord(counts)) continue;
    const parsed: TokenCounts = {};
    for (const [key, value] of Object.entries(counts)) {
      if (typeof value === 'number') parsed[key as keyof TokenCounts] = value;
    }
    usage[model] = parsed;
  }
  return usage;
}

function billedUsageOf(ctx: Context) {
  let usage = billedUsageByContext.get(ctx);
  if (usage === undefined) {
    usage = parseBilledUsage(ctx.info.heartbeatDetails);
    billedUsageByContext.set(ctx, usage);
  }
  return usage;
}

function billedUsageDetails(ctx: Context) {
  const usage = billedUsageOf(ctx);
  return Object.keys(usage).length > 0
    ? { [BILLED_USAGE_DETAILS_KEY]: usage }
    : undefined;
}

/**
 * Records usage the provider billed for a model call that is about to fail
 * anyway — a refusal, a response that could not be saved — so it is not lost
 * when the activity retries. Call it right before throwing. A later attempt
 * that succeeds reports it as `failedAttemptUsage`; one that never does takes
 * it with it. A no-op outside an activity.
 */
export function recordBilledUsage(model: string, usage: TokenCounts) {
  let ctx: Context;
  try {
    ctx = Context.current();
  } catch {
    return;
  }
  billedUsageByContext.set(
    ctx,
    addUsageByModel(billedUsageOf(ctx), { [model]: usage }),
  );
  ctx.heartbeat(billedUsageDetails(ctx));
}

/**
 * Billed usage of this activity's earlier failed attempts and of this one,
 * per model, or `undefined` when there is none or outside an activity.
 */
export function takeBilledUsage() {
  try {
    const usage = billedUsageOf(Context.current());
    return Object.keys(usage).length > 0 ? usage : undefined;
  } catch {
    return undefined;
  }
}

async function queryParentWorkflow<T>(
  client: WorkflowClient,
  query: string,
): Promise<T> {
  const { workflowExecution } = Context.current().info;

  if (!workflowExecution) {
    throw new Error('No workflow execution found');
  }

  const handle = client.getHandle(
    workflowExecution.workflowId,
    workflowExecution.runId,
  );
  try {
    return await handle.query<T>(query);
  } catch (error) {
    if (isQueryResultTooLarge(error)) {
      throw toApplicationFailure(
        new QueryResultTooLarge({ query, cause: error }),
      );
    }
    throw error;
  }
}

async function queryWithFullStateFallback<T>(
  client: WorkflowClient,
  query: string,
): Promise<T> {
  try {
    return await queryParentWorkflow<T>(client, query);
  } catch (error) {
    if (!isQueryNotRegistered(error)) throw error;
    return queryParentWorkflowState<T>(client);
  }
}

/** Query the parent workflow's state from within an activity. */
export function queryParentWorkflowState<T>(
  client: WorkflowClient,
): Promise<T> {
  return queryParentWorkflow<T>(client, AGENT_STATE_QUERY);
}

export function queryParentModelRequestState(
  client: WorkflowClient,
): Promise<ModelRequestState> {
  return queryWithFullStateFallback(client, MODEL_REQUEST_STATE_QUERY);
}

export function queryParentVirtualFsState<T>(
  client: WorkflowClient,
): Promise<T> {
  return queryWithFullStateFallback<T>(client, VIRTUAL_FS_STATE_QUERY);
}

/**
 * Wraps a handler into a scope-prefixed `RunAgentActivity` by auto-fetching
 * the parent workflow's model request state before each invocation.
 *
 * Returns a `Record` with a single key `run<Scope>` so it can be spread
 * into the activities object alongside adapter activities.
 *
 * @param scope - Workflow scope used to derive the activity name.
 *   `"myAgentWorkflow"` produces `{ runMyAgentWorkflow: fn }`.
 *
 * @example
 * ```typescript
 * import { createRunAgentActivity } from 'zeitlich';
 *
 * return {
 *   ...adapter.createActivities("myAgentWorkflow"),
 *   ...createRunAgentActivity(client, adapter.invoker, "myAgentWorkflow"),
 * };
 * ```
 */
export function createRunAgentActivity<R>(
  client: WorkflowClient,
  handler: (
    config: RunAgentConfig & { state: ModelRequestState },
  ) => Promise<R>,
  scope: string,
): Record<string, (config: RunAgentConfig) => Promise<R>> {
  const name = `run${scope.charAt(0).toUpperCase()}${scope.slice(1)}`;
  return {
    [name]: async (config: RunAgentConfig) => {
      const state = await queryParentModelRequestState(client);
      const response = await handler({ ...config, state });
      const failedAttemptUsage = takeBilledUsage();
      return failedAttemptUsage && isRecord(response)
        ? { ...response, failedAttemptUsage }
        : response;
    },
  };
}

/**
 * Registers a sidecar invoker as the `sidecar<Scope>` activity `proxySidecar`
 * calls. The agent's state is fetched from the workflow, as `run<Scope>` does,
 * so the request in history carries only ids and the instruction.
 */
export function createSidecarActivity(
  client: WorkflowClient,
  invoker: (
    request: SidecarActivityInput & { state: ModelRequestState },
  ) => Promise<SidecarResponse>,
  scope: string,
): Record<string, SidecarActivity> {
  const name = `sidecar${scope.charAt(0).toUpperCase()}${scope.slice(1)}`;
  return {
    [name]: async (input: SidecarActivityInput) => {
      const state = await queryParentModelRequestState(client);
      return invoker({ ...input, state });
    },
  };
}

/**
 * Context injected into tool handlers created via {@link withParentWorkflowState}.
 */
export interface AgentStateContext<
  S extends BaseAgentState = BaseAgentState,
> extends RouterContext {
  state: S;
}

/**
 * Wraps a tool handler into an `ActivityToolHandler` by auto-fetching the
 * parent workflow's agent state before each invocation.
 *
 * @typeParam S - Custom agent state type (defaults to `BaseAgentState`)
 *
 * @example
 * ```typescript
 * import { withParentWorkflowState, type AgentStateContext } from 'zeitlich';
 *
 * // With custom state:
 * interface MyState extends BaseAgentState { customField: string }
 * const myHandler = withParentWorkflowState<MyArgs, MyResult, MyState>(
 *   client,
 *   async (args, ctx) => {
 *     console.log(ctx.state.customField);
 *     return { toolResponse: 'done', data: null };
 *   },
 * );
 * ```
 */
export function withParentWorkflowState<
  TArgs,
  TResult,
  S extends BaseAgentState = BaseAgentState,
  TToolResponse = JsonValue,
>(
  client: WorkflowClient,
  handler: (
    args: TArgs,
    context: AgentStateContext<S>,
  ) => Promise<ToolHandlerResponse<TResult, TToolResponse>>,
): ActivityToolHandler<TArgs, TResult, RouterContext, TToolResponse> {
  return async (args, context) => {
    const state = await queryParentWorkflowState<S>(client);
    return handler(args, { ...context, state });
  };
}
