import { readerBlocks } from '../../../lib/thread/model-only.ts';
import type { ThreadReaderView } from '../../../lib/thread/reader-view.ts';
import { ADAPTER_ID } from './adapter-id.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const withoutNestedModelOnly = (block: unknown): unknown =>
  isRecord(block) &&
  block.type === 'tool_result' &&
  Array.isArray(block.content)
    ? { ...block, content: readerBlocks(block.content).kept }
    : block;

/** Stored envelope: `{ id, message: { role, content }, isSystem? }`. */
export const anthropicReaderView: ThreadReaderView = {
  adapter: ADAPTER_ID,
  view(stored) {
    const { message } = stored;
    if (!isRecord(message) || message.role !== 'user') return stored;
    if (!Array.isArray(message.content)) return stored;
    const { kept, notices } = readerBlocks(
      message.content,
      withoutNestedModelOnly,
    );
    if (kept.length === 0 && notices.length === 0) return null;
    return {
      ...stored,
      message: { ...message, content: kept },
      ...(notices.length > 0 && { notices }),
    };
  },
};
