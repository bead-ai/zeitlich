import {
  modelOnly,
  modelOnlyMark,
  withoutModelOnlyMark,
} from '../../../lib/thread/model-only.ts';

import type { Part } from '@google/genai';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function mediaPart(block: Record<string, unknown>): Part {
  const source = block.source;
  if (
    isRecord(source) &&
    source.type === 'base64' &&
    typeof source.data === 'string' &&
    typeof source.media_type === 'string'
  ) {
    return { inlineData: { data: source.data, mimeType: source.media_type } };
  }
  if (isRecord(source) && source.type === 'text') {
    return { text: String(source.data ?? '') };
  }
  throw new Error(
    `A ${String(block.type)} block with a ${isRecord(source) ? String(source.type) : 'missing'} source has no Gemini part`,
  );
}

function toGooglePart(block: Record<string, unknown>): Part | null {
  switch (block.type) {
    case undefined:
      return block as Part;
    case 'cachePoint':
      return null;
    case 'text':
      return { text: String(block.text ?? '') };
    case 'image':
    case 'document':
      return mediaPart(block);
    default:
      throw new Error(`A "${String(block.type)}" block has no Gemini part`);
  }
}

/**
 * Parts for blocks written in the Anthropic and Bedrock Converse shapes the
 * shared prompts and tools emit, so an agent written for those providers runs
 * on a Gemini thread unchanged. A block that is already a `Part` (one with no
 * `type`) passes through, and a block's model-only mark is kept.
 */
export function toGoogleParts(blocks: readonly unknown[]): Part[] {
  return blocks.flatMap((block) => {
    if (!isRecord(block)) return [];
    const mark = modelOnlyMark(block);
    const part = toGooglePart(withoutModelOnlyMark(block));
    if (!part) return [];
    return [
      mark ? modelOnly(part, mark === true ? undefined : mark.notice) : part,
    ];
  });
}
