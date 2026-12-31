import type { MemoryChanges, MemoryFile, MemorySet } from './types.ts';

const fileBlock = (file: MemoryFile): string =>
  [`<memory_file path="${file.path}">`, file.text, '</memory_file>'].join('\n');

/** Default text for a thread's first sight of its memory: every file, in `<memory>`. */
export function defaultMemoryBlock(set: MemorySet): string {
  return [
    '<memory>',
    'Notes kept from earlier work. Apply them where they bear on the task without remarking on it. Other pages they name can be opened when relevant.',
    ...set.files.map(fileBlock),
    '</memory>',
  ].join('\n');
}

/** Default text for a memory change: the new text of each changed file, in `<memory_changes>`. */
export function defaultMemoryChanges(changes: MemoryChanges): string {
  return [
    '<memory_changes>',
    'Your memory changed since you last saw it. Each file below replaces what you were told before under its path.',
    ...changes.changed.map(fileBlock),
    ...(changes.removed.length > 0
      ? ['These no longer apply:', ...changes.removed.map((file) => file.path)]
      : []),
    '</memory_changes>',
  ].join('\n');
}
