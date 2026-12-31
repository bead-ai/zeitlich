import {
  handledTemporalFailure,
  toApplicationDefect,
} from '../../errors-temporal/index.ts';

import { type AgentRunFacts, toAgentRunFacts } from '../agent-run.ts';
import {
  emitAgentStatusSearchAttribute,
  resolveTerminalAgentStatus,
} from '../agent-status.ts';
import type { SubagentSandboxShutdown, ThreadRegistry } from '../lifecycle.ts';
import type { ModelPriceTable } from '../pricing.ts';
import type { SandboxSnapshot } from '../sandbox/types.ts';
import type { AgentStatus, TokenUsage } from '../types.ts';
import { createActionLogRelay } from './action-log-relay.ts';
import {
  actionLogAppendSignal,
  browserSessionUpdateSignal,
  childBrowserReadySignal,
  childFirstModelResponseSignal,
  childSandboxReadySignal,
  taskUpdateSignal,
} from './signals.ts';
import type {
  SubagentDefinition,
  SubagentFnResult,
  SubagentHandlerResponse,
  SubagentPrompt,
  SubagentSessionInput,
  SubagentSessionInputFor,
  SubagentWorkflowInput,
} from './types.ts';

import {
  CancellationScope,
  getExternalWorkflowHandle,
  isCancellation,
  log,
  workflowInfo,
} from '@temporalio/workflow';
import type { z } from 'zod';

/**
 * Validates the params the parent sent against the definition's own schema,
 * which is what lets a body read `sessionInput.params` as the schema's
 * inferred type rather than an optional bag of `unknown`.
 *
 * The parent's subagent handler already parses the same schema before
 * spawning the child, so this only ever rejects a child started outside that
 * path — a malformed input no retry can fix, hence non-retryable rather than
 * a workflow task failure that would spin forever.
 *
 * The double parse means a `paramsSchema` has to be a plain validator:
 * anything whose output no longer satisfies its own input (a top-level
 * `transform`, say) would pass on the parent and fail here.
 */
function parseSubagentParams(
  agentName: string,
  schema: z.ZodObject<z.ZodRawShape>,
  params: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const parsed = schema.safeParse(params ?? {});

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    // The parent already parsed these against the same schema (`handler.ts`,
    // before `executeChild`), so a rejection here can only mean parent and
    // child are running different versions of it.
    throw toApplicationDefect(
      new Error(`Subagent "${agentName}" received invalid params — ${issues}`),
    );
  }

  return parsed.data;
}

/**
 * Defines a subagent workflow with embedded metadata (name, description, resultSchema).
 * The returned value can be passed directly to `defineSubagent` — no need to repeat
 * the name, description, or resultSchema in the parent workflow.
 *
 * Internally maps `SubagentWorkflowInput` fields to session-compatible `SubagentSessionInput`.
 *
 * @example
 * ```ts
 * import {
 *   defineSubagentWorkflow,
 *   defineSubagent,
 *   createSession,
 *   createAgentStateManager,
 * } from 'zeitlich/workflow';
 *
 * // Define once — carries name, description, resultSchema
 * export const researcherWorkflow = defineSubagentWorkflow(
 *   {
 *     name: "researcher",
 *     description: "Researches topics on the web",
 *     resultSchema: z.object({ findings: z.string() }),
 *   },
 *   async (prompt, sessionInput) => {
 *     const stateManager = createAgentStateManager({});
 *
 *     const session = await createSession({
 *       ...sessionInput,
 *       agentName: "researcher",
 *       systemPrompt: "You are a researcher.",
 *       runAgent: runAgentActivity,
 *       buildContextMessage: () => [{ type: "text", text: prompt }],
 *     });
 *
 *     const { finalMessage, threadId } = await session.runSession({ stateManager });
 *     // `sandboxId`, `snapshot`, and `baseSnapshot` are auto-forwarded
 *     // from the session — no need to thread them through manually.
 *     return { toolResponse: finalMessage ?? "No response", data: null, threadId };
 *   },
 * );
 *
 * // Use in parent — only configure what's parent-specific
 * export const researcher = defineSubagent(researcherWorkflow, {
 *   hooks: { onPostExecutionSuccess: ({ result }) => console.log(result) },
 * });
 * ```
 */
interface SubagentWorkflowConfig<
  TResult extends z.ZodType = z.ZodNull,
  TSandboxShutdown extends SubagentSandboxShutdown = 'destroy',
  TParams extends z.ZodObject<z.ZodRawShape> | undefined = undefined,
  TRequirePrompt extends boolean = true,
> {
  name: string;
  description: string;
  /** Validates the child's `data`; omitted, the child reports `data: null`. */
  resultSchema?: TResult;
  /**
   * Agent-specific params from the parent's tool call. Declaring one both
   * validates them before the body runs and types `sessionInput.params` as
   * its inferred shape — see {@link SubagentSessionInputFor}.
   */
  paramsSchema?: TParams;
  /**
   * When `false`, the parent's named-tool call may omit `prompt`.
   * Defaults to `true`. See {@link SubagentConfig.requirePrompt}.
   */
  requirePrompt?: TRequirePrompt;
  sandboxShutdown?: TSandboxShutdown;
  agentKind?: string;
  groupSearchAttribute?: string;
  /** Model prices, put on the session input so each session reports its cost. */
  pricing?: ModelPriceTable;
  /**
   * Awaited after the handler resolves, with the facts of the last session
   * to exit and the usage of all of them — where the `agent_run` row is
   * written. Not called when the
   * handler ran no session or threw. See `WorkflowConfig.onRunComplete`.
   */
  onRunComplete?: (run: AgentRunFacts) => Promise<unknown>;
  threadRegistry?: ThreadRegistry;
}

export function defineSubagentWorkflow<
  TResult extends z.ZodType = z.ZodNull,
  TSandboxShutdown extends SubagentSandboxShutdown = 'destroy',
  TContext extends Record<string, unknown> = Record<string, unknown>,
  TParams extends z.ZodObject<z.ZodRawShape> | undefined = undefined,
  const TRequirePrompt extends boolean = true,
>(
  config: SubagentWorkflowConfig<
    TResult,
    TSandboxShutdown,
    TParams,
    TRequirePrompt
  >,
  fn: (
    prompt: SubagentPrompt<TRequirePrompt>,
    sessionInput: SubagentSessionInputFor<TParams>,
    context: TContext,
  ) => Promise<SubagentFnResult<z.infer<TResult> | null, TSandboxShutdown>>,
): SubagentDefinition<TResult, TContext, TParams, TRequirePrompt>;
export function defineSubagentWorkflow(
  config: SubagentWorkflowConfig<
    z.ZodType,
    SubagentSandboxShutdown,
    z.ZodObject<z.ZodRawShape> | undefined,
    boolean
  >,
  fn: (
    prompt: string | undefined,
    sessionInput: SubagentSessionInput,
    context: Record<string, unknown>,
  ) => Promise<SubagentFnResult<unknown>>,
): SubagentDefinition<
  z.ZodType,
  Record<string, unknown>,
  z.ZodObject<z.ZodRawShape> | undefined,
  boolean
> {
  const workflow = async (
    prompt: string | null | undefined,
    workflowInput: SubagentWorkflowInput,
    context?: Record<string, unknown>,
  ): Promise<SubagentHandlerResponse<unknown>> => {
    const effectiveShutdown =
      workflowInput.sandboxShutdown ?? config.sandboxShutdown ?? 'destroy';

    const { parent } = workflowInfo();
    if (!parent) {
      throw toApplicationDefect(
        new Error('Subagent workflow called without a parent workflow'),
      );
    }
    const parentHandle = getExternalWorkflowHandle(parent.workflowId);

    const params = config.paramsSchema
      ? parseSubagentParams(
          config.name,
          config.paramsSchema,
          workflowInput.params,
        )
      : workflowInput.params;

    let capturedSandboxId: string | undefined;
    let capturedSnapshot: SandboxSnapshot | undefined;
    let capturedBaseSnapshot: SandboxSnapshot | undefined;
    let capturedBrowserSessionId: string | undefined;
    let capturedThreadId: string | undefined;
    let capturedStatus: AgentStatus | undefined;
    let capturedThreadAdapter: string | undefined;
    let capturedUsage: TokenUsage | undefined;
    // Stays undefined when the handler never runs a session, which is what
    // keeps `onRunComplete` from reporting a run that has no conversation.
    let capturedRun: AgentRunFacts | undefined;
    // Built only when the parent sent relay settings: a parent on older code
    // (or one that neither records nor asked for a relay) gets a child whose
    // `sessionInput` and commands are exactly what they were before.
    const actionLogRelay = workflowInput.actionLog
      ? createActionLogRelay({
          mode: workflowInput.actionLog.mode,
          parentPath: workflowInput.actionLog.parentPath,
          childWorkflowId: workflowInfo().workflowId,
          send: (payload) =>
            parentHandle.signal(actionLogAppendSignal, payload),
        })
      : undefined;
    const sessionInput: SubagentSessionInput = {
      ...(config.agentKind !== undefined && { agentKind: config.agentKind }),
      ...(config.groupSearchAttribute !== undefined && {
        groupSearchAttribute: config.groupSearchAttribute,
      }),
      agentName: config.name,
      sandboxShutdown: effectiveShutdown,
      ...(config.pricing && { pricing: config.pricing }),
      ...(config.threadRegistry && { threadRegistry: config.threadRegistry }),
      ...(workflowInput.thread && { thread: workflowInput.thread }),
      ...(workflowInput.lineage && { lineage: workflowInput.lineage }),
      ...(workflowInput.sandbox && { sandbox: workflowInput.sandbox }),
      ...(workflowInput.browser && { browser: workflowInput.browser }),
      ...(workflowInput.browserShutdown && {
        browserShutdown: workflowInput.browserShutdown,
      }),
      ...(params && { params }),
      ...(workflowInput.forkDepths !== undefined && {
        forkDepths: workflowInput.forkDepths,
      }),
      ...(actionLogRelay && { actionLogRelay }),
      onSandboxReady: ({ sandboxId, baseSnapshot }) => {
        capturedBaseSnapshot = baseSnapshot;
        const isReuse = workflowInput.sandbox?.mode === 'continue';
        if (!isReuse) {
          void parentHandle.signal(childSandboxReadySignal, {
            childWorkflowId: workflowInfo().workflowId,
            sandboxId,
            ...(baseSnapshot && { baseSnapshot }),
          });
        }
      },
      onBrowserReady: ({ browserSessionId, freshlyCreated }) => {
        if (freshlyCreated) {
          void parentHandle
            .signal(childBrowserReadySignal, {
              childWorkflowId: workflowInfo().workflowId,
              browserSessionId,
            })
            .catch((err) => {
              log.warn('Failed to signal browser session readiness to parent', {
                ...handledTemporalFailure('subagent.browser_ready_signal', err),
              });
            });
        }
      },
      ...(workflowInput.promptCacheLead && {
        onFirstModelResponse: () => {
          void parentHandle
            .signal(childFirstModelResponseSignal, {
              childWorkflowId: workflowInfo().workflowId,
            })
            .catch((err) => {
              log.warn('Failed to signal the first model response to parent', {
                ...handledTemporalFailure(
                  'subagent.first_model_response_signal',
                  err,
                ),
              });
            });
        },
      }),
      onSessionExit: (exit) => {
        capturedSandboxId = exit.sandboxId;
        capturedSnapshot = exit.snapshot;
        capturedBrowserSessionId = exit.browserSessionId;
        capturedRun = toAgentRunFacts(exit, capturedRun);
        capturedThreadId = capturedRun.threadId;
        capturedStatus = capturedRun.status;
        capturedThreadAdapter = capturedRun.threadAdapter;
        // The parent counts all of it, subagents included, but none as its
        // own, so the result reports token counts and their split only.
        const {
          turns: _turns,
          ownByModel: _ownByModel,
          ...usage
        } = capturedRun.usage;
        capturedUsage = usage;
      },
      reportBrowserSession: (entry) => {
        void parentHandle
          .signal(browserSessionUpdateSignal, entry)
          .catch((err) => {
            log.warn('Failed to signal browser session update to parent', {
              ...handledTemporalFailure('subagent.browser_session_signal', err),
            });
          });
      },
      reportTask: (task) => {
        void parentHandle.signal(taskUpdateSignal, task).catch((err) => {
          log.warn('Failed to signal task update to parent', {
            ...handledTemporalFailure('subagent.task_update_signal', err),
          });
        });
      },
    };

    let result: SubagentFnResult<unknown>;
    let bodyFailed = false;
    try {
      // Temporal JSON-encodes a missing workflow argument as `null`. Optional-
      // prompt agents asked for `string | undefined`, so map `null` away
      // before calling the user body. Required-prompt agents still get a
      // `string`.
      const resolvedPrompt =
        config.requirePrompt === false
          ? (prompt ?? undefined)
          : (prompt as string);
      result = await fn(resolvedPrompt, sessionInput, context ?? {});
    } catch (error) {
      bodyFailed = true;
      // A throwing child would otherwise leave no status behind at all, which
      // reads the same as a healthy one in a `workflow.list` query.
      emitAgentStatusSearchAttribute(
        isCancellation(error) ? 'CANCELLED' : 'FAILED',
      );
      throw error;
    } finally {
      // The signal resolves once the parent's history holds it, so the last
      // batch lands before this child's completion does — including when the
      // child is being cancelled, hence the non-cancellable scope. A failing
      // on-complete child has no result to carry its bundle, so it signals
      // the bundle instead.
      if (actionLogRelay && bodyFailed) {
        await CancellationScope.nonCancellable(() =>
          actionLogRelay.flushOnFailure(),
        );
      } else if (actionLogRelay?.mode === 'live') {
        await CancellationScope.nonCancellable(() => actionLogRelay.flush());
      }
    }

    // Auto-forward sandbox outputs captured from the session so user code
    // never has to thread them through manually. Explicit values on the fn
    // result take precedence, so spread `result` LAST — except the action
    // log bundle, which zeitlich owns.
    const actionLogBundle = actionLogRelay?.bundle();
    const response = {
      ...(capturedThreadId !== undefined && { threadId: capturedThreadId }),
      ...(capturedStatus !== undefined && { status: capturedStatus }),
      ...(capturedRun?.exitReason !== undefined && {
        exitReason: capturedRun.exitReason,
      }),
      ...(capturedThreadAdapter !== undefined && {
        threadAdapter: capturedThreadAdapter,
      }),
      ...(capturedSandboxId !== undefined && { sandboxId: capturedSandboxId }),
      ...(capturedSnapshot !== undefined && { snapshot: capturedSnapshot }),
      ...(capturedBaseSnapshot !== undefined && {
        baseSnapshot: capturedBaseSnapshot,
      }),
      ...(capturedBrowserSessionId !== undefined && {
        browserSessionId: capturedBrowserSessionId,
      }),
      ...(capturedUsage !== undefined && { usage: capturedUsage }),
      ...result,
      ...(actionLogBundle && { actionLog: actionLogBundle }),
    };

    // Every subagent gets the search attribute for free — an opt-in emit per
    // workflow is how subagent health became unqueryable in the first place.
    // A subagent that finished without producing its output reports `status:
    // "FAILED"` on its result to say so; anything else defers to the session.
    const terminalStatus = resolveTerminalAgentStatus(response.status);
    response.status = terminalStatus;
    emitAgentStatusSearchAttribute(terminalStatus);

    if (config.onRunComplete && capturedRun) {
      // The same status the search attribute carries, not the session's own:
      // a subagent that finished without producing its output overrides it to
      // `FAILED`, and the two records of one run must not disagree.
      await config.onRunComplete({ ...capturedRun, status: terminalStatus });
    }

    return response;
  };

  Object.defineProperty(workflow, 'name', { value: config.name });

  return Object.assign(workflow, {
    agentName: config.name,
    description: config.description,
    ...(config.resultSchema !== undefined && {
      resultSchema: config.resultSchema,
    }),
    ...(config.paramsSchema !== undefined && {
      paramsSchema: config.paramsSchema,
    }),
    ...(config.requirePrompt !== undefined && {
      requirePrompt: config.requirePrompt,
    }),
  });
}
