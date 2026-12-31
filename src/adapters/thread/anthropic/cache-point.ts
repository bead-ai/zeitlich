/**
 * Bedrock Converse marks a prompt-cache breakpoint with its own
 * `{ type: 'cachePoint' }` content block, which the Anthropic Messages API
 * rejects. Prompts, context messages and tool responses written for Converse
 * keep the block in storage, and it is rewritten per invocation:
 *
 * - On a system prompt, the breakpoint becomes `cache_control` on the block it
 *   followed, so the longest stable prefix stays cached on its own.
 * - Everywhere else it is dropped: the invoker already caches the conversation
 *   up to its tail, and per-message breakpoints would only spend the four the
 *   API allows.
 */

import type { StoredMessage } from './thread-manager.ts';

import type Anthropic from '@anthropic-ai/sdk';

type CacheControl = Anthropic.Messages.CacheControlEphemeral;

/** A stored system message is lifted at the adapter's own breakpoint TTL. */
const STORED_SYSTEM_CACHE_CONTROL: CacheControl = {
  type: 'ephemeral',
  ttl: '5m',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCachePointBlock(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value.type === 'cachePoint';
}

function isToolResultBlock(
  value: unknown,
): value is Record<string, unknown> & { content: unknown[] } {
  return (
    isRecord(value) &&
    value.type === 'tool_result' &&
    Array.isArray(value.content)
  );
}

/** The TTL the marker asks for: `1h`, or the API's default `5m`. */
export function cacheControlFromMarker(
  block: Record<string, unknown>,
): CacheControl {
  const point = block.cachePoint;
  const ttl = isRecord(point) && point.ttl === '1h' ? '1h' : '5m';
  return { type: 'ephemeral', ttl };
}

/**
 * Replace each `cachePoint` block with `cache_control` on the block before it.
 * A leading `cachePoint` has nothing to mark and is dropped.
 */
export function liftCachePoints(
  blocks: readonly unknown[],
  cacheControlFor: (marker: Record<string, unknown>) => CacheControl,
): unknown[] {
  const out: unknown[] = [];
  for (const block of blocks) {
    if (!isCachePointBlock(block)) {
      out.push(block);
      continue;
    }
    const previous = out[out.length - 1];
    if (isRecord(previous) && previous.cache_control == null) {
      out[out.length - 1] = {
        ...previous,
        cache_control: cacheControlFor(block),
      };
    }
  }
  return out;
}

/** Breakpoints reach a message as a top-level block or inside a tool result. */
function containsCachePoint(blocks: readonly unknown[]): boolean {
  return blocks.some(
    (block) =>
      isCachePointBlock(block) ||
      (isToolResultBlock(block) && block.content.some(isCachePointBlock)),
  );
}

function dropCachePoints(blocks: readonly unknown[]): unknown[] {
  return blocks
    .filter((block) => !isCachePointBlock(block))
    .map((block) =>
      isToolResultBlock(block) && block.content.some(isCachePointBlock)
        ? {
            ...block,
            content: block.content.filter(
              (nested) => !isCachePointBlock(nested),
            ),
          }
        : block,
    );
}

/** Rewrite a stored message's `cachePoint` blocks for the Messages API. */
export function translateCachePoints(stored: StoredMessage): StoredMessage {
  const { content } = stored.message;
  if (!Array.isArray(content) || !containsCachePoint(content)) {
    return stored;
  }
  const rewritten = stored.isSystem
    ? liftCachePoints(content, () => STORED_SYSTEM_CACHE_CONTROL)
    : dropCachePoints(content);
  // A system message's lifted blocks are still the text blocks it held.
  return {
    ...stored,
    message: {
      ...stored.message,
      content: rewritten,
    } as StoredMessage['message'],
  };
}
