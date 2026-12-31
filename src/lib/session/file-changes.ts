import {
  defaultUnsyncedNotice,
  type UnsyncedFile,
} from '../sandbox/sync-types.ts';
import {
  contentChanged,
  defaultFileChangesNotice,
  defaultFileTreeNotice,
  diffFileTrees,
  type FileNoticeRecord,
  type FileTreeChanges,
  type FileTreeSnapshotEntry,
  type FileWrites,
  hasFileTreeChanges,
  toFileTreeSnapshot,
} from '../virtual-fs/changes.ts';
import type { FileEntry, FileEntryMetadata } from '../virtual-fs/types.ts';

/**
 * Tell the model about the session's virtual-fs files: the whole tree when a
 * thread starts, then what changed since it last knew them. It knows a file
 * from a notice, or from having written it itself.
 */
export interface FileChangesConfig<TMeta = FileEntryMetadata> {
  /**
   * `auto` (default): changes are prepended to the next tool result or user
   * message. `manual`: only once something asked — a tool or subagent
   * registered with `notifyFileChanges`, or `session.notifyFileChanges()`;
   * the notice then covers every change since the model was last told.
   */
  mode?: 'auto' | 'manual';
  /**
   * Text for the whole tree. Defaults to `formatVirtualFileTree` inside
   * `<available_files>`; pass your own to configure that call.
   */
  formatFileTree?: (entries: FileEntry<TMeta>[]) => string;
  /**
   * Text for a change notice; only called with at least one change. Defaults
   * to `formatFileTreeChanges` inside `<file_changes>`.
   */
  formatChanges?: (
    changes: FileTreeChanges<TMeta>,
    entries: FileEntry<TMeta>[],
  ) => string;
  /** Entries the model is never told about, neither in the tree nor as changes. */
  skip?: (entry: FileEntry<TMeta>) => boolean;
  /**
   * Text for the files a sandbox sync left that the model was not told of;
   * only called with at least one. Defaults to `defaultUnsyncedNotice`.
   */
  formatUnsynced?: (files: readonly UnsyncedFile[]) => string;
  /**
   * What prefixes the first message of the session:
   * - `auto` (default): the tree on a new thread; on a continued or forked
   *   thread, what changed since it was last told (the tree when the thread
   *   holds no record of that).
   * - `tree`: always the tree.
   * - `none`: nothing; changes are tracked from the tree as it is now.
   */
  initial?: 'auto' | 'tree' | 'none';
}

export interface FileChangesTracker {
  /** The prefix for the session's first message, carried by `messageId`. */
  initialNotice(messageId: string): string | undefined;
  /** The prefix for the message `messageId` being appended now, if one is due. */
  takeNotice(messageId: string): string | undefined;
  /** Manual mode: tell the model at the next message. */
  arm(): void;
  /**
   * The model wrote these files itself, in the turn `messageId`: what the
   * current tree holds of them is known to it without a notice. A file the
   * tree holds at another version than the write stored was written again
   * since, and is still news. A write already known changes nothing, so
   * the same writes can be learned again.
   */
  learn(writes: FileWrites, messageId: string | undefined): void;
  /**
   * A sandbox sync after the turn `messageId` left these files. The next
   * notice names those the model was not told of.
   */
  leave(files: UnsyncedFile[], messageId: string | undefined): void;
  /**
   * Remember what the model has been told. The returned function forgets
   * every notice taken since, for messages a rewind truncated.
   */
  checkpoint(): () => void;
}

/** The files a model knows after `records`; `undefined` when it was never told. */
export function replayFileNotices(
  records: readonly FileNoticeRecord[] | undefined,
): FileTreeSnapshotEntry[] | undefined {
  if (!records || records.length === 0) return undefined;
  const known = new Map<string, FileTreeSnapshotEntry>();
  for (const record of records) {
    if (record.tree) {
      known.clear();
      for (const entry of record.tree) known.set(entry.id, entry);
      continue;
    }
    for (const id of record.removed ?? []) known.delete(id);
    for (const entry of record.upserted ?? []) known.set(entry.id, entry);
  }
  return [...known.values()];
}

/** The files the last sync left that no notice has named since. */
export function replayUnsynced(
  records: readonly FileNoticeRecord[] | undefined,
): UnsyncedFile[] {
  let left: UnsyncedFile[] = [];
  const told = new Set<string>();
  for (const record of records ?? []) {
    if (record.unsynced) {
      left = record.unsynced;
      // A file stored since and left again is news.
      const leftPaths = new Set(left.map(({ path }) => path));
      for (const path of told) if (!leftPaths.has(path)) told.delete(path);
    }
    for (const path of record.unsyncedTold ?? []) told.add(path);
  }
  return left.filter(({ path }) => !told.has(path));
}

function changeRecord(
  prev: FileTreeSnapshotEntry[],
  next: FileTreeSnapshotEntry[],
  messageId: string,
): FileNoticeRecord {
  const prevById = new Map(prev.map((entry) => [entry.id, entry]));
  const nextIds = new Set(next.map((entry) => entry.id));
  const upserted = next.filter((entry) => {
    const before = prevById.get(entry.id);
    return (
      !before || before.path !== entry.path || contentChanged(before, entry)
    );
  });
  const removed = prev
    .filter((entry) => !nextIds.has(entry.id))
    .map((entry) => entry.id);
  return {
    messageId,
    ...(upserted.length > 0 && { upserted }),
    ...(removed.length > 0 && { removed }),
  };
}

/**
 * What the model was told lives in the state manager as a list of
 * {@link FileNoticeRecord}s, so it is persisted with the thread; the tracker
 * only reads and replaces it.
 */
export function createFileChangesTracker<TMeta>(
  config: FileChangesConfig<TMeta>,
  state: {
    getFileTree(): FileEntry<TMeta>[];
    getNotices(): FileNoticeRecord[] | undefined;
    setNotices(records: FileNoticeRecord[]): void;
  },
): FileChangesTracker {
  let armed = false;
  const visible = (): FileEntry<TMeta>[] => {
    const entries = state.getFileTree();
    return config.skip ? entries.filter((e) => !config.skip?.(e)) : entries;
  };
  const formatTree = config.formatFileTree ?? defaultFileTreeNotice;
  const formatChanges = config.formatChanges ?? defaultFileChangesNotice;
  const formatUnsynced = config.formatUnsynced ?? defaultUnsyncedNotice;
  const record = (next: FileNoticeRecord): void => {
    state.setNotices([...(state.getNotices() ?? []), next]);
  };

  const changeNotice = (messageId: string): string | undefined => {
    const entries = visible();
    const known = replayFileNotices(state.getNotices()) ?? [];
    const changes = diffFileTrees(known, entries);
    if (!hasFileTreeChanges(changes)) return undefined;
    record(changeRecord(known, toFileTreeSnapshot(entries), messageId));
    return formatChanges(changes, entries);
  };

  const unsyncedNotice = (messageId: string): string | undefined => {
    const untold = replayUnsynced(state.getNotices());
    if (untold.length === 0) return undefined;
    record({ messageId, unsyncedTold: untold.map(({ path }) => path) });
    return formatUnsynced(untold);
  };

  const joined = (...notices: (string | undefined)[]): string | undefined =>
    notices.filter(Boolean).join('\n\n') || undefined;

  return {
    initialNotice(messageId) {
      const initial = config.initial ?? 'auto';
      if (
        initial === 'auto' &&
        replayFileNotices(state.getNotices()) !== undefined
      ) {
        return joined(changeNotice(messageId), unsyncedNotice(messageId));
      }
      const entries = visible();
      const tree = toFileTreeSnapshot(entries);
      if (initial === 'none') {
        record({ tree });
        return unsyncedNotice(messageId);
      }
      record({ messageId, tree });
      return joined(formatTree(entries), unsyncedNotice(messageId));
    },

    takeNotice(messageId) {
      if (config.mode === 'manual' && !armed) return undefined;
      armed = false;
      return joined(changeNotice(messageId), unsyncedNotice(messageId));
    },

    arm() {
      armed = true;
    },

    learn({ written, removed }, messageId) {
      const known = replayFileNotices(state.getNotices());
      // A thread never told its files gets the whole tree at its next start.
      if (known === undefined) return;
      const knownById = new Map(known.map((entry) => [entry.id, entry]));
      const tree = new Map(visible().map((entry) => [entry.id, entry]));
      const upserted = written.flatMap(({ id, version }) => {
        const entry = tree.get(id);
        if (!entry) return [];
        if (version !== undefined && entry.version !== version) return [];
        const before = knownById.get(id);
        const snapshot: FileTreeSnapshotEntry = {
          id,
          // A write changes content only, so a move since is still news.
          path: before?.path ?? entry.path,
          mtime: entry.mtime,
          size: entry.size,
          ...(entry.version !== undefined && { version: entry.version }),
        };
        return before && !contentChanged(before, snapshot) ? [] : [snapshot];
      });
      const gone = removed.filter((id) => knownById.has(id) && !tree.has(id));
      if (upserted.length === 0 && gone.length === 0) return;
      record({
        ...(messageId !== undefined && { messageId }),
        ...(upserted.length > 0 && { upserted }),
        ...(gone.length > 0 && { removed: gone }),
      });
    },

    leave(files, messageId) {
      const before = (state.getNotices() ?? []).findLast(
        (notice) => notice.unsynced,
      )?.unsynced;
      if (JSON.stringify(before ?? []) === JSON.stringify(files)) return;
      record({
        ...(messageId !== undefined && { messageId }),
        unsynced: files,
      });
    },

    checkpoint() {
      const notices = state.getNotices();
      const wasArmed = armed;
      return () => {
        if (notices !== undefined) state.setNotices(notices);
        armed ||= wasArmed;
      };
    },
  };
}
