import { capEntry, entriesChars, entryTexts } from './entry-text.ts';
import type { RunTimelineEntry, RunTimelineEntryKind } from './types.ts';

import { z } from 'zod';

export const DEFAULT_RETRIEVAL_MAX_CHARS = 30_000;
export const MAX_RETRIEVAL_CHARS = 60_000;
export const MIN_RETRIEVAL_CHARS = 1_000;
export const DEFAULT_READ_COUNT = 20;
export const MAX_READ_COUNT = 50;
export const DEFAULT_SEARCH_HITS = 50;
export const MAX_SEARCH_HITS = 200;
export const MAX_EXPAND_REFS = 10;
/** Per-field cap on `read_run` entries; `expand_entries` lifts it. */
export const READ_FIELD_CHARS = 1_500;
const PREVIEW_CHARS = 200;
const PREVIEW_LEAD_CHARS = 60;

const ENTRY_KINDS = [
  'system',
  'human',
  'assistant',
  'tool.call',
  'tool.result',
  'unreadable',
] as const satisfies readonly RunTimelineEntryKind[];

const refSchema = z
  .string()
  .regex(/^e\d{1,7}$/, 'a timeline ref looks like e12')
  .describe('A timeline entry ref, as shown in brackets, e.g. e12.');

const maxCharsSchema = z
  .number()
  .int()
  .min(MIN_RETRIEVAL_CHARS)
  .max(MAX_RETRIEVAL_CHARS)
  .optional()
  .describe(
    `Characters of run text to return at most (default ${DEFAULT_RETRIEVAL_MAX_CHARS}).`,
  );

export const searchRunArgsSchema = z.object({
  pattern: z
    .string()
    .min(1)
    .max(200)
    .describe(
      'Text to find, matched case-insensitively as a literal substring (not a regex): a tool name, an error string, a file name, a phrase.',
    ),
  kinds: z
    .array(z.enum(ENTRY_KINDS))
    .optional()
    .describe('Only entries of these kinds; every kind when omitted.'),
  maxHits: z
    .number()
    .int()
    .min(1)
    .max(MAX_SEARCH_HITS)
    .optional()
    .describe(
      `Hits to return (default ${DEFAULT_SEARCH_HITS}); matchCount always says how many there are.`,
    ),
});
export type SearchRunArgs = z.infer<typeof searchRunArgsSchema>;

export const readRunArgsSchema = z.object({
  fromRef: refSchema,
  count: z
    .number()
    .int()
    .min(1)
    .max(MAX_READ_COUNT)
    .optional()
    .describe(
      `Entries to return from fromRef on (default ${DEFAULT_READ_COUNT}).`,
    ),
  maxChars: maxCharsSchema,
});
export type ReadRunArgs = z.infer<typeof readRunArgsSchema>;

export const expandEntriesArgsSchema = z.object({
  refs: z
    .array(refSchema)
    .min(1)
    .max(MAX_EXPAND_REFS)
    .describe('Entries to return in full, text untruncated.'),
  maxChars: maxCharsSchema,
});
export type ExpandEntriesArgs = z.infer<typeof expandEntriesArgsSchema>;

export interface SearchRunHit {
  ref: string;
  kind: RunTimelineEntryKind;
  turn?: number;
  /** A window of the matching text around the hit. */
  preview: string;
}

export interface SearchRunResult {
  hits: SearchRunHit[];
  /** Every matching entry, returned or not. */
  matchCount: number;
}

export interface ReadRunResult {
  entries: RunTimelineEntry[];
  /** Where to continue; absent at the end of the timeline. */
  nextRef?: string;
}

export interface ExpandEntriesResult {
  entries: RunTimelineEntry[];
  missing: string[];
  /** Some text was still cut to fit `maxChars`. */
  truncated: boolean;
}

const indexOfRef = (ref: string): number => Number.parseInt(ref.slice(1), 10);

function previewAround(text: string, hit: number): string {
  const start = Math.max(0, hit - PREVIEW_LEAD_CHARS);
  const end = Math.min(text.length, start + PREVIEW_CHARS);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

export function searchTimeline(
  entries: readonly RunTimelineEntry[],
  args: SearchRunArgs,
): SearchRunResult {
  // A literal, escaped and run as a regex for its index: case folding can
  // change a string's length, which would move the preview window.
  const needle = new RegExp(
    args.pattern.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'),
    'i',
  );
  const kinds = args.kinds ? new Set<RunTimelineEntryKind>(args.kinds) : null;
  const limit = args.maxHits ?? DEFAULT_SEARCH_HITS;
  const hits: SearchRunHit[] = [];
  let matchCount = 0;
  for (const entry of entries) {
    if (kinds && !kinds.has(entry.kind)) continue;
    const texts = [
      ...(entry.kind === 'tool.call' || entry.kind === 'tool.result'
        ? [entry.tool ?? '']
        : []),
      ...entryTexts(entry),
    ];
    let found: { text: string; at: number } | undefined;
    for (const text of texts) {
      const at = text.search(needle);
      if (at !== -1) {
        found = { text, at };
        break;
      }
    }
    if (!found) continue;
    matchCount++;
    if (hits.length < limit) {
      hits.push({
        ref: entry.ref,
        kind: entry.kind,
        ...(entry.turn !== undefined && { turn: entry.turn }),
        preview: previewAround(found.text, found.at),
      });
    }
  }
  return { hits, matchCount };
}

export function readTimeline(
  entries: readonly RunTimelineEntry[],
  args: ReadRunArgs,
): ReadRunResult {
  const start = Math.min(
    Math.max(0, indexOfRef(args.fromRef) || 0),
    entries.length,
  );
  const count = args.count ?? DEFAULT_READ_COUNT;
  const maxChars = args.maxChars ?? DEFAULT_RETRIEVAL_MAX_CHARS;
  const out: RunTimelineEntry[] = [];
  let chars = 0;
  let index = start;
  for (; index < entries.length && out.length < count; index++) {
    const entry = entries[index];
    if (!entry) break;
    const capped = capEntry(entry, {
      maxFieldChars: READ_FIELD_CHARS,
      maxSystemPromptChars: READ_FIELD_CHARS,
    });
    const size = entriesChars([capped]);
    if (out.length > 0 && chars + size > maxChars) break;
    out.push(capped);
    chars += size;
  }
  return {
    entries: out,
    ...(index < entries.length && { nextRef: `e${index}` }),
  };
}

/** Refs share the budget in order. */
export function expandEntries(
  entries: readonly RunTimelineEntry[],
  args: ExpandEntriesArgs,
): ExpandEntriesResult {
  const maxChars = args.maxChars ?? DEFAULT_RETRIEVAL_MAX_CHARS;
  const out: RunTimelineEntry[] = [];
  const missing: string[] = [];
  let remaining = maxChars;
  let truncated = false;
  for (const ref of args.refs) {
    const entry = entries[indexOfRef(ref)];
    if (!entry || entry.ref !== ref) {
      missing.push(ref);
      continue;
    }
    const size = entriesChars([entry]);
    if (size <= remaining) {
      out.push(entry);
      remaining -= size;
      continue;
    }
    // What fits of this one; any later ref comes back with empty text.
    const budget = Math.max(0, remaining);
    out.push(
      capEntry(entry, {
        maxFieldChars: budget,
        maxSystemPromptChars: budget,
      }),
    );
    truncated = true;
    remaining = 0;
  }
  return { entries: out, missing, truncated };
}
