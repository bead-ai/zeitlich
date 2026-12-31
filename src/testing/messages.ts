/**
 * SDK-shaped assistant messages for scripted turns.
 *
 * A session treats `message` opaquely, but a workflow body may read
 * `finalMessage.content`, and the thread transcript stores whatever the model
 * activity returned. Building the real shape keeps those readers honest and
 * keeps `rawToolCalls` and the message's own tool blocks in agreement. The
 * builders live with their adapters, where provider SDK types are allowed.
 */

import type { RawToolCall } from '../lib/tool-router/types.ts';
import type { TokenUsage } from '../lib/types.ts';

export {
  type AnthropicMessage,
  anthropicMessage,
} from '../adapters/thread/anthropic/scripted-message.ts';

export interface ScriptedToolCall {
  name: string;
  args: Record<string, unknown>;
  /** Defaults to `toolu_<call>_<index>`; set it when a test asserts on tool-result ids. */
  id?: string;
  /** Marks the call as cut off by the output limit, which the session answers with an error instead of running it. */
  incomplete?: boolean;
}

/** A scripted turn's content, before it is shaped into a provider message. */
export interface ScriptedContent {
  text?: string;
  toolCalls?: (ScriptedToolCall & { id: string })[];
  usage?: TokenUsage;
}

/** The `rawToolCalls` a scripted turn's calls become, as the real invokers derive them. */
export function toRawToolCalls(
  toolCalls: readonly (ScriptedToolCall & { id: string })[],
): RawToolCall[] {
  return toolCalls.map((call) => ({
    id: call.id,
    name: call.name,
    args: call.args,
    ...(call.incomplete && { incomplete: true }),
  }));
}
