import type { AgentRunFacts } from '../agent-run.ts';
import type { SubagentSandboxShutdown, ThreadRegistry } from '../lifecycle.ts';
import type { ModelPriceTable } from '../pricing.ts';
import type { WorkflowSessionInput } from '../workflow.ts';
import type {
  SubagentDefinition,
  SubagentHandlerResponse,
  SubagentPrompt,
  SubagentSessionInput,
} from './types.ts';
import { defineSubagentWorkflow } from './workflow.ts';

import type { z } from 'zod';

type ParamsOf<TParams extends z.ZodObject<z.ZodRawShape> | undefined> =
  TParams extends z.ZodObject<z.ZodRawShape> ? z.infer<TParams> : undefined;

/**
 * What `buildInput` / `toResult` are handed: the parent's named-tool call,
 * split into its prompt, its validated `params`, and the `context` the
 * registration resolved.
 *
 * Exported because `TContext` has no other inference site — annotating
 * `buildInput`'s parameter with this type is what makes `context` typed
 * rather than `Record<string, unknown>`.
 */
export interface ForkedSubagentArgs<
  TParams extends z.ZodObject<z.ZodRawShape> | undefined,
  TContext extends Record<string, unknown>,
  TRequirePrompt extends boolean = true,
> {
  prompt: SubagentPrompt<TRequirePrompt>;
  params: ParamsOf<TParams>;
  context: TContext;
}

interface ForkedSubagentWorkflowConfig<
  TInput,
  TResult,
  TResultSchema extends z.ZodType,
  TContext extends Record<string, unknown>,
  TParams extends z.ZodObject<z.ZodRawShape> | undefined,
  TRequirePrompt extends boolean = true,
> {
  name: string;
  description: string;
  /** Validates the subagent's `data`; omitted, it reports `data: null`. */
  resultSchema?: TResultSchema;
  paramsSchema?: TParams;
  /**
   * Forwarded to `defineSubagentWorkflow`'s own `sandboxShutdown`, applied
   * when the parent's tool call omits one.
   */
  sandboxShutdown?: SubagentSandboxShutdown;
  agentKind?: string;
  groupSearchAttribute?: string;
  /** Model prices, put on the session input so each session reports its cost. */
  pricing?: ModelPriceTable;
  onRunComplete?: (run: AgentRunFacts) => Promise<unknown>;
  threadRegistry?: ThreadRegistry;
  /**
   * Thread mode carried on the returned `SubagentDefinition` as a default —
   * `defineSubagent` uses it unless a `defineSubagent(..., { thread })`
   * override says otherwise. Defaults to `"fork"`, since the point of this
   * helper is to fork the caller's own thread into the reused main body.
   */
  thread?: 'new' | 'fork' | 'continue';
  /**
   * Default `newThreadSource`, same override semantics as `thread`.
   * Defaults to `"from-parent"` so a tool call that omits `threadId` forks
   * the calling session's own thread rather than starting fresh.
   */
  newThreadSource?: 'new' | 'from-parent';
  /**
   * Upper bound on self-fork nesting — see `SubagentConfig.maxDepth`.
   * Defaults to `1`: a top-level session may fork into this subagent once,
   * but that forked run won't offer it again, which is what keeps a
   * self-referential subagent from recursing without bound.
   */
  maxDepth?: number;
  /**
   * Answer calls made past `maxDepth` with this string rather than dropping
   * the subagent from the tool once the bound is reached — keeps the forked
   * session's prompt identical to its parent's, so it still hits the cache.
   * See `SubagentConfig.maxDepthMessage`.
   */
  maxDepthMessage?: string;
  /**
   * When `false`, the parent's named-tool call may omit `prompt`.
   * Defaults to `true`. See {@link SubagentConfig.requirePrompt}.
   */
  requirePrompt?: TRequirePrompt;
  buildInput: (
    args: ForkedSubagentArgs<TParams, TContext, TRequirePrompt>,
  ) => TInput;
  /**
   * Maps the main body's result into the subagent's tool response. Omitted,
   * `result` is stringified as the `toolResponse` and `data` is `null`.
   */
  toResult?: (
    args: ForkedSubagentArgs<TParams, TContext, TRequirePrompt> & {
      result: TResult;
    },
  ) => SubagentHandlerResponse<z.infer<TResultSchema> | null>;
}

/**
 * Turns an existing main agent workflow body into a `SubagentDefinition`
 * that runs the very same body — same tools, same subagents, same
 * everything — under a different Temporal workflow name, with the
 * caller's thread forked in by default.
 *
 * The reused `fn` is any workflow body built with the
 * `(input, sessionInput) => Promise<TResult>` shape `defineWorkflow` also
 * expects — typically the same function a top-level `defineWorkflow(...)`
 * already wraps. `buildInput` adapts the named-subagent tool call (`prompt`,
 * validated `params`, resolved `context`) into that body's `TInput`;
 * `toResult` adapts its `TResult` back into the tool response.
 *
 * A distinct Temporal workflow name still has to be exported from the
 * worker's workflows barrel (Temporal resolves child workflows by type
 * name) and, if the body scopes any of its own activities by agent name,
 * those need a second registration under the new name — see the package
 * README.
 *
 * @example
 * ```ts
 * export const testSubsetAgent = defineForkedSubagentWorkflow(
 *   {
 *     name: 'TestSubsetAgent',
 *     description: 'Finalise assessments for one subset of attributes.',
 *     paramsSchema: z.object({ subSet: z.string() }),
 *     resultSchema: z.string(),
 *     buildInput: ({ prompt, params, context }) => ({
 *       ...context,
 *       prompt,
 *       isAssessingAttributes: true,
 *     }),
 *     toResult: ({ result }) => ({
 *       toolResponse: result.summary,
 *       data: result.summary,
 *     }),
 *   },
 *   reportAgentWorkflow,
 * );
 *
 * // Registered exactly like any other subagent — thread/newThreadSource
 * // defaults come from the definition, so only what's parent-specific
 * // needs configuring here.
 * export const testSubsetAgentSubagent = defineSubagent(testSubsetAgent, {
 *   context: { reportId, reportRunId },
 * });
 * ```
 */
export function defineForkedSubagentWorkflow<
  TInput,
  TResult,
  TResultSchema extends z.ZodType = z.ZodNull,
  TContext extends Record<string, unknown> = Record<string, unknown>,
  TParams extends z.ZodObject<z.ZodRawShape> | undefined = undefined,
  const TRequirePrompt extends boolean = true,
>(
  config: ForkedSubagentWorkflowConfig<
    TInput,
    TResult,
    TResultSchema,
    TContext,
    TParams,
    TRequirePrompt
  >,
  fn: (input: TInput, sessionInput: WorkflowSessionInput) => Promise<TResult>,
): SubagentDefinition<TResultSchema, TContext, TParams, TRequirePrompt>;
export function defineForkedSubagentWorkflow(
  config: {
    name: string;
    description: string;
    resultSchema?: z.ZodType;
    paramsSchema?: z.ZodObject<z.ZodRawShape>;
    sandboxShutdown?: SubagentSandboxShutdown;
    agentKind?: string;
    groupSearchAttribute?: string;
    pricing?: ModelPriceTable;
    onRunComplete?: (run: AgentRunFacts) => Promise<unknown>;
    threadRegistry?: ThreadRegistry;
    thread?: 'new' | 'fork' | 'continue';
    newThreadSource?: 'new' | 'from-parent';
    maxDepth?: number;
    maxDepthMessage?: string;
    requirePrompt?: boolean;
    buildInput: (args: {
      prompt: string | undefined;
      params: unknown;
      context: Record<string, unknown>;
    }) => unknown;
    toResult?: (args: {
      prompt: string | undefined;
      params: unknown;
      context: Record<string, unknown>;
      result: unknown;
    }) => SubagentHandlerResponse<unknown>;
  },
  fn: (input: unknown, sessionInput: WorkflowSessionInput) => Promise<unknown>,
): SubagentDefinition<
  z.ZodType,
  Record<string, unknown>,
  z.ZodObject<z.ZodRawShape> | undefined,
  boolean
> {
  const innerFn = async (
    prompt: string | undefined,
    sessionInput: SubagentSessionInput,
    context: Record<string, unknown>,
  ) => {
    const params = config.paramsSchema
      ? (sessionInput.params ?? {})
      : undefined;
    const input = config.buildInput({ prompt, params, context });
    // `SubagentSessionInput` carries every field `WorkflowSessionInput`
    // does (agentName, thread, sandbox, sandboxShutdown, onSessionExit)
    // plus subagent-only ones (browser*, params, actionLogRelay, ...)
    // that `fn` — a plain main-workflow body — simply never reads.
    // Widening a struct is safe; the cast just says so where TS can't
    // infer it.
    const result = await fn(
      input,
      sessionInput as unknown as WorkflowSessionInput,
    );
    return (
      config.toResult?.({ prompt, params, context, result }) ?? {
        toolResponse:
          typeof result === 'string' ? result : JSON.stringify(result),
        data: null,
      }
    );
  };

  // `innerFn`'s return type is deliberately loose: it is either `toResult`'s
  // declared type or the untyped stringify fallback, which can't be checked
  // against the `data` shape `defineSubagentWorkflow` derives from
  // `resultSchema`. Its runtime shape (`toolResponse` + `data`) is all that
  // implementation relies on.
  type LooseSubagentFn = (
    prompt: string | undefined,
    sessionInput: SubagentSessionInput,
    context: Record<string, unknown>,
  ) => Promise<SubagentHandlerResponse<never>>;

  const definition = defineSubagentWorkflow(
    {
      name: config.name,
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
      ...(config.sandboxShutdown !== undefined && {
        sandboxShutdown: config.sandboxShutdown,
      }),
      ...(config.agentKind !== undefined && {
        agentKind: config.agentKind,
      }),
      ...(config.groupSearchAttribute !== undefined && {
        groupSearchAttribute: config.groupSearchAttribute,
      }),
      ...(config.pricing !== undefined && { pricing: config.pricing }),
      ...(config.onRunComplete !== undefined && {
        onRunComplete: config.onRunComplete,
      }),
      ...(config.threadRegistry !== undefined && {
        threadRegistry: config.threadRegistry,
      }),
    },
    innerFn as unknown as LooseSubagentFn,
  );

  return Object.assign(definition, {
    thread: config.thread ?? 'fork',
    newThreadSource: config.newThreadSource ?? 'from-parent',
    maxDepth: config.maxDepth ?? 1,
    ...(config.maxDepthMessage !== undefined && {
      maxDepthMessage: config.maxDepthMessage,
    }),
  });
}
