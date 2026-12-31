import {
  resolveSidecarTurn,
  type SidecarTurnSettings,
} from '../sidecar/guidance.ts';
import type {
  PostToolUseFailureHookResult,
  PreToolUseHookResult,
  ToolHooks,
  ToolMap,
} from '../tool-router/types.ts';
import type { BackgroundSubagentRegistry } from './background.ts';
import { createSubagentHandler } from './handler.ts';
import type { SubagentArgs, SubagentToolOptions } from './tool.ts';
import { createSubagentAgentTool } from './tool.ts';
import type {
  SubagentConfig,
  SubagentHooks,
  SubagentRegistrationOptions,
} from './types.ts';
import {
  createSubagentWaitHandler,
  createSubagentWaitTool,
} from './wait-tool.ts';

import type { z } from 'zod';

function withSubagent<T extends { args: unknown }>(
  ctx: T,
  subagent: string,
): T {
  return {
    ...ctx,
    args:
      typeof ctx.args === 'object' && ctx.args !== null
        ? { ...ctx.args, subagent }
        : { subagent },
  };
}

/**
 * Builds one named tool per configured subagent, including per-subagent hook
 * delegation.
 *
 * Lazily evaluates `enabled` (supports `boolean | () => boolean`) so that a
 * disabled agent drops out of `getToolDefinitions()` each time it is called.
 *
 * Returns null if no subagents are configured.
 */
export function buildSubagentRegistration(
  subagents: SubagentConfig[],
  options?: SubagentRegistrationOptions,
): {
  toolRegistrations: ToolMap[string][];
  /** Null unless the session opted into background launching. */
  waitToolRegistration: ToolMap[string] | null;
  backgroundSubagents: BackgroundSubagentRegistry;
  cancelBackgroundSubagents: () => void;
  destroySubagentSandboxes: () => Promise<void>;
  cleanupSubagentSnapshots: () => Promise<void>;
  destroySubagentBrowsers: () => Promise<void>;
} | null {
  // Cut off self-referential subagents once this session's own fork depth
  // *for that subagent's own agent name* reaches its `maxDepth` — filtered
  // once, up front, so the depth-exceeded subagent disappears from the
  // named tools and the handler's lookup table (a hallucinated call then
  // hits the existing "Unknown subagent" error instead of recursing) —
  // unless it carries a `maxDepthMessage`, see below. Keyed per agent name
  // so hopping through an unrelated subagent never counts against a
  // different self-forking agent's own bound.
  const forkDepths = options?.forkDepths ?? {};
  const isDepthExceeded = (s: SubagentConfig): boolean =>
    s.maxDepth !== undefined && (forkDepths[s.agentName] ?? 0) >= s.maxDepth;

  // A depth-exceeded subagent with a `maxDepthMessage` stays registered
  // instead: dropping it would change the tool list, so the forked
  // session's prompt prefix would stop matching its parent's and lose the
  // cache. Keeping it and answering calls with the message leaves the
  // prompt identical.
  const depthExceededMessages = new Map<string, string>();
  for (const s of subagents) {
    if (isDepthExceeded(s) && s.maxDepthMessage !== undefined) {
      depthExceededMessages.set(s.agentName, s.maxDepthMessage);
    }
  }

  const availableSubagents = subagents.filter(
    (s) => !isDepthExceeded(s) || depthExceededMessages.has(s.agentName),
  );

  // The handler resolves a call to the *first* matching config while the
  // name-keyed hook, sandbox and browser maps keep the *last*, so a
  // duplicate silently runs one subagent's workflow with another's
  // lifecycle.
  const seenNames = new Set<string>();
  for (const s of subagents) {
    if (seenNames.has(s.agentName)) {
      throw new Error(
        `Duplicate subagent agentName "${s.agentName}" — each subagent must have a unique name`,
      );
    }
    seenNames.add(s.agentName);
  }

  if (availableSubagents.length === 0) return null;

  const getEnabled = (): SubagentConfig[] =>
    availableSubagents.filter((s) =>
      typeof s.enabled === 'function' ? s.enabled() : (s.enabled ?? true),
    );

  // Hooks observe an actual subagent run, so a depth-exceeded subagent that
  // only ever answers with its `maxDepthMessage` registers none.
  const subagentHooksMap = new Map<string, SubagentHooks>();
  for (const s of availableSubagents) {
    if (s.hooks && !depthExceededMessages.has(s.agentName)) {
      subagentHooksMap.set(s.agentName, s.hooks);
    }
  }

  const {
    handler: spawnHandler,
    destroySubagentSandboxes,
    cleanupSubagentSnapshots,
    destroySubagentBrowsers,
    backgroundSubagents,
    cancelBackgroundSubagents,
  } = createSubagentHandler(availableSubagents, options);

  const toolOptions: SubagentToolOptions | undefined = options?.background
    ? { background: true }
    : undefined;

  /**
   * A background launch's success hook fires from the handler's continuation
   * when the child finishes, so the router — which only sees the launch
   * return — must not fire it too. The failure hook is left alone: a throw
   * reaching the router is a failed launch, not a failed child.
   */
  const isBackgroundLaunch = (args: unknown): boolean =>
    (args as SubagentArgs | undefined)?.background === true;

  const handler: typeof spawnHandler =
    depthExceededMessages.size === 0
      ? spawnHandler
      : async (args, context) => {
          const message = depthExceededMessages.get(args.subagent);
          if (message !== undefined) {
            return { toolResponse: message, data: null };
          }
          return spawnHandler(args, context);
        };

  const toolRegistrations: ToolMap[string][] = availableSubagents.map(
    (config) => {
      const agentHooks = subagentHooksMap.get(config.agentName);
      return {
        name: config.agentName,
        enabled: (): boolean =>
          getEnabled().some((s) => s.agentName === config.agentName),
        description: (): string =>
          createSubagentAgentTool(config, toolOptions).description,
        schema: (): z.ZodType =>
          createSubagentAgentTool(config, toolOptions).schema,
        handler: (args: { description: string; [key: string]: unknown }, ctx) =>
          handler({ ...args, subagent: config.agentName }, ctx),
        // A background launch has done nothing yet; the handler refreshes
        // when the child completes.
        ...(config.refreshFileTree && {
          refreshFileTree: ({ args }: { args: unknown }): boolean =>
            !isBackgroundLaunch(args),
        }),
        ...(config.notifyFileChanges && {
          notifyFileChanges: ({ args }: { args: unknown }): boolean =>
            !isBackgroundLaunch(args),
        }),
        ...(config.sidecarContext && {
          sidecarContext: ({
            args,
            result,
          }: {
            args: SubagentArgs;
            result: unknown;
          }): string | null | undefined =>
            isBackgroundLaunch(args)
              ? undefined
              : config.sidecarContext?.({
                  args: { ...args, subagent: config.agentName },
                  result,
                }),
        }),
        ...(config.sidecarTurn && {
          sidecarTurn: ({
            args,
            result,
          }: {
            args: SubagentArgs;
            result: unknown;
          }): SidecarTurnSettings | undefined =>
            isBackgroundLaunch(args)
              ? undefined
              : resolveSidecarTurn(config.sidecarTurn, {
                  args: { ...args, subagent: config.agentName },
                  result,
                }),
        }),
        ...(agentHooks && {
          hooks: {
            onPreToolUse: async (ctx): Promise<PreToolUseHookResult> =>
              agentHooks.onPreExecution?.(
                withSubagent(ctx, config.agentName),
              ) ?? {},
            onPostToolUseSuccess: async (ctx): Promise<void> => {
              if (isBackgroundLaunch(ctx.args)) return;
              await agentHooks.onPostExecutionSuccess?.(
                withSubagent(ctx, config.agentName),
              );
            },
            onPostToolUseFailure: async (
              ctx,
            ): Promise<PostToolUseFailureHookResult> =>
              agentHooks.onExecutionFailure?.(
                withSubagent(ctx, config.agentName),
              ) ?? {},
          } satisfies ToolHooks,
        }),
      };
    },
  );

  const waitToolRegistration: ToolMap[string] | null = options?.background
    ? {
        ...createSubagentWaitTool(),
        handler: createSubagentWaitHandler(backgroundSubagents),
      }
    : null;

  return {
    toolRegistrations,
    waitToolRegistration,
    backgroundSubagents,
    cancelBackgroundSubagents,
    destroySubagentSandboxes,
    cleanupSubagentSnapshots,
    destroySubagentBrowsers,
  };
}
