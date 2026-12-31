import type { RunTimelineEntry } from './types.ts';

export type EntryTextField = 'text' | 'thinking' | 'args' | 'preview';

export interface EntryText {
  field: EntryTextField;
  text: string;
}

const textOf = (
  field: EntryTextField,
  text: string | undefined,
): EntryText[] => (text === undefined ? [] : [{ field, text }]);

export function entryTextFields(entry: RunTimelineEntry): EntryText[] {
  switch (entry.kind) {
    case 'system':
    case 'human':
    case 'unreadable':
      return textOf('text', entry.text);
    case 'assistant':
      return [
        ...textOf('thinking', entry.thinking),
        ...textOf('text', entry.text),
      ];
    case 'tool.call':
      return textOf('args', entry.args);
    case 'tool.result':
      return textOf('preview', entry.preview);
  }
}

export function entryTexts(entry: RunTimelineEntry): string[] {
  return entryTextFields(entry).map(({ text }) => text);
}

export function entriesChars(entries: readonly RunTimelineEntry[]): number {
  return entries.reduce(
    (total, entry) =>
      total + entryTexts(entry).reduce((sum, text) => sum + text.length, 0),
    0,
  );
}

/** The marker counts toward `max`, so the result fits within it. */
export function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  const markerFor = (omitted: number) => `…[truncated ${omitted} chars]…`;
  // The marker's length depends on the count it shows; one more pass
  // settles it, as the digit count is then fixed.
  let available = max - markerFor(text.length - max).length;
  available = max - markerFor(text.length - available).length;
  if (available < 2) return text.slice(0, max);
  const head = Math.ceil(available / 2);
  const tail = available - head;
  return `${text.slice(0, head)}${markerFor(text.length - available)}${text.slice(text.length - tail)}`;
}

export function mapEntryTexts(
  entry: RunTimelineEntry,
  transform: (text: string) => string,
): RunTimelineEntry {
  switch (entry.kind) {
    case 'system':
    case 'human':
    case 'unreadable':
      return { ...entry, text: transform(entry.text) };
    case 'assistant':
      return {
        ...entry,
        ...(entry.text !== undefined && { text: transform(entry.text) }),
        ...(entry.thinking !== undefined && {
          thinking: transform(entry.thinking),
        }),
      };
    case 'tool.call':
      return { ...entry, args: transform(entry.args) };
    case 'tool.result':
      return { ...entry, preview: transform(entry.preview) };
  }
}

/** Characters kept per text field (head and tail), the system prompt apart. */
export interface EntryCaps {
  maxFieldChars: number;
  maxSystemPromptChars: number;
}

export function capEntry(
  entry: RunTimelineEntry,
  caps: EntryCaps,
): RunTimelineEntry {
  const max =
    entry.kind === 'system' ? caps.maxSystemPromptChars : caps.maxFieldChars;
  return mapEntryTexts(entry, (text) => capText(text, max));
}
