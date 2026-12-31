/**
 * An Anthropic `Message` for a scripted turn, for `zeitlich/testing`.
 * Shaped the way `createAnthropicModelInvoker` returns one, so a workflow body
 * reading `finalMessage.content` and the thread transcript see the real shape.
 */

import type { ScriptedContent } from '../../../testing/messages.ts';

import type Anthropic from '@anthropic-ai/sdk';

export type AnthropicMessage = Anthropic.Messages.Message;

export function anthropicMessage(
  content: ScriptedContent,
  options: { id?: string; model?: string } = {},
): Anthropic.Messages.Message {
  const toolCalls = content.toolCalls ?? [];
  const blocks: Anthropic.Messages.ContentBlock[] = [];
  if (content.text !== undefined && content.text !== '') {
    blocks.push({ type: 'text', text: content.text, citations: null });
  }
  for (const call of toolCalls) {
    blocks.push({
      type: 'tool_use',
      id: call.id,
      name: call.name,
      input: call.args,
      caller: { type: 'direct' },
    });
  }
  return {
    id: options.id ?? 'msg_scripted',
    type: 'message',
    role: 'assistant',
    model: options.model ?? 'scripted',
    content: blocks,
    stop_reason: toolCalls.length > 0 ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: content.usage?.inputTokens ?? 0,
      output_tokens: content.usage?.outputTokens ?? 0,
      cache_creation_input_tokens: content.usage?.cachedWriteTokens ?? null,
      cache_read_input_tokens: content.usage?.cachedReadTokens ?? null,
      server_tool_use: null,
      service_tier: null,
    } as Anthropic.Messages.Usage,
  } as Anthropic.Messages.Message;
}
