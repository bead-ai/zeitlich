import type { JsonValue } from '../../../lib/state/types.ts';
import type { ThreadStreamMessage } from '../../../lib/stream/types.ts';
import {
  type AnthropicContent,
  type AnthropicSystemContent,
  assistantStoredMessage,
  type StoredMessage,
  systemStoredMessage,
  toolResultStoredMessage,
  userStoredMessage,
} from './thread-manager.ts';

import type Anthropic from '@anthropic-ai/sdk';

/**
 * The envelope the thread store holds for a streamed message, built the way
 * the adapter's own append builds it, so a reader can keep a copy of the
 * thread from the stream alone.
 *
 * `null` when the stream did not carry enough to build it: the content was
 * over the stream's per-item cap, or a tool result arrived without its call.
 * The store has it, so a reader that gets `null` reads the thread instead.
 */
export function storedMessageFromStream(
  message: ThreadStreamMessage,
): StoredMessage | null {
  const { messageId, content, prefix, modelOnly } = message;
  if (content === undefined) return null;
  const createdAt = message.createdAt || undefined;
  switch (message.role) {
    case 'human':
      return userStoredMessage(messageId, content as AnthropicContent, {
        prefix,
        createdAt,
        modelOnly,
      });
    case 'system':
      return systemStoredMessage(
        messageId,
        content as AnthropicSystemContent,
        createdAt,
      );
    case 'assistant':
      // The workflow appends the model's whole response; its blocks are kept.
      return assistantStoredMessage(
        messageId,
        (content as Anthropic.Messages.Message).content,
        createdAt ? { createdAt } : undefined,
      );
    case 'tool':
      if (!message.toolCallId) return null;
      return toolResultStoredMessage(
        messageId,
        message.toolCallId,
        content as JsonValue,
        prefix,
        createdAt,
      );
  }
}
