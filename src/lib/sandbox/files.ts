import type { FileWrites } from '../virtual-fs/changes.ts';
import type { SandboxSyncResult, UnsyncedFile } from './sync-types.ts';
import type { Sandbox } from './types.ts';

import { createHash } from 'node:crypto';
import { posix } from 'node:path';

const contentHash = (content: string | Uint8Array) =>
  createHash('sha256').update(content).digest('hex');

/**
 * Touched once a fresh sandbox's files are staged: a file newer than it was
 * changed in the sandbox, unless a store marked it since.
 */
export const SANDBOX_STAGED_MARKER = '/tmp/zeitlich-staged';

/**
 * The workspace paths of the files the store holds, one a line: those staged,
 * then each one stored since. A path not listed is new, though `mv` kept its
 * old date.
 */
export const SANDBOX_STORED_PATHS = '/tmp/zeitlich-stored-paths';

const SECTION = '--zeitlich-section--';

const quoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;

/** Records the sandbox's files as staged: the store holds each as it is now. */
export async function markSandboxStaged(
  sandbox: Pick<Sandbox, 'exec' | 'fs'>,
): Promise<void> {
  await sandbox.exec(
    `cd ${quoted(sandbox.fs.workspaceBase)} && find . -type f | sed 's|^\\./||' > ${SANDBOX_STORED_PATHS}; touch ${SANDBOX_STAGED_MARKER}`,
  );
}

/**
 * Marks workspace files the store has just been given as stored, so a sync
 * skips them until a command changes them. A file a command changed since it
 * was read for the store no longer holds what was stored, and is left for the
 * sync.
 */
export async function markStoredInSandbox(
  sandbox: Pick<Sandbox, 'exec' | 'fs'>,
  files: readonly ({ path: string } & (
    | { content: string | Uint8Array }
    | { sha256: string }
  ))[],
): Promise<void> {
  if (files.length === 0) return;
  const marks = files.map((stored) => {
    const file = quoted(stored.path);
    const hash =
      'sha256' in stored ? stored.sha256 : contentHash(stored.content);
    return `[ "$(sha256sum ${file} 2>/dev/null | cut -c1-64)" = ${hash} ] && touch -c -r ${SANDBOX_STAGED_MARKER} ${file} && printf '%s\\n' ${file} >> ${SANDBOX_STORED_PATHS}`;
  });
  await sandbox.exec(
    `cd ${quoted(sandbox.fs.workspaceBase)} && { ${marks.join('; ')}; true; }`,
  );
}

/** Puts a file the store has just been given into the sandbox, marked stored. */
export async function copyStoredIntoSandbox(
  sandbox: Pick<Sandbox, 'exec' | 'fs'>,
  path: string,
  content: string | Uint8Array,
): Promise<void> {
  const target = posix.resolve(sandbox.fs.workspaceBase, path);
  await sandbox.exec(`mkdir -p ${quoted(posix.dirname(target))}`);
  await sandbox.fs.writeFile(target, content);
  await markStoredInSandbox(sandbox, [{ path, content }]);
}

// Caches and hidden files a tool leaves are no file of the agent's.
const isOwnFile = (path: string) =>
  !path
    .split('/')
    .some((part) => part.startsWith('.') || part === '__pycache__');

export interface SandboxSyncActivityConfig<TArgs> {
  getSandbox: (sandboxId: string, args: TArgs) => Promise<Sandbox>;
  /**
   * Stores one file at its workspace path, as the virtual filesystem lists
   * it; null when the store refuses the path.
   */
  store: (
    path: string,
    content: Uint8Array,
    args: TArgs,
  ) => Promise<{ id: string; version?: string } | null>;
  /** Whether a file is of a type the store keeps; any by default. */
  accept?: (path: string) => boolean;
  /** At most this many files a sync. */
  maxFiles: number;
  /** Files of this many bytes or more are left. */
  maxBytes: number;
}

/**
 * The sync activity a session's `virtualFs.syncSandbox` runs: stores the files commands
 * made or changed in the sandbox's kept folders since it was staged, marks
 * them stored, and names those it left. A sandbox never staged
 * ({@link markSandboxStaged}) has nothing to sync.
 */
export function createSandboxSyncActivity<
  TArgs extends {
    sandboxId: string;
    /** The workspace folders whose files are stored. */
    folders: readonly string[];
  },
>({
  getSandbox,
  store,
  accept = () => true,
  maxFiles,
  maxBytes,
}: SandboxSyncActivityConfig<TArgs>): (
  args: TArgs,
) => Promise<SandboxSyncResult> {
  return async (args) => {
    const { folders } = args;
    const sandbox = await getSandbox(args.sandboxId, args);
    const base = sandbox.fs.workspaceBase;
    // Changed since staging, every file, those too large to store, and the
    // paths already stored, one section each.
    const listed = await sandbox.exec(
      [
        `cd ${quoted(base)} && [ -e ${SANDBOX_STAGED_MARKER} ] || exit 1`,
        `find . -type f -newer ${SANDBOX_STAGED_MARKER} -print`,
        `echo ${SECTION}`,
        'find . -type f -print',
        `echo ${SECTION}`,
        `find . -type f ! -size -${maxBytes}c -print`,
        `echo ${SECTION}`,
        `cat ${SANDBOX_STORED_PATHS} 2>/dev/null`,
        'true',
      ].join('; '),
    );
    if (listed.exitCode !== 0) return { unsynced: [] };
    const [changed = [], present = [], large = [], stored = []] = listed.stdout
      .split(`${SECTION}\n`)
      .map((section) =>
        section
          .split('\n')
          .filter((path) => path !== '')
          .map((path) => path.replace(/^\.\//, '')),
      );
    const storedPaths = new Set(stored);
    const tooLarge = new Set(large);
    const made = [
      ...new Set([
        ...changed,
        ...present.filter((path) => !storedPaths.has(path)),
      ]),
    ]
      .filter(isOwnFile)
      .sort();

    const unsynced: UnsyncedFile[] = [];
    const storable: string[] = [];
    for (const path of made) {
      if (!folders.some((folder) => path.startsWith(`${folder}/`))) {
        unsynced.push({ path, reason: 'outside' });
      } else if (!accept(path)) {
        unsynced.push({ path, reason: 'type' });
      } else if (tooLarge.has(path)) {
        unsynced.push({ path, reason: 'size' });
      } else if (storable.length >= maxFiles) {
        unsynced.push({ path, reason: 'limit' });
      } else {
        storable.push(path);
      }
    }

    // The hash alone, so memory does not grow with the bytes stored.
    const synced: { path: string; sha256: string }[] = [];
    const written: FileWrites['written'] = [];
    for (const path of storable) {
      const content = await sandbox.fs.readFileBuffer(
        posix.resolve(base, path),
      );
      const kept = await store(path, content, args);
      if (!kept) {
        unsynced.push({ path, reason: 'refused' });
        continue;
      }
      synced.push({ path, sha256: contentHash(content) });
      written.push({
        id: kept.id,
        ...(kept.version !== undefined && { version: kept.version }),
      });
    }
    await markStoredInSandbox(sandbox, synced);
    return {
      ...(written.length > 0 && { fileWrites: { written, removed: [] } }),
      unsynced,
    };
  };
}
