import type { ToolHandlerResponse } from '../tool-router/index.ts';
import type {
  BackgroundSubagentRegistry,
  SettledBackgroundSubagent,
  SubagentWaitArgs,
} from './background.ts';
import { formatSubagentWaitResponse } from './background.ts';
import { SUBAGENT_WAIT_TOOL_NAME } from './tool.ts';

import { z } from 'zod';

export { SUBAGENT_WAIT_TOOL_NAME };

const WAIT_TOOL_DESCRIPTION = `Waits for subagents launched with \`background: true\` and returns their results.

Pass \`taskIds\` to wait for specific tasks, or omit it to wait for every background subagent that is still running. Results you have already been told about in a notification are only returned when you ask for their task ids explicitly.

A subagent that failed is reported as a failed result here rather than failing this call, so one failure never hides its siblings' results.`;

export function createSubagentWaitTool(): {
  readonly name: typeof SUBAGENT_WAIT_TOOL_NAME;
  readonly description: string;
  readonly schema: z.ZodType;
} {
  return {
    name: SUBAGENT_WAIT_TOOL_NAME,
    description: WAIT_TOOL_DESCRIPTION,
    schema: z.object({
      taskIds: z
        .array(z.string())
        .optional()
        .describe(
          'Task ids to wait for. Omit to wait for all background subagents that are still running.',
        ),
    }),
  } as const;
}

/**
 * Never throws for a model-facing condition: an unknown id and a failed child
 * are both reported in the response, because a throw becomes a generic tool
 * error and loses every sibling's result.
 */
export function createSubagentWaitHandler(
  registry: BackgroundSubagentRegistry,
): (
  args: SubagentWaitArgs,
) => Promise<ToolHandlerResponse<SettledBackgroundSubagent[]>> {
  return async (args) => {
    const requested = args.taskIds;

    if (requested && requested.length > 0) {
      await registry.awaitSettled(requested);
      const { found, unknown } = registry.take(requested);
      return {
        toolResponse: formatSubagentWaitResponse({
          found,
          unknown,
          knownIds: registry.knownIds(),
        }),
        data: found,
      };
    }

    if (!registry.hasPending() && !registry.hasUnreported()) {
      return {
        toolResponse: 'No background subagents are pending.',
        data: [],
      };
    }

    await registry.awaitPending();
    const found = registry.takeUnreported();
    return {
      toolResponse:
        found.length > 0
          ? formatSubagentWaitResponse({
              found,
              unknown: [],
              knownIds: registry.knownIds(),
            })
          : 'No background subagents are pending.',
      data: found,
    };
  };
}
