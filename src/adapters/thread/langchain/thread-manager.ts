import type { JsonValue } from '../../../lib/state/types.ts';
import { createThreadManager } from '../../../lib/thread/manager.ts';
import {
  modelOnly,
  modelOnlyBlocks,
  withoutModelOnlyMark,
} from '../../../lib/thread/model-only.ts';
import type {
  ProviderThreadManager,
  ThreadManagerConfig,
  ThreadManagerHooks,
  ThreadRedis as Redis,
  UserMessageOptions,
} from '../../../lib/thread/types.ts';
import { ADAPTER_ID } from './adapter-id.ts';

import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  mapStoredMessagesToChatMessages,
  type MessageContent,
  type StoredMessage as LangChainStoredMessage,
  SystemMessage,
  ToolMessage,
} from '@langchain/core/messages';

/** SDK-native content type for LangChain human messages */
export type LangChainContent = string | MessageContent;

/** SDK-native content type for LangChain system messages */
export type LangChainSystemContent = string | MessageContent;

/** A serialized LangChain message, as the thread stores it. */
export type StoredMessage = LangChainStoredMessage & {
  /** ISO-8601 UTC timestamp when stored. Never sent to the model. */
  createdAt?: string;
};

export type LangChainThreadManagerHooks = ThreadManagerHooks<
  StoredMessage,
  BaseMessage
>;

export interface LangChainThreadManagerConfig {
  redis: Redis;
  threadId: string;
  /** Thread key, defaults to 'messages' */
  key?: string;
  hooks?: LangChainThreadManagerHooks;
  /**
   * Redis TTL for the thread's keys; defaults to 90 days. Use a shorter
   * value (hours) with a cold tier.
   */
  ttlSeconds?: number;
}

/** Prepared payload ready to send to a LangChain chat model */
export interface LangChainInvocationPayload {
  messages: BaseMessage[];
}

/** Thread manager with LangChain StoredMessage convenience helpers */
export interface LangChainThreadManager
  extends ProviderThreadManager<
    StoredMessage,
    LangChainContent,
    JsonValue,
    LangChainSystemContent
  > {
  appendAIMessage(
    id: string,
    content: string | MessageContent,
    createdAt?: string,
  ): Promise<void>;
  /**
   * The thread as chat messages. `systemPrompt`, when it has any text, is sent
   * in place of a system message stored at the start of the thread.
   */
  prepareForInvocation(options?: {
    systemPrompt?: unknown;
  }): Promise<LangChainInvocationPayload>;
}

/** Extract the unique id from a LangChain {@link StoredMessage}. */
export function storedMessageId(message: StoredMessage): string {
  if (message.type === 'tool' && message.data.tool_call_id) {
    return message.data.tool_call_id;
  }
  if (message.data.id) return message.data.id;
  throw new Error('No id found for message');
}

type ContentBlocks = Extract<MessageContent, unknown[]>;

const toBlocks = (content: MessageContent): ContentBlocks =>
  typeof content === 'string' ? [{ type: 'text', text: content }] : content;

/**
 * The content as stored: `prefix` in its own text block first. The prefix, and
 * every block of a `modelOnly` message, is the model's only.
 */
function storedContent(
  content: MessageContent,
  {
    prefix,
    modelOnly: wholeMessage,
  }: Pick<UserMessageOptions, 'prefix' | 'modelOnly'>,
): MessageContent {
  if (!prefix && !wholeMessage) return content;
  const own = toBlocks(content);
  const blocks = wholeMessage ? modelOnlyBlocks(own, wholeMessage) : own;
  return prefix
    ? [modelOnly({ type: 'text' as const, text: prefix }), ...blocks]
    : blocks;
}

/** A tool result as LangChain takes it: text or content blocks, else JSON. */
function toolContent(content: JsonValue): MessageContent {
  return typeof content === 'string' || Array.isArray(content)
    ? (content as MessageContent)
    : JSON.stringify(content);
}

function withoutModelOnlyMarks(message: BaseMessage): BaseMessage {
  if (Array.isArray(message.content)) {
    message.content = message.content.map(withoutModelOnlyMark);
  }
  return message;
}

function systemMessageFrom(systemPrompt: unknown): StoredMessage | undefined {
  const isSet =
    typeof systemPrompt === 'string'
      ? systemPrompt.trim() !== ''
      : Array.isArray(systemPrompt) && systemPrompt.length > 0;
  return isSet
    ? new SystemMessage({ content: systemPrompt as MessageContent }).toDict()
    : undefined;
}

const stored = (message: BaseMessage, createdAt?: string): StoredMessage => ({
  ...message.toDict(),
  createdAt: createdAt ?? new Date().toISOString(),
});

/**
 * Creates a LangChain-specific thread manager that stores StoredMessage
 * instances in Redis and provides convenience helpers for creating and
 * appending typed LangChain messages.
 */
export function createLangChainThreadManager(
  config: LangChainThreadManagerConfig,
): LangChainThreadManager {
  const baseConfig: ThreadManagerConfig<StoredMessage> = {
    redis: config.redis,
    threadId: config.threadId,
    key: config.key,
    idOf: storedMessageId,
    adapter: ADAPTER_ID,
    ...(config.ttlSeconds !== undefined && { ttlSeconds: config.ttlSeconds }),
  };

  const base = createThreadManager(baseConfig);

  const helpers: Omit<LangChainThreadManager, keyof typeof base> = {
    async appendUserMessage(id, content, options = {}): Promise<void> {
      await base.append([
        stored(
          new HumanMessage({ id, content: storedContent(content, options) }),
          options.createdAt,
        ),
      ]);
    },

    async appendSystemMessage(id, content, createdAt): Promise<void> {
      await base.initialize();
      await base.append([
        stored(new SystemMessage({ id, content }), createdAt),
      ]);
    },

    async appendAIMessage(id, content, createdAt): Promise<void> {
      await base.append([stored(new AIMessage({ id, content }), createdAt)]);
    },

    async appendToolResult(
      id,
      toolCallId,
      _toolName,
      content,
      prefix,
      options,
    ): Promise<void> {
      await base.append(
        [
          stored(
            new ToolMessage({
              id,
              content: storedContent(toolContent(content), { prefix }),
              tool_call_id: toolCallId,
            }),
            options?.createdAt,
          ),
        ],
        options,
      );
    },

    async prepareForInvocation({ systemPrompt } = {}) {
      const thread = await base.load();
      const { onPrepareMessage, onPreparedMessage } = config.hooks ?? {};
      const mapped = onPrepareMessage
        ? thread.map((message, i) => onPrepareMessage(message, i, thread))
        : thread;
      const system = systemMessageFrom(systemPrompt);
      const messages = mapStoredMessagesToChatMessages(
        system
          ? [system, ...mapped.slice(mapped[0]?.type === 'system' ? 1 : 0)]
          : mapped,
      );
      const prepared = onPreparedMessage
        ? messages.map((message, i) => onPreparedMessage(message, i, messages))
        : messages;
      return { messages: prepared.map(withoutModelOnlyMarks) };
    },
  };

  return Object.assign(base, helpers);
}
