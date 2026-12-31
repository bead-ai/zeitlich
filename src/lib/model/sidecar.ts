import type { AssistantMessageIds } from '../agent-run.ts';
import type { AgentObservabilityContext } from '../observability/context.ts';
import type { RunMap } from '../run-map/types.ts';
import type { RunTimelineCounts } from '../run-timeline/types.ts';
import type { SidecarEffort, SidecarNoteFields } from '../sidecar/guidance.ts';
import type { BaseAgentState, TokenUsage } from '../types.ts';
import type { ModelSettingsType } from './settings.ts';

/** What the workflow sends; the activity adds the agent's state. */
export interface SidecarActivityInput {
  observability?: AgentObservabilityContext;
  threadId: string;
  /** Redis key suffix for thread storage. Defaults to 'messages'. */
  threadKey?: string;
  agentName: string;
  /** Appended after the thread as one user message; never stored. */
  instruction: string;
  /**
   * The ids a note's problem or a finding may take, for the sidecar's tools;
   * the built-in taxonomy without. Constant for a run, so the cache holds.
   */
  categories?: readonly [string, ...string[]];
  /** What the note tool adds to its built-in fields; without, it adds none. */
  noteFields?: SidecarNoteFields;
  maxTokens?: number;
  requireTool?: string;
  /** The model's own default without. */
  effort?: SidecarEffort;
  /**
   * The assistant message the committed turn ends with. The thread is sent
   * through it and the tool results that follow it, so a later turn the
   * agent has started meanwhile is left out. Without it, or when the thread
   * no longer holds it, the thread is sent up to its last complete turn.
   */
  throughMessageId?: string;
  /**
   * The turns a note covers, ending at the committed one: the instruction
   * gets which they are, the tools they called and the agent's summarized
   * reasoning in them.
   */
  reasoningTurns?: number;
  /**
   * Append to the instruction which turn numbers the assistant messages sent
   * carry, for the final call: a compaction or a fork's copied prefix makes
   * them differ from a count over what is sent.
   */
  numberTurns?: boolean;
  /** Also compile the map and counts of the thread, for the final call. */
  withMap?: boolean;
  /**
   * This thread's own turns, for one that holds a copied prefix (a fork):
   * `turns` counts from `first`, and with `withMap` the map covers the range.
   * The inspection tools cut a fork the same way, so numbers and refs agree.
   */
  scope?: AssistantMessageIds;
  /** The sidecar config's `modelSettings`, for an invoker that picks its model by them. */
  modelSettings?: ModelSettingsType;
}

/**
 * What an invoker gets: the agent's state carries the system prompt and the
 * tool definitions, so the request's prefix is the agent's own and the cheap
 * model's cache follows the thread call after call.
 */
export interface SidecarRequest extends SidecarActivityInput {
  state: Pick<BaseAgentState, 'systemPrompt' | 'tools'>;
  /**
   * The stored messages of a thread read from the archive; the hot tier is
   * read without them. Never sent from a workflow, whose history would carry
   * the whole thread.
   */
  messages?: readonly string[];
}

export interface SidecarResponse {
  text: string;
  /** The first call the answer made to one of the sidecar's own tools. */
  toolCall?: { name: string; input: unknown };
  /** Assistant messages in what was sent, from `scope.first` when given: the turn the note ends at. */
  turns: number;
  /** Characters of summarized reasoning in the turns `reasoningTurns` asked for, before any was cut to fit the instruction. */
  reasoningChars?: number;
  /** The model that answered, as `<provider>:<model>`. */
  model?: string;
  usage?: TokenUsage;
  map?: RunMap;
  counts?: RunTimelineCounts;
}

/** An adapter's sidecar call over its own thread envelope and provider client. */
export type SidecarInvoker = (
  request: SidecarRequest,
) => Promise<SidecarResponse>;

/** The activity the session calls, proxied by `proxySidecar`. */
export type SidecarActivity = (
  input: SidecarActivityInput,
) => Promise<SidecarResponse>;
