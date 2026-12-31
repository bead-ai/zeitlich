import { defaultMemoryBlock, defaultMemoryChanges } from './format.ts';
import type {
  MemoryChanges,
  MemoryConfig,
  MemoryNoticeRecord,
  MemorySet,
} from './types.ts';

/**
 * What a thread is told about its memory at the start of a session, and the
 * record to persist for it. A thread never told gets the whole set; a thread
 * told before gets only what changed since its last record. Nothing to tell
 * gives `undefined`.
 */
export function memoryNotice(params: {
  set: MemorySet;
  records: readonly MemoryNoticeRecord[] | undefined;
  messageId: string;
  format?: Pick<MemoryConfig, 'formatBlock' | 'formatChanges'>;
}): { text: string; record: MemoryNoticeRecord } | undefined {
  const { set, records, messageId, format } = params;
  const record: MemoryNoticeRecord = {
    messageId,
    files: set.files.map(({ id, path, version }) => ({ id, path, version })),
  };
  const told = records?.[records.length - 1];
  if (!told) {
    if (set.files.length === 0) return undefined;
    return {
      text: (format?.formatBlock ?? defaultMemoryBlock)(set),
      record,
    };
  }
  const toldById = new Map(told.files.map((file) => [file.id, file]));
  const currentPaths = new Set(set.files.map((file) => file.path));
  const changes: MemoryChanges = {
    changed: set.files.filter((file) => {
      const before = toldById.get(file.id);
      return before?.version !== file.version || before.path !== file.path;
    }),
    // By path, so a moved file's old path is listed unless another file now
    // holds it, whose text the note already gives under that path.
    removed: told.files
      .filter((file) => !currentPaths.has(file.path))
      .map(({ id, path }) => ({ id, path })),
  };
  if (changes.changed.length === 0 && changes.removed.length === 0) {
    return undefined;
  }
  return {
    text: (format?.formatChanges ?? defaultMemoryChanges)(changes),
    record,
  };
}
