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
import { ADAPTER_ID } from './adapter-id.ts';

import type { Responses } from 'openai/resources/responses/responses';

/** SDK-native content type for OpenAI human messages. */
export type OpenAiContent = string | Responses.ResponseInputMessageContentList;

/** SDK-native content type for OpenAI system prompts. */
export type OpenAiSystemContent = string;

/**
 * A Responses input item with a unique ID for idempotent Redis storage.
 *
 * Unlike Anthropic's alternating user/assistant turns, the Responses API takes
 * one flat list, in which a tool call and its output are items in their own
 * right rather than blocks inside a message. Nothing needs merging on the way
 * out as a result — the stored order is the wire order.
 */
export interface StoredItem {
  id: string;
  item: Responses.ResponseInputItem;
  /**
   * The system prompt, which the Responses API takes as top-level
   * `instructions` rather than as an input item. Stored inline under a
   * message-shaped placeholder so the thread stays one list, and lifted back
   * out by `prepareForInvocation`.
   */
  isSystem?: boolean;
  /** ISO-8601 UTC timestamp when stored. Never sent to the model. */
  createdAt?: string;
  /**
   * On a tool result: text the model reads before the output (a file-change
   * notice). Kept apart, because the output is one string, so a reader is
   * not shown it.
   */
  notice?: string;
}

export type OpenAiThreadManagerHooks = ThreadManagerHooks<
  StoredItem,
  Responses.ResponseInputItem
>;

export interface OpenAiThreadManagerConfig {
  redis: Redis;
  threadId: string;
  /** Thread key, defaults to 'messages' */
  key?: string;
  hooks?: OpenAiThreadManagerHooks;
  /**
   * Redis TTL for the thread's keys; defaults to 90 days. Use a shorter
   * value (hours) with a cold tier.
   */
  ttlSeconds?: number;
}

/** Prepared payload ready to send to the Responses API. */
export interface OpenAiInvocationPayload {
  input: Responses.ResponseInput;
  instructions?: string;
}

/** Thread manager with Responses-item convenience helpers. */
export interface OpenAiThreadManager
  extends ProviderThreadManager<
    StoredItem,
    OpenAiContent,
    JsonValue,
    OpenAiSystemContent
  > {
  appendAssistantItems(
    id: string,
    items: Responses.ResponseOutputItem[],
    createdAt?: string,
  ): Promise<void>;
  prepareForInvocation(): Promise<OpenAiInvocationPayload>;
}

/** The item as the model reads it, with a tool result's notice ahead of its output. */
function withNotice({ item, notice }: StoredItem): Responses.ResponseInputItem {
  if (!notice || item.type !== 'function_call_output') return item;
  return { ...item, output: `${notice}\n\n${String(item.output)}` };
}

/** Extract the unique id from a {@link StoredItem}. */
export function storedItemId(item: StoredItem): string {
  return item.id;
}

/**
 * The user content as stored: `prefix` in its own input text first. The
 * prefix, and every part of a `modelOnly` message, is the model's only.
 */
function storedUserContent(
  content: OpenAiContent,
  { prefix, modelOnly: wholeMessage }: UserMessageOptions,
): OpenAiContent {
  if (!prefix && !wholeMessage) return content;
  const own: Responses.ResponseInputMessageContentList =
    typeof content === 'string'
      ? [{ type: 'input_text', text: content }]
      : content;
  const parts = wholeMessage ? modelOnlyBlocks(own, wholeMessage) : own;
  return prefix
    ? [modelOnly({ type: 'input_text' as const, text: prefix }), ...parts]
    : parts;
}

function withoutModelOnlyMarks(
  item: Responses.ResponseInputItem,
): Responses.ResponseInputItem {
  if (!('content' in item) || !Array.isArray(item.content)) return item;
  return {
    ...item,
    content: item.content.map(withoutModelOnlyMark),
  } as Responses.ResponseInputItem;
}

/**
 * A tool result is a string on the wire: `function_call_output.output` takes
 * no structured form.
 *
 * An array of text-bearing blocks — what a handler written for an API that
 * accepts block content returns — is flattened to its text, so the model reads
 * the result rather than a JSON rendering of the envelope around it. Anything
 * else is JSON-encoded, which keeps a genuinely structured result intact.
 */
function toOutputString(content: JsonValue): string {
  if (typeof content === 'string') return content;

  // A block list is an array whose every element is a tagged object. Blocks
  // carrying no text — a cache breakpoint, say — are dropped rather than
  // rendered, which is what keeps the model reading prose. An array of plain
  // data objects fails the `type` test and is encoded whole.
  if (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every(
      (block) =>
        typeof block === 'object' &&
        block !== null &&
        !Array.isArray(block) &&
        typeof (block as { type?: unknown }).type === 'string',
    )
  ) {
    return content
      .map((block) => (block as { text?: unknown }).text)
      .filter((text): text is string => typeof text === 'string')
      .join('\n');
  }

  return JSON.stringify(content);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Content written for Bedrock Converse (`text` blocks, `cachePoint`
 * breakpoints) is stored as written and rewritten per invocation: `text`
 * becomes the Responses API's `input_text`, and `cachePoint` is dropped, since
 * the API caches the prompt prefix without breakpoints.
 */
function toResponsesContent(stored: StoredItem): StoredItem {
  const { item } = stored;
  if (!isRecord(item) || !('content' in item)) return stored;
  const { content } = item as { content: unknown };
  if (!Array.isArray(content)) return stored;
  const translated = content.flatMap((block: unknown) => {
    if (!isRecord(block)) return [block];
    if (block.type === 'cachePoint') return [];
    if (block.type === 'text' && typeof block.text === 'string') {
      return [{ type: 'input_text', text: block.text }];
    }
    return [block];
  });
  return {
    ...stored,
    item: { ...item, content: translated } as StoredItem['item'],
  };
}

/**
 * Creates an OpenAI-specific thread manager that stores StoredItem instances
 * in Redis and provides convenience helpers for creating and appending typed
 * items.
 */
export function createOpenAiThreadManager(
  config: OpenAiThreadManagerConfig,
): OpenAiThreadManager {
  const baseConfig: ThreadManagerConfig<StoredItem> = {
    redis: config.redis,
    threadId: config.threadId,
    key: config.key,
    idOf: storedItemId,
    adapter: ADAPTER_ID,
    ...(config.ttlSeconds !== undefined && { ttlSeconds: config.ttlSeconds }),
  };

  const base = createThreadManager(baseConfig);

  const helpers: Omit<OpenAiThreadManager, keyof typeof base> = {
    async appendUserMessage(
      id: string,
      content: OpenAiContent,
      options: UserMessageOptions = {},
    ): Promise<void> {
      await base.append([
        {
          id,
          item: {
            role: 'user',
            content: storedUserContent(content, options),
          },
          createdAt: options.createdAt ?? new Date().toISOString(),
        },
      ]);
    },

    async appendSystemMessage(
      id: string,
      content: OpenAiSystemContent,
      createdAt?: string,
    ): Promise<void> {
      await base.initialize();
      await base.append([
        {
          id,
          // Stored under a developer-role placeholder to satisfy the input-item
          // shape; the `isSystem` flag steers extraction in
          // prepareForInvocation.
          item: { role: 'developer', content },
          isSystem: true,
          createdAt: createdAt ?? new Date().toISOString(),
        },
      ]);
    },

    async appendAssistantItems(
      id: string,
      items: Responses.ResponseOutputItem[],
      createdAt?: string,
    ): Promise<void> {
      const storedAt = createdAt ?? new Date().toISOString();
      // Every output item is round-tripped, reasoning included: the Responses
      // API rejects a `function_call` whose preceding reasoning item was
      // dropped, so a filtered thread breaks on the next turn rather than here.
      await base.append(
        items.map((item, index) => ({
          // One assistant turn is several items, and each needs its own id for
          // the dedup markers to work. Suffixed rather than hashed so
          // `truncateFromId` on the turn's first id still finds it.
          id: index === 0 ? id : `${id}:${index}`,
          item: item as Responses.ResponseInputItem,
          createdAt: storedAt,
        })),
      );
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
          {
            id,
            item: {
              type: 'function_call_output',
              call_id: toolCallId,
              output: toOutputString(content),
            },
            ...(prefix && { notice: prefix }),
            createdAt: options?.createdAt ?? new Date().toISOString(),
          },
        ],
        options,
      );
    },

    async prepareForInvocation(): Promise<OpenAiInvocationPayload> {
      const stored = (await base.load()).map(toResponsesContent);
      const { onPrepareMessage, onPreparedMessage } = config.hooks ?? {};
      const mapped = onPrepareMessage
        ? stored.map((msg, i) => onPrepareMessage(msg, i, stored))
        : stored;

      let instructions: string | undefined;
      const input: Responses.ResponseInput = [];

      for (const entry of mapped) {
        if (entry.isSystem) {
          const { content } = entry.item as { content?: unknown };
          if (typeof content === 'string') instructions = content;
        } else {
          input.push(withNotice(entry));
        }
      }

      const prepared = onPreparedMessage
        ? input.map((item, i) => onPreparedMessage(item, i, input))
        : input;
      return {
        input: prepared.map(withoutModelOnlyMarks),
        ...(instructions !== undefined && { instructions }),
      };
    },
  };

  return Object.assign(base, helpers);
}
