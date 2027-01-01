import type { JsonValue } from '../../../lib/state/types.ts';
import { createThreadManager } from '../../../lib/thread/manager.ts';
import {
  modelOnly,
  modelOnlyBlocks,
  withoutModelOnlyMark,
} from '../../../lib/thread/model-only.ts';
import type {
  ProviderThreadManager,
  ThreadRedis as Redis,
  ThreadManagerConfig,
  ThreadManagerHooks,
  UserMessageOptions,
} from '../../../lib/thread/types.ts';
import type { TokenUsage } from '../../../lib/types.ts';
import { ADAPTER_ID } from './adapter-id.ts';
import { translateCachePoints } from './cache-point.ts';

import type Anthropic from '@anthropic-ai/sdk';

/** SDK-native content type for Anthropic human messages */
export type AnthropicContent = string | Anthropic.Messages.ContentBlockParam[];

/** SDK-native content type for Anthropic system prompts (supports cache_control blocks) */
export type AnthropicSystemContent =
  string | Anthropic.Messages.TextBlockParam[];

/** A MessageParam with a unique ID for idempotent Redis storage */
export interface StoredMessage {
  id: string;
  message: Anthropic.Messages.MessageParam;
  /** System messages are stored separately since Anthropic passes them via config */
  isSystem?: boolean;
  /** ISO-8601 UTC timestamp when stored. Never sent to the model. */
  createdAt?: string;
  /** On an assistant message: what the model call that wrote it spent. Never sent to the model. */
  usage?: TokenUsage;
  /** On an assistant message: the model that wrote it, as `<provider>:<model>`. */
  model?: string;
  /** On an assistant message: the context edits the server applied before it. Never sent. */
  contextManagement?: Anthropic.Beta.Messages.BetaContextManagementResponse;
}

export type AnthropicThreadManagerHooks = ThreadManagerHooks<
  StoredMessage,
  Anthropic.Messages.MessageParam
>;

export interface AnthropicThreadManagerConfig {
  redis: Redis;
  threadId: string;
  /** Thread key, defaults to 'messages' */
  key?: string;
  hooks?: AnthropicThreadManagerHooks;
  /**
   * Redis TTL for the thread's keys; defaults to 90 days. Use a shorter
   * value (hours) with a cold tier.
   */
  ttlSeconds?: number;
}

/** Prepared payload ready to send to the Anthropic API */
export interface AnthropicInvocationPayload {
  messages: Anthropic.Messages.MessageParam[];
  system?: string | Anthropic.Messages.TextBlockParam[];
}

/** Thread manager with Anthropic MessageParam convenience helpers */
export interface AnthropicThreadManager
  extends ProviderThreadManager<
    StoredMessage,
    AnthropicContent,
    JsonValue,
    AnthropicSystemContent
  > {
  appendAssistantMessage(
    id: string,
    content: Anthropic.Messages.ContentBlock[],
    call?: Pick<
      StoredMessage,
      'usage' | 'model' | 'contextManagement' | 'createdAt'
    >,
  ): Promise<void>;
  /** `stored` stands in for the thread's messages, for a caller that has cut them. */
  prepareForInvocation(
    stored?: StoredMessage[],
  ): Promise<AnthropicInvocationPayload>;
}

/** Extract the unique id from a {@link StoredMessage}. */
export function storedMessageId(msg: StoredMessage): string {
  return msg.id;
}

/** Normalise content into an array of ContentBlockParam */
function toContentBlocks(
  content: AnthropicContent,
): Anthropic.Messages.ContentBlockParam[] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  return content;
}

const prefixBlock = (prefix: string): Anthropic.Messages.TextBlockParam =>
  modelOnly({ type: 'text', text: prefix });

/** Put `prefix` in its own text block ahead of the tool result content. */
function withToolResultPrefix(
  content: Anthropic.Messages.ToolResultBlockParam['content'],
  prefix: string | undefined,
): Anthropic.Messages.ToolResultBlockParam['content'] {
  if (!prefix) return content;
  const block = prefixBlock(prefix);
  if (content === undefined) return [block];
  if (typeof content === 'string') {
    return [block, { type: 'text', text: content }];
  }
  return [block, ...content];
}

/**
 * The envelope a user message is stored as, `prefix` in its own block first.
 * The prefix, and every block of a `modelOnly` message, is the model's only.
 */
export function userStoredMessage(
  id: string,
  content: AnthropicContent,
  { prefix, createdAt, modelOnly: wholeMessage }: UserMessageOptions = {},
): StoredMessage {
  const own = toContentBlocks(content);
  const blocks = wholeMessage ? modelOnlyBlocks(own, wholeMessage) : own;
  return {
    id,
    message: {
      role: 'user',
      content: prefix ? [prefixBlock(prefix), ...blocks] : blocks,
    },
    ...(createdAt && { createdAt }),
  };
}

export function systemStoredMessage(
  id: string,
  content: AnthropicSystemContent,
  createdAt?: string,
): StoredMessage {
  return {
    id,
    // Stored under a user-role placeholder to satisfy the MessageParam
    // shape; the `isSystem` flag steers extraction in prepareForInvocation.
    message: {
      role: 'user',
      content: content as Anthropic.Messages.MessageParam['content'],
    },
    isSystem: true,
    ...(createdAt && { createdAt }),
  };
}

export function assistantStoredMessage(
  id: string,
  content: Anthropic.Messages.ContentBlock[],
  call?: Pick<
    StoredMessage,
    'usage' | 'model' | 'contextManagement' | 'createdAt'
  >,
): StoredMessage {
  return {
    id,
    message: {
      role: 'assistant',
      content: content as unknown as Anthropic.Messages.ContentBlockParam[],
    },
    ...(call?.createdAt && { createdAt: call.createdAt }),
    ...(call?.usage && { usage: call.usage }),
    ...(call?.model && { model: call.model }),
    ...(call?.contextManagement && {
      contextManagement: call.contextManagement,
    }),
  };
}

export function toolResultStoredMessage(
  id: string,
  toolCallId: string,
  content: JsonValue,
  prefix?: string,
  createdAt?: string,
): StoredMessage {
  const toolContent = withToolResultPrefix(
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? (content as unknown as Anthropic.Messages.ToolResultBlockParam['content'])
        : JSON.stringify(content),
    prefix,
  );
  return {
    id,
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result' as const,
          tool_use_id: toolCallId,
          content: toolContent,
        },
      ],
    },
    ...(createdAt && { createdAt }),
  };
}

function withoutModelOnlyMarks(
  message: Anthropic.Messages.MessageParam,
): Anthropic.Messages.MessageParam {
  if (!Array.isArray(message.content)) return message;
  const content = message.content.map((block) => {
    const unmarked = withoutModelOnlyMark(block);
    return unmarked.type === 'tool_result' && Array.isArray(unmarked.content)
      ? { ...unmarked, content: unmarked.content.map(withoutModelOnlyMark) }
      : unmarked;
  });
  return { ...message, content } as Anthropic.Messages.MessageParam;
}

/**
 * Merge consecutive messages with the same role.
 * The Anthropic API requires alternating user/assistant turns; without
 * merging, multiple sequential tool-result messages would violate this.
 */
function mergeConsecutiveMessages(
  messages: Anthropic.Messages.MessageParam[],
): Anthropic.Messages.MessageParam[] {
  const merged: Anthropic.Messages.MessageParam[] = [];
  for (const message of messages) {
    const last = merged[merged.length - 1];
    if (last && last.role === message.role) {
      merged[merged.length - 1] = mergeMessageContent(last, message);
    } else {
      merged.push(copyMessage(message));
    }
  }
  return merged;
}

function copyMessage(
  message: Anthropic.Messages.MessageParam,
): Anthropic.Messages.MessageParam {
  if (!Array.isArray(message.content)) return { ...message };
  // Copy inside each role so the cloned content stays assignable to that
  // role. A system turn rejects every block that is not text.
  if (message.role === 'system') {
    return { ...message, content: [...message.content] };
  }
  return { ...message, content: [...message.content] };
}

function mergeMessageContent(
  last: Anthropic.Messages.MessageParam,
  message: Anthropic.Messages.MessageParam,
): Anthropic.Messages.MessageParam {
  if (last.role === 'system' && message.role === 'system') {
    return {
      role: 'system',
      content: [...textBlocks(last.content), ...textBlocks(message.content)],
    };
  }
  if (last.role === 'user' && message.role === 'user') {
    return {
      role: 'user',
      content: [
        ...contentBlocks(last.content),
        ...contentBlocks(message.content),
      ],
    };
  }
  if (last.role === 'assistant' && message.role === 'assistant') {
    return {
      role: 'assistant',
      content: [
        ...contentBlocks(last.content),
        ...contentBlocks(message.content),
      ],
    };
  }
  return message;
}

function contentBlocks(
  content: Anthropic.Messages.MessageContentParam,
): Anthropic.Messages.ContentBlockParam[] {
  return typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : content;
}

function textBlocks(
  content: string | Anthropic.Messages.TextBlockParam[],
): Anthropic.Messages.TextBlockParam[] {
  return typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : content;
}

/**
 * Creates an Anthropic-specific thread manager that stores StoredMessage
 * instances in Redis and provides convenience helpers for creating and
 * appending typed messages.
 */
export function createAnthropicThreadManager(
  config: AnthropicThreadManagerConfig,
): AnthropicThreadManager {
  const baseConfig: ThreadManagerConfig<StoredMessage> = {
    redis: config.redis,
    threadId: config.threadId,
    key: config.key,
    idOf: storedMessageId,
    adapter: ADAPTER_ID,
    ...(config.ttlSeconds !== undefined && { ttlSeconds: config.ttlSeconds }),
  };

  const base = createThreadManager(baseConfig);

  const helpers: Omit<AnthropicThreadManager, keyof typeof base> = {
    async appendUserMessage(
      id: string,
      content: AnthropicContent,
      options?: UserMessageOptions,
    ): Promise<void> {
      await base.append([
        userStoredMessage(id, content, {
          ...options,
          createdAt: options?.createdAt ?? new Date().toISOString(),
        }),
      ]);
    },

    async appendSystemMessage(
      id: string,
      content: AnthropicSystemContent,
      createdAt?: string,
    ): Promise<void> {
      await base.initialize();
      await base.append([
        systemStoredMessage(id, content, createdAt ?? new Date().toISOString()),
      ]);
    },

    async appendAssistantMessage(
      id: string,
      content: Anthropic.Messages.ContentBlock[],
      call?: Pick<
        StoredMessage,
        'usage' | 'model' | 'contextManagement' | 'createdAt'
      >,
    ): Promise<void> {
      await base.append([
        assistantStoredMessage(id, content, {
          ...call,
          createdAt: call?.createdAt ?? new Date().toISOString(),
        }),
      ]);
    },

    async appendToolResult(
      id: string,
      toolCallId: string,
      _toolName: string,
      content: JsonValue,
      prefix?: string,
      options?: { overwrite?: boolean; createdAt?: string },
    ): Promise<void> {
      await base.append(
        [
          toolResultStoredMessage(
            id,
            toolCallId,
            content,
            prefix,
            options?.createdAt ?? new Date().toISOString(),
          ),
        ],
        options,
      );
    },

    async prepareForInvocation(
      preloaded?: StoredMessage[],
    ): Promise<AnthropicInvocationPayload> {
      const stored = (preloaded ?? (await base.load())).map(
        translateCachePoints,
      );
      const { onPrepareMessage, onPreparedMessage } = config.hooks ?? {};
      const mapped = onPrepareMessage
        ? stored.map((msg, i) => onPrepareMessage(msg, i, stored))
        : stored;

      let system: string | Anthropic.Messages.TextBlockParam[] | undefined;
      const conversationMessages: Anthropic.Messages.MessageParam[] = [];

      for (const item of mapped) {
        if (item.isSystem) {
          system = item.message.content as
            | string
            | Anthropic.Messages.TextBlockParam[];
        } else {
          conversationMessages.push(item.message);
        }
      }

      const messages = mergeConsecutiveMessages(conversationMessages);
      const prepared = onPreparedMessage
        ? messages.map((msg, i) => onPreparedMessage(msg, i, messages))
        : messages;
      return {
        messages: prepared.map(withoutModelOnlyMarks),
        ...(system ? { system } : {}),
      };
    },
  };

  return Object.assign(base, helpers);
}
