import { MAX_FINDING_SUBJECT_CHARS, MAX_NOTE_ITEMS } from './types.ts';

const QUOTES = /^["'`“”‘’]+|["'`“”‘’]+$/g;

const tidied = (text: string): string =>
  text.trim().replace(QUOTES, '').replace(/\s+/g, ' ').trim();

/**
 * What a note's item, a finding's subject and a result's item are matched
 * by: the sidecar writes each on its own, so case, spacing, quotes and a
 * closing stop can differ for the same item.
 */
export function itemKey(item: string): string {
  return tidied(item)
    .replace(/[.,;:]+$/, '')
    .toLowerCase();
}

/**
 * Reads a note's `items` text, `"<item>; <item>"`, into the items it names,
 * each kept once in the order written, at most {@link MAX_NOTE_ITEMS}.
 */
export function readNoteItems(text: string | undefined): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const items: string[] = [];
  for (const part of text.split(/[;\n]/)) {
    const item = tidied(part).slice(0, MAX_FINDING_SUBJECT_CHARS);
    const key = itemKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    items.push(item);
    if (items.length === MAX_NOTE_ITEMS) break;
  }
  return items;
}
