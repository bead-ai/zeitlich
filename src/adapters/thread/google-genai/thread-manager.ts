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
import type { GoogleGenAiToolResponse } from './activities.ts';
import { ADAPTER_ID } from './adapter-id.ts';
import { toGoogleParts } from './content-blocks.ts';

import type {
  Content,
  FunctionResponse,
  FunctionResponsePart,
  Part,
} from '@google/genai';

/** SDK-native content type for Google GenAI human messages */
export type GoogleGenAiContent = string | Part[];

/** SDK-native content type for Google GenAI system instructions */
export type GoogleGenAiSystemContent = string | Part[];

/**
 * A shared system prompt may carry Bedrock Converse blocks: Google has no
 * cache point, and a text block's `type` is not a `Part` field.
 */
function toGoogleSystemParts(content: readonly unknown[]): Part[] {
  const parts: Part[] = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const record = block as Record<string, unknown>;
    if (record.type === 'cachePoint') continue;
    if (record.type === 'text' && typeof record.text === 'string') {
      parts.push({ text: record.text });
      continue;
    }
    parts.push(block);
  }
  return parts;
}

/** A Content with a unique ID for idempotent Redis storage */
export interface StoredContent {
  id: string;
  content: Content;
  /** ISO-8601 UTC timestamp when stored. Never sent to the model. */
  createdAt?: string;
  /** On a model message: what the model call that wrote it spent. Never sent to the model. */
  usage?: TokenUsage;
  /** On a model message: the model that wrote it, as `<provider>:<model>`. */
  model?: string;
  /**
   * On a tool result: text the model reads ahead of the response (a
   * file-change notice). Kept apart and joined per invocation, so a reader is
   * not shown it.
   */
  notice?: string;
}

export type GoogleGenAiThreadManagerHooks = ThreadManagerHooks<
  StoredContent,
  Content
>;

export interface GoogleGenAiThreadManagerConfig {
  redis: Redis;
  threadId: string;
  /** Thread key, defaults to 'messages' */
  key?: string;
  hooks?: GoogleGenAiThreadManagerHooks;
  /**
   * Redis TTL for the thread's keys; defaults to 90 days. Use a shorter
   * value (hours) with a cold tier.
   */
  ttlSeconds?: number;
}

/** Prepared payload ready to send to the Google GenAI API */
export interface GoogleGenAiInvocationPayload {
  contents: Content[];
  systemInstruction?: Part[];
}

/** Thread manager with Google GenAI Content convenience helpers */
export interface GoogleGenAiThreadManager
  extends ProviderThreadManager<
    StoredContent,
    GoogleGenAiContent,
    GoogleGenAiToolResponse,
    GoogleGenAiSystemContent
  > {
  appendModelContent(
    id: string,
    parts: Part[],
    call?: Pick<StoredContent, 'usage' | 'model' | 'createdAt'>,
  ): Promise<void>;
  prepareForInvocation(): Promise<GoogleGenAiInvocationPayload>;
}

/** Extract the unique id from a {@link StoredContent}. */
export function storedContentId(msg: StoredContent): string {
  return msg.id;
}

/** Normalise content into Part[] */
function toParts(content: GoogleGenAiContent): Part[] {
  if (typeof content === 'string') {
    return [{ text: content }];
  }
  return toGoogleParts(content);
}

/** Convert a string or object into a Record suitable for functionResponse.response */
function toFunctionResponse(
  content: string | Record<string, unknown>,
): Record<string, unknown> {
  if (typeof content === 'object') {
    return content;
  }
  return { result: content };
}

function toFunctionResponsePart(
  toolCallId: string,
  toolName: string,
  content: GoogleGenAiToolResponse,
): Part {
  if (Array.isArray(content)) {
    return toFunctionResponseFromParts(
      toolCallId,
      toolName,
      toGoogleParts(content),
    );
  }
  return {
    functionResponse: {
      id: toolCallId,
      name: toolName,
      response: toFunctionResponse(content),
    },
  };
}

function toFunctionResponseFromParts(
  toolCallId: string,
  toolName: string,
  content: Part[],
): Part {
  const suppliedResponse = content.find(
    (part) => part.functionResponse,
  )?.functionResponse;
  const text = content
    .flatMap((part) => (typeof part.text === 'string' ? [part.text] : []))
    .join('\n');
  const mediaParts: FunctionResponsePart[] = content.flatMap((part) => {
    if (part.inlineData) return [{ inlineData: part.inlineData }];
    if (part.fileData) return [{ fileData: part.fileData }];
    return part.functionResponse?.parts ?? [];
  });

  const response: FunctionResponse = {
    ...suppliedResponse,
    id: toolCallId,
    name: toolName,
    response:
      suppliedResponse?.response ??
      (text ? { output: text } : { output: 'Tool completed successfully.' }),
    ...(mediaParts.length > 0 ? { parts: mediaParts } : {}),
  };

  return { functionResponse: response };
}

/**
 * Carry `prefix` as the first field of the function response. A separate
 * text part would sit between function responses once consecutive tool
 * results are merged into one turn. A response that has its own `notice`
 * is nested whole, so neither is lost.
 */
function withFunctionResponsePrefix(part: Part, prefix: string): Part {
  const functionResponse = part.functionResponse;
  if (!functionResponse) return part;
  const response = functionResponse.response ?? {};
  return {
    functionResponse: {
      ...functionResponse,
      response:
        'notice' in response
          ? { notice: prefix, result: response }
          : { notice: prefix, ...response },
    },
  };
}

/** The content as the model reads it, with a tool result's notice in its response. */
function withNotice({ content, notice }: StoredContent): Content {
  if (!notice) return content;
  return {
    ...content,
    parts: content.parts?.map((part) =>
      withFunctionResponsePrefix(part, notice),
    ),
  };
}

export function elideInlineDataParts(parts: readonly Part[]): Part[] {
  return parts.flatMap((part) => {
    if (part.inlineData) return [];
    if (typeof part.text === 'string') {
      return [{ ...part, text: `${part.text} (image elided)` }];
    }

    const functionResponse = part.functionResponse;
    if (!functionResponse?.parts?.some((nested) => nested.inlineData)) {
      return [part];
    }

    const nestedParts = functionResponse.parts.filter(
      (nested) => !nested.inlineData,
    );
    const output = functionResponse.response?.output;
    const { parts: _parts, ...responseWithoutParts } = functionResponse;

    return [
      {
        ...part,
        functionResponse: {
          ...responseWithoutParts,
          response: {
            ...functionResponse.response,
            output:
              typeof output === 'string'
                ? `${output} (image elided)`
                : '(image elided)',
          },
          ...(nestedParts.length > 0 ? { parts: nestedParts } : {}),
        },
      },
    ];
  });
}

/**
 * Merge consecutive Content objects sharing the same role.
 * The Gemini API requires alternating user/model turns; without
 * merging, multiple sequential tool-result messages would violate this.
 */
function mergeConsecutiveContents(contents: Content[]): Content[] {
  const merged: Content[] = [];
  for (const content of contents) {
    const last = merged[merged.length - 1];
    if (last && last.role === content.role) {
      last.parts = [...(last.parts ?? []), ...(content.parts ?? [])];
    } else {
      merged.push({ ...content, parts: [...(content.parts ?? [])] });
    }
  }
  return merged;
}

/**
 * Creates a Google GenAI-specific thread manager that stores StoredContent
 * instances in Redis and provides convenience helpers for creating and
 * appending typed Content messages.
 */
export function createGoogleGenAiThreadManager(
  config: GoogleGenAiThreadManagerConfig,
): GoogleGenAiThreadManager {
  const baseConfig: ThreadManagerConfig<StoredContent> = {
    redis: config.redis,
    threadId: config.threadId,
    key: config.key,
    idOf: storedContentId,
    adapter: ADAPTER_ID,
    ...(config.ttlSeconds !== undefined && { ttlSeconds: config.ttlSeconds }),
  };

  const base = createThreadManager(baseConfig);

  const helpers: Omit<GoogleGenAiThreadManager, keyof typeof base> = {
    async appendUserMessage(
      id: string,
      content: GoogleGenAiContent,
      { prefix, createdAt, modelOnly: wholeMessage }: UserMessageOptions = {},
    ): Promise<void> {
      const own = toParts(content);
      const parts = wholeMessage ? modelOnlyBlocks(own, wholeMessage) : own;
      await base.append([
        {
          id,
          content: {
            role: 'user',
            parts: prefix ? [modelOnly({ text: prefix }), ...parts] : parts,
          },
          createdAt: createdAt ?? new Date().toISOString(),
        },
      ]);
    },

    async appendSystemMessage(
      id: string,
      content: GoogleGenAiSystemContent,
      createdAt?: string,
    ): Promise<void> {
      const parts: Part[] =
        typeof content === 'string'
          ? [{ text: content }]
          : toGoogleSystemParts(content);
      await base.initialize();
      await base.append([
        {
          id,
          content: { role: 'system', parts },
          createdAt: createdAt ?? new Date().toISOString(),
        },
      ]);
    },

    async appendModelContent(
      id: string,
      parts: Part[],
      call?: Pick<StoredContent, 'usage' | 'model' | 'createdAt'>,
    ): Promise<void> {
      await base.append([
        {
          id,
          content: { role: 'model', parts },
          createdAt: call?.createdAt ?? new Date().toISOString(),
          // A stream without `usageMetadata` leaves no counts to keep.
          ...(call?.usage &&
            Object.keys(call.usage).length > 0 && { usage: call.usage }),
          ...(call?.model && { model: call.model }),
        },
      ]);
    },

    async appendToolResult(
      id: string,
      toolCallId: string,
      toolName: string,
      content: GoogleGenAiToolResponse,
      prefix?: string,
      options?: { overwrite?: boolean; createdAt?: string },
    ): Promise<void> {
      const part = toFunctionResponsePart(toolCallId, toolName, content);
      await base.append(
        [
          {
            id,
            content: { role: 'user', parts: [part] },
            ...(prefix && { notice: prefix }),
            createdAt: options?.createdAt ?? new Date().toISOString(),
          },
        ],
        options,
      );
    },

    async prepareForInvocation(): Promise<GoogleGenAiInvocationPayload> {
      const stored = await base.load();
      const { onPrepareMessage, onPreparedMessage } = config.hooks ?? {};
      const mapped = onPrepareMessage
        ? stored.map((msg, i) => onPrepareMessage(msg, i, stored))
        : stored;

      let systemInstruction: Part[] | undefined;
      const conversationContents: Content[] = [];

      for (const item of mapped) {
        if (item.content.role === 'system') {
          systemInstruction = item.content.parts ?? [];
        } else {
          conversationContents.push(withNotice(item));
        }
      }

      const contents = mergeConsecutiveContents(conversationContents);
      const prepared = onPreparedMessage
        ? contents.map((msg, i) => onPreparedMessage(msg, i, contents))
        : contents;
      return {
        contents: prepared.map((content) =>
          content.parts
            ? { ...content, parts: content.parts.map(withoutModelOnlyMark) }
            : content,
        ),
        ...(systemInstruction && systemInstruction.length > 0
          ? { systemInstruction }
          : {}),
      };
    },
  };

  return Object.assign(base, helpers);
}
