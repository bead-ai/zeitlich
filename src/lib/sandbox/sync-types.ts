import type { FileWrites } from '../virtual-fs/changes.ts';

/** Why a sync left a file a command made or changed. */
export type UnsyncedReason = 'outside' | 'type' | 'size' | 'limit' | 'refused';

export interface UnsyncedFile {
  /** Relative to the sandbox's workspace. */
  path: string;
  reason: UnsyncedReason;
}

/** What one sync of a sandbox stored, and what it left. */
export interface SandboxSyncResult {
  /** What the sync wrote, as a tool reports its writes. */
  fileWrites?: FileWrites;
  unsynced: UnsyncedFile[];
}

const SHOWN = 20;

/** Default text for the files a sync left, inside `<unsynced_files>`. */
export function defaultUnsyncedNotice(files: readonly UnsyncedFile[]): string {
  const lines = files
    .slice(0, SHOWN)
    .map(({ path, reason }) => `${path} (${reason})`);
  if (files.length > SHOWN) lines.push(`and ${files.length - SHOWN} more`);
  return [
    '<unsynced_files>',
    'These files your commands made were not stored:',
    ...lines,
    '</unsynced_files>',
  ].join('\n');
}
