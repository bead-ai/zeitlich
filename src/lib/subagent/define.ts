import type { SubagentActionLogConfig } from '../action-log/types.ts';
import type { SidecarContext, SidecarTurnOption } from '../sidecar/guidance.ts';
import type { JsonValue } from '../state/types.ts';
import type {
  SubagentArgsFor,
  SubagentBrowserConfig,
  SubagentChildWorkflowOptions,
  SubagentConfig,
  SubagentDefinition,
  SubagentHooks,
  SubagentSandboxConfig,
  SubagentWorkflow,
} from './types.ts';

import type { SearchAttributes } from '@temporalio/workflow';
import type { z } from 'zod';

/**
 * Creates a `SubagentConfig` from a `SubagentDefinition` (returned by `defineSubagentWorkflow`).
 * Metadata (name, description, resultSchema) is read from the definition — only configure
 * what's specific to this usage in the parent workflow.
 *
 * @example
 * ```ts
 * // Minimal — all metadata comes from the definition
 * export const researcher = defineSubagent(researcherWorkflow);
 *
 * // With parent-specific overrides
 * export const researcher = defineSubagent(researcherWorkflow, {
 *   thread: "fork",
 *   sandbox: { source: "own", continuation: "fork", shutdown: "pause" },
 *   hooks: {
 *     onPostExecutionSuccess: ({ result }) => console.log(result),
 *   },
 * });
 *
 * // With typed context
 * export const researcher = defineSubagent(researcherWorkflow, {
 *   context: { apiKey: "..." },
 * });
 *
 * // With context derived from the tool call's args (e.g. resolving
 * // parent-supplied params to concrete IDs) — mirrors `browser.key(args)`.
 * export const sheets = defineSubagent(spreadsheetWorkflow, {
 *   context: (args) => ({ fileIds: resolveFileIds(args.filePaths) }),
 * });
 * ```
 */
export function defineSubagent<
  TResult extends z.ZodType = z.ZodType,
  TContext extends Record<string, unknown> = Record<string, unknown>,
  TParams extends z.ZodObject<z.ZodRawShape> | undefined = undefined,
  TRequirePrompt extends boolean = true,
>(
  definition: SubagentDefinition<TResult, TContext, TParams, TRequirePrompt>,
  overrides?: {
    context?:
      | TContext
      | ((args: SubagentArgsFor<TParams, TRequirePrompt>) => TContext);
    hooks?: SubagentHooks<
      SubagentArgsFor<TParams, TRequirePrompt>,
      z.infer<TResult> | null
    >;
    /** Derives a `stateUpdate` from this call's args/result — see {@link SubagentConfig.stateUpdate}. */
    stateUpdate?: (ctx: {
      args: SubagentArgsFor<TParams, TRequirePrompt>;
      result: z.infer<TResult> | null;
      metadata?: Record<string, unknown>;
    }) => Record<string, JsonValue> | undefined;
    /** What the parent's sidecar should check about this call — see {@link SubagentConfig.sidecarContext}. */
    sidecarContext?: SidecarContext<
      SubagentArgsFor<TParams, TRequirePrompt>,
      z.infer<TResult> | null
    >;
    /** How the parent's sidecar is asked for the note on this call's turn — see {@link SubagentConfig.sidecarTurn}. */
    sidecarTurn?: SidecarTurnOption<
      SubagentArgsFor<TParams, TRequirePrompt>,
      z.infer<TResult> | null
    >;
    /** Re-resolves the parent's `fileTree` after the child settles — see {@link SubagentConfig.refreshFileTree}. */
    refreshFileTree?: boolean;
    /** Tells the parent's model what changed once the child settles — see {@link SubagentConfig.notifyFileChanges}. */
    notifyFileChanges?: boolean;
    /** Has calls made together share the prompt cache — see {@link SubagentConfig.promptCacheLead}. */
    promptCacheLead?: {
      key: (args: SubagentArgsFor<TParams, TRequirePrompt>) => string;
    };
    enabled?: boolean | (() => boolean);
    taskQueue?: string;
    workflowOptions?: SubagentChildWorkflowOptions;
    searchAttributes?: SearchAttributes;
    inheritSearchAttributes?: boolean;
    thread?: 'new' | 'fork' | 'continue';
    newThreadSource?: 'new' | 'from-parent';
    maxDepth?: number;
    maxDepthMessage?: string;
    requirePrompt?: boolean;
    sandbox?: SubagentSandboxConfig;
    browser?: SubagentBrowserConfig;
    /** Replaces the definition's `paramsSchema` for this registration (e.g. a live enum). */
    paramsSchema?: z.ZodObject<z.ZodRawShape>;
    /** Action-log rules and relay mode for this subagent — see {@link SubagentConfig.actionLog}. */
    actionLog?: SubagentActionLogConfig;
  },
): SubagentConfig<TResult> {
  const { paramsSchema: paramsSchemaOverride, ...rest } = overrides ?? {};
  const paramsSchema = paramsSchemaOverride ?? definition.paramsSchema;

  return {
    agentName: definition.agentName,
    description: definition.description,
    workflow: definition as SubagentWorkflow<TResult>,
    ...(definition.resultSchema !== undefined && {
      resultSchema: definition.resultSchema,
    }),
    ...(paramsSchema !== undefined && { paramsSchema }),
    // Definition-level defaults (set by `defineForkedSubagentWorkflow` /
    // `defineSubagentWorkflow`) come before `...rest` so an explicit
    // override in `overrides` still wins — `rest` only ever contains keys
    // the caller actually passed.
    ...(definition.requirePrompt !== undefined && {
      requirePrompt: definition.requirePrompt,
    }),
    ...(definition.thread !== undefined && { thread: definition.thread }),
    ...(definition.newThreadSource !== undefined && {
      newThreadSource: definition.newThreadSource,
    }),
    ...(definition.maxDepth !== undefined && {
      maxDepth: definition.maxDepth,
    }),
    ...(definition.maxDepthMessage !== undefined && {
      maxDepthMessage: definition.maxDepthMessage,
    }),
    ...rest,
  } as SubagentConfig<TResult>;
}
