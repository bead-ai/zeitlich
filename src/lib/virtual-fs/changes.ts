import type { UnsyncedFile } from '../sandbox/sync-types.ts';
import { formatVirtualFileTree } from './tree.ts';
import type { FileEntry } from './types.ts';

/**
 * What a model knows about one file. Only the fields a diff needs, so a
 * snapshot stays small enough to persist with the thread.
 */
export interface FileTreeSnapshotEntry {
  id: string;
  path: string;
  mtime: string;
  size: number;
  version?: string;
}

/**
 * One time the model learned about files, as persisted with the thread: a
 * notice told it, or it wrote them itself. Replaying a thread's records in
 * order gives the files its model knows.
 */
export interface FileNoticeRecord {
  /**
   * The message that carried the notice, or the turn whose call wrote the
   * files. Absent for a baseline no message carried (`initial: 'none'`),
   * which no fork can cut.
   */
  messageId?: string;
  /** Everything the model knows from here on: a tree notice or a baseline. */
  tree?: FileTreeSnapshotEntry[];
  /** Otherwise, entries learned as new or changed… */
  upserted?: FileTreeSnapshotEntry[];
  /** …and ids learned as gone. */
  removed?: string[];
  /**
   * The files a sandbox sync left: made by commands, not in the store. They
   * replace those an earlier sync left.
   */
  unsynced?: UnsyncedFile[];
  /** Paths of left files a notice told of. */
  unsyncedTold?: string[];
}

/**
 * Files the model changed itself: through a tool call, or in its sandbox
 * when the session syncs it. The model knows them as its write left them,
 * so no notice tells it of them; a later write by anyone else still does.
 */
export interface FileWrites {
  /**
   * Each file written, with the version the write stored. Without a
   * version, the file as the tree next lists it counts as the model's.
   */
  written: { id: string; version?: string }[];
  /** The ids of the files it removed. */
  removed: string[];
}

/**
 * Whether a file's content differs between two snapshots: by `version` when
 * both carry one, otherwise by `mtime` and `size`.
 */
export function contentChanged(
  before: Pick<FileTreeSnapshotEntry, 'mtime' | 'size' | 'version'>,
  after: Pick<FileTreeSnapshotEntry, 'mtime' | 'size' | 'version'>,
): boolean {
  if (before.version !== undefined && after.version !== undefined) {
    return before.version !== after.version;
  }
  return before.mtime !== after.mtime || before.size !== after.size;
}

/** A file whose id stayed the same while its path changed. */
export interface MovedFileEntry<T> {
  from: string;
  entry: FileEntry<T>;
  /** The content changed as well (see {@link contentChanged}). */
  modified: boolean;
}

/** The difference between two file trees, each list sorted by path. */
export interface FileTreeChanges<T = FileEntry['metadata']> {
  added: FileEntry<T>[];
  removed: FileTreeSnapshotEntry[];
  /** Same id and path, different content (see {@link contentChanged}). */
  modified: FileEntry<T>[];
  moved: MovedFileEntry<T>[];
}

export function toFileTreeSnapshot<T>(
  entries: FileEntry<T>[],
): FileTreeSnapshotEntry[] {
  return entries.map(({ id, path, mtime, size, version }) => ({
    id,
    path,
    mtime,
    size,
    ...(version !== undefined && { version }),
  }));
}

const byPath = (a: { path: string }, b: { path: string }): number =>
  a.path.localeCompare(b.path);

/**
 * Compare what a model was told (`prev`) with the current tree (`next`).
 * Entries are matched by `id`.
 */
export function diffFileTrees<T>(
  prev: FileTreeSnapshotEntry[],
  next: FileEntry<T>[],
): FileTreeChanges<T> {
  const prevById = new Map(prev.map((entry) => [entry.id, entry]));
  const currentIds = new Set(next.map((entry) => entry.id));

  const changes: FileTreeChanges<T> = {
    added: [],
    removed: prev.filter((entry) => !currentIds.has(entry.id)),
    modified: [],
    moved: [],
  };
  for (const entry of next) {
    const before = prevById.get(entry.id);
    if (!before) {
      changes.added.push(entry);
      continue;
    }
    const modified = contentChanged(before, entry);
    if (before.path !== entry.path) {
      changes.moved.push({ from: before.path, entry, modified });
    } else if (modified) {
      changes.modified.push(entry);
    }
  }

  changes.added.sort(byPath);
  changes.removed.sort(byPath);
  changes.modified.sort(byPath);
  changes.moved.sort((a, b) => byPath(a.entry, b.entry));
  return changes;
}

export function hasFileTreeChanges(changes: FileTreeChanges<unknown>): boolean {
  return (
    changes.added.length > 0 ||
    changes.removed.length > 0 ||
    changes.modified.length > 0 ||
    changes.moved.length > 0
  );
}

/**
 * Render {@link FileTreeChanges} as grouped path lists. Sections without
 * entries are left out; an empty diff renders as `No changes`.
 *
 * @param opts.label - Called for every added, modified or moved entry; a
 *   truthy return value is appended in brackets, as in
 *   {@link formatVirtualFileTree}
 *
 * @example
 * ```text
 * Added:
 * /evidence/q3.pdf
 * Removed:
 * /evidence/draft.pdf
 * Modified:
 * /notes.md
 * Moved:
 * /a.txt → /archive/a.txt
 * ```
 */
export function formatFileTreeChanges<T>(
  changes: FileTreeChanges<T>,
  opts: { label?: (entry: FileEntry<T>) => string | undefined } = {},
): string {
  const withLabel = (entry: FileEntry<T>, labelText: string): string => {
    const label = opts.label?.(entry);
    return label ? `${labelText} [${label}]` : labelText;
  };
  const sections: [string, string[]][] = [
    ['Added', changes.added.map((entry) => withLabel(entry, entry.path))],
    ['Removed', changes.removed.map((entry) => entry.path)],
    ['Modified', changes.modified.map((entry) => withLabel(entry, entry.path))],
    [
      'Moved',
      changes.moved.map(({ from, entry, modified }) =>
        withLabel(
          entry,
          `${from} → ${entry.path}${modified ? ' (modified)' : ''}`,
        ),
      ),
    ],
  ];
  const text = sections
    .filter(([, lines]) => lines.length > 0)
    .map(([title, lines]) => `${title}:\n${lines.join('\n')}`)
    .join('\n');
  return text || 'No changes';
}

/** Default text for the initial tree: {@link formatVirtualFileTree} in `<available_files>`. */
export function defaultFileTreeNotice<T>(entries: FileEntry<T>[]): string {
  return [
    '<available_files>',
    'These are the files available to you:',
    formatVirtualFileTree(entries),
    '</available_files>',
  ].join('\n');
}

/** Default text for a change notice: {@link formatFileTreeChanges} in `<file_changes>`. */
export function defaultFileChangesNotice<T>(
  changes: FileTreeChanges<T>,
): string {
  return [
    '<file_changes>',
    'The files available to you changed since you last saw them:',
    formatFileTreeChanges(changes),
    '</file_changes>',
  ].join('\n');
}
