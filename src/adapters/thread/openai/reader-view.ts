import { readerBlocks } from '../../../lib/thread/model-only.ts';
import type { ThreadReaderView } from '../../../lib/thread/reader-view.ts';
import { ADAPTER_ID } from './adapter-id.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Stored envelope: `{ id, item, isSystem?, notice? }`. */
export const openaiReaderView: ThreadReaderView = {
  adapter: ADAPTER_ID,
  view({ notice: _notice, ...stored }) {
    const { item } = stored;
    if (!isRecord(item) || item.role !== 'user') return stored;
    if (!Array.isArray(item.content)) return stored;
    const { kept, notices } = readerBlocks(item.content);
    if (kept.length === 0 && notices.length === 0) return null;
    return {
      ...stored,
      item: { ...item, content: kept },
      ...(notices.length > 0 && { notices }),
    };
  },
};
