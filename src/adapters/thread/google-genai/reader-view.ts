import { readerBlocks } from '../../../lib/thread/model-only.ts';
import type { ThreadReaderView } from '../../../lib/thread/reader-view.ts';
import { ADAPTER_ID } from './adapter-id.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Stored envelope: `{ id, content: { role, parts }, notice? }`. */
export const googleGenAIReaderView: ThreadReaderView = {
  adapter: ADAPTER_ID,
  view({ notice: _notice, ...stored }) {
    const { content } = stored;
    if (!isRecord(content) || content.role !== 'user') return stored;
    if (!Array.isArray(content.parts)) return stored;
    const { kept, notices } = readerBlocks(content.parts);
    if (kept.length === 0 && notices.length === 0) return null;
    return {
      ...stored,
      content: { ...content, parts: kept },
      ...(notices.length > 0 && { notices }),
    };
  },
};
