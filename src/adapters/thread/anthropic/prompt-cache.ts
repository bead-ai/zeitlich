import type Anthropic from '@anthropic-ai/sdk';

export interface AnthropicPromptCacheOptions {
  /** TTL for the cache checkpoint. Defaults to 5m. */
  ttl?: Anthropic.Messages.CacheControlEphemeral['ttl'];
  /** Claude models support at most 4 cache breakpoints per request. */
  maxBreakpoints?: number;
  /**
   * For threads that open alike: the first message's last block is this
   * thread's own (a subagent's brief), and the tools, the system prompt and
   * the blocks ahead of it are the same in every such thread. A breakpoint
   * before that block lets one thread read what another wrote. Whatever
   * differs between the threads has to come after it.
   */
  sharedOpening?: boolean;
  /**
   * TTL for a request made while the session has background work running
   * (`backgroundPending`): the session may then wait on that work for longer
   * than the default TTL before its next request. Only what this request adds
   * is written at this TTL's price.
   */
  ttlWhileBackgroundPending?: Anthropic.Messages.CacheControlEphemeral['ttl'];
}

export type AnthropicPromptCacheConfig = boolean | AnthropicPromptCacheOptions;

interface PromptCachePayload {
  messages: Anthropic.Messages.MessageParam[];
  system?: string | Anthropic.Messages.TextBlockParam[];
  tools?: Anthropic.Messages.Tool[];
}

type CacheControl = Anthropic.Messages.CacheControlEphemeral;
type CacheableRecord = Record<string, unknown> & {
  cache_control?: CacheControl | null;
};

const DEFAULT_MAX_CACHE_BREAKPOINTS = 4;
const UNCACHEABLE_BLOCK_TYPES = new Set(['thinking', 'redacted_thinking']);

/**
 * Resolve model-invoker prompt-cache config. Undefined means the default:
 * enabled with an explicit 5 minute TTL.
 */
export function resolvePromptCacheOptions(
  promptCache?: AnthropicPromptCacheConfig,
): AnthropicPromptCacheOptions | undefined {
  if (promptCache === false) return undefined;
  if (promptCache === true || promptCache === undefined) return {};
  return promptCache;
}

/** The options for one request, given what the session said about it. */
export function promptCacheOptionsForCall(
  options: AnthropicPromptCacheOptions,
  call: { backgroundPending?: boolean },
): AnthropicPromptCacheOptions {
  return call.backgroundPending && options.ttlWhileBackgroundPending
    ? { ...options, ttl: options.ttlWhileBackgroundPending }
    : options;
}

/**
 * Add an explicit `cache_control` marker to the final cacheable message block.
 *
 * This intentionally uses block-level cache control rather than Anthropic's
 * top-level automatic `cache_control` field because Amazon Bedrock does not
 * support the top-level form. The block-level shape is accepted by both the
 * Anthropic Messages API and Bedrock InvokeModel for Anthropic Claude models.
 */
export function addPromptCacheControl<TPayload extends PromptCachePayload>(
  payload: TPayload,
  options: AnthropicPromptCacheOptions = {},
): TPayload {
  const maxBreakpoints =
    options.maxBreakpoints ?? DEFAULT_MAX_CACHE_BREAKPOINTS;
  if (countCacheControls(payload) >= maxBreakpoints) return payload;

  // The provider refuses a 1 hour marker that follows a 5 minute one.
  const ttl =
    options.ttl === '1h' && hasShorterLivedMarker(payload)
      ? '5m'
      : (options.ttl ?? '5m');
  const cacheControl: CacheControl = { type: 'ephemeral', ttl };
  const opened = options.sharedOpening
    ? addCacheControlBeforeOwnBlock(payload.messages, cacheControl)
    : payload.messages;
  const atLimit =
    countCacheControls({ ...payload, messages: opened }) >= maxBreakpoints;
  const messages = atLimit
    ? opened
    : addCacheControlToLastMessageBlock(opened, cacheControl);

  if (messages === payload.messages) return payload;
  return { ...payload, messages };
}

function addCacheControlBeforeOwnBlock(
  messages: Anthropic.Messages.MessageParam[],
  cacheControl: CacheControl,
): Anthropic.Messages.MessageParam[] {
  const [opening] = messages;
  if (opening?.role !== 'user' || !Array.isArray(opening.content)) {
    return messages;
  }
  const blockIndex = opening.content.length - 2;
  const block = opening.content[blockIndex];
  if (!isCacheableContentBlock(block) || hasCacheControl(block)) {
    return messages;
  }
  return replaceMessage(
    messages,
    0,
    messageWithCacheControl(opening, blockIndex, cacheControl),
  );
}

function addCacheControlToLastMessageBlock(
  messages: Anthropic.Messages.MessageParam[],
  cacheControl: CacheControl,
): Anthropic.Messages.MessageParam[] {
  for (
    let messageIndex = messages.length - 1;
    messageIndex >= 0;
    messageIndex--
  ) {
    const message = messages[messageIndex];
    if (!message) continue;

    if (typeof message.content === 'string') {
      if (message.content.length === 0) continue;
      return replaceMessage(messages, messageIndex, {
        ...message,
        content: [
          { type: 'text', text: message.content, cache_control: cacheControl },
        ],
      });
    }

    if (!Array.isArray(message.content)) continue;

    for (
      let blockIndex = message.content.length - 1;
      blockIndex >= 0;
      blockIndex--
    ) {
      const block = message.content[blockIndex];
      if (!isCacheableContentBlock(block)) continue;
      if (hasCacheControl(block)) return messages;

      return replaceMessage(
        messages,
        messageIndex,
        messageWithCacheControl(message, blockIndex, cacheControl),
      );
    }
  }

  return messages;
}

function messageWithCacheControl(
  message: Anthropic.Messages.MessageParam,
  blockIndex: number,
  cacheControl: CacheControl,
): Anthropic.Messages.MessageParam {
  if (!Array.isArray(message.content)) return message;
  // System turns only accept text blocks. Conversation turns accept every
  // content block, so the cache marker has to be written back in the role's
  // own content type or the updated message is no longer a MessageParam.
  if (message.role === 'system') {
    const content = message.content.map((block, index) =>
      index === blockIndex ? { ...block, cache_control: cacheControl } : block,
    );
    return { ...message, content };
  }
  const content = message.content.map((block, index) =>
    index === blockIndex
      ? ({ ...block, cache_control: cacheControl } as typeof block)
      : block,
  );
  return { ...message, content };
}

function replaceMessage(
  messages: Anthropic.Messages.MessageParam[],
  index: number,
  message: Anthropic.Messages.MessageParam,
): Anthropic.Messages.MessageParam[] {
  const next = [...messages];
  next[index] = message;
  return next;
}

function isCacheableContentBlock(
  block: Anthropic.Messages.ContentBlockParam | undefined,
): block is Anthropic.Messages.ContentBlockParam & CacheableRecord {
  if (!isRecord(block)) return false;
  const type = typeof block.type === 'string' ? block.type : undefined;
  if (type && UNCACHEABLE_BLOCK_TYPES.has(type)) return false;
  if (type === 'text' && block.text === '') return false;
  return true;
}

function countCacheControls(payload: PromptCachePayload): number {
  return cacheControls(payload).length;
}

function hasShorterLivedMarker(payload: PromptCachePayload): boolean {
  return cacheControls(payload).some((marker) => marker.ttl !== '1h');
}

function cacheControls(payload: PromptCachePayload): CacheControl[] {
  const marked: unknown[] = [...(payload.tools ?? [])];
  if (Array.isArray(payload.system)) marked.push(...payload.system);
  for (const message of payload.messages) {
    if (Array.isArray(message.content)) marked.push(...message.content);
  }
  return marked.flatMap((value) =>
    hasCacheControl(value) && value.cache_control ? [value.cache_control] : [],
  );
}

function hasCacheControl(value: unknown): value is CacheableRecord {
  return isRecord(value) && value.cache_control != null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
