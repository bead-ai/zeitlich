import type { SubagentConfig } from './types.ts';

import { z } from 'zod';

/** Fields reserved on a per-agent tool (the tool name is the agent). */
const AGENT_RESERVED_FIELD_KEYS = [
  'description',
  'prompt',
  'threadId',
  'background',
] as const;

/**
 * Declared here rather than in `wait-tool.ts` so this module can name it in a
 * tool description without an import cycle.
 */
export const SUBAGENT_WAIT_TOOL_NAME = 'SubagentWait' as const;

/**
 * With `background` absent or false, every string and schema this module
 * produces is byte-identical to the pre-feature output, so a forked session's
 * prompt prefix still matches its parent's and keeps the cache.
 */
export interface SubagentToolOptions {
  background?: boolean;
}

const BACKGROUND_FIELD_DESCRIPTION =
  'Launch in the background and return a task id immediately instead of waiting for the result';

function backgroundDescriptionNote(): string {
  return `

# Background execution

Set \`background: true\` to launch this subagent without waiting for it. The call returns a task id straight away and you keep taking turns while it runs. Launch several subagents this way to run them at the same time.

You learn a background subagent's result in one of two ways:
- it arrives on its own as a \`<subagent-notification>\` message once the subagent finishes, or
- you call \`${SUBAGENT_WAIT_TOOL_NAME}\` with its task id (or with no ids, to wait for all of them).

You do not need to wait before ending your turn — anything still running is waited for automatically, and you get another turn to use the results.`;
}

/**
 * The continuation field, shared by every per-agent tool that supports it.
 *
 * Accepts an omitted value as well as an explicit `null`, both of which mean
 * "start a new thread". A plain `.nullable()` is required in JSON Schema, and
 * a model that fills it in on one call in a parallel batch and drops it on the
 * next loses the whole call to a parse error — silently turning a fan-out into
 * a single subagent run. The handler already reads it as `args.threadId ?? …`.
 */
function threadIdField(): z.ZodType {
  return z
    .string()
    .nullish()
    .describe(
      'Thread ID to continue an existing conversation from the same subagent. Omit it or pass null to start a new one',
    );
}

/** Continuation note appended to an agent's description. */
function agentCatalogNotes(s: SubagentConfig): string {
  return s.thread && s.thread !== 'new'
    ? '\n*(Supports thread continuation — pass a threadId to resume a previous conversation)*'
    : '';
}

/**
 * Creates a dedicated tool for one subagent, named `config.agentName`, with
 * that agent's own top-level object schema. Params are declared as-is
 * (required stays required). `prompt` is a required field, and is left out
 * of the schema entirely when `requirePrompt === false`. `threadId` is
 * included only when the agent supports continuation.
 *
 * `subagent` is not a field — the tool name is the agent.
 *
 * @throws If a params key collides with `description` / `prompt` / `threadId`.
 */
export function createSubagentAgentTool(
  config: SubagentConfig,
  options?: SubagentToolOptions,
): {
  readonly name: string;
  readonly description: string;
  readonly schema: z.ZodType;
} {
  if (config.paramsSchema) {
    for (const key of Object.keys(config.paramsSchema.shape)) {
      if ((AGENT_RESERVED_FIELD_KEYS as readonly string[]).includes(key)) {
        throw new Error(
          `Subagent "${config.agentName}" paramsSchema key "${key}" collides with a reserved Subagent tool field`,
        );
      }
    }
  }

  const allowsContinuation = Boolean(config.thread && config.thread !== 'new');
  const promptField =
    config.requirePrompt === false
      ? undefined
      : z.string().describe('The task for the agent to perform');

  const baseSchema = z.object({
    description: z
      .string()
      .describe('A short (3-5 word) description of the task'),
    ...(promptField && { prompt: promptField }),
    ...(options?.background && {
      background: z.boolean().optional().describe(BACKGROUND_FIELD_DESCRIPTION),
    }),
    ...(allowsContinuation && {
      threadId: threadIdField(),
    }),
  });

  const schema = config.paramsSchema
    ? baseSchema.and(config.paramsSchema)
    : baseSchema;

  const background = options?.background ? backgroundDescriptionNote() : '';

  return {
    name: config.agentName,
    description: `${config.description}${agentCatalogNotes(config)}${background}`,
    schema,
  } as const;
}

/**
 * Subagent tool args type (when subagent names are not known at compile time).
 * Agent-specific params arrive as additional top-level keys, validated against
 * the owning agent's `paramsSchema` when the tool call is parsed.
 * `prompt` is optional at the type level; agents with `requirePrompt: false`
 * take none, and validation requires it for everyone else.
 *
 * `subagent` is injected by the registration when routing a named-tool call
 * into the shared handler, and is present on lifecycle-hook args.
 */
export interface SubagentArgs {
  subagent: string;
  description: string;
  prompt?: string;
  threadId?: string | null;
  /** Only offered when the session sets `subagentBackground`. */
  background?: boolean;
  [key: string]: unknown;
}
