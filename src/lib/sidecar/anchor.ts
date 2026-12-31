import { entryTexts } from '../run-timeline/entry-text.ts';
import type { RunTimelineEntry } from '../run-timeline/types.ts';
import { readWrittenEvidence } from './written-evidence.ts';

/** A quote with no part around an ellipsis this long is looked for in the turn it names only. */
const MIN_FREE_FRAGMENT_CHARS = 8;

// Tool arguments are stored as JSON, where a model quotes the text they hold.
const normalise = (text: string): string =>
  text
    .replace(/\\[nrt]/g, ' ')
    .replace(/\\(["\\/])/g, '$1')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

interface Searchable {
  ref: string;
  /** The entry's turn; for a message ahead of a turn, the turn that answers it. */
  turn: number | undefined;
  text: () => string;
}

function searchable(entries: readonly RunTimelineEntry[]): Searchable[] {
  const out: Searchable[] = [];
  let next: number | undefined;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.turn !== undefined) next = entry.turn;
    // The instructions are what the run is judged against, not a turn of it.
    if (entry.kind === 'system') continue;
    let cached: string | undefined;
    out.push({
      ref: entry.ref,
      turn: entry.turn ?? next,
      text: () => {
        cached ??= normalise(entryTexts(entry).join('\n'));
        return cached;
      },
    });
  }
  return out.reverse();
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function locate(
  quote: string,
  claimedTurn: number | undefined,
  entries: readonly Searchable[],
): Searchable | undefined {
  const fragments = normalise(quote)
    .split(/\s*(?:…|\.{3})\s*/)
    .filter((fragment) => fragment.length > 0);
  if (fragments.length === 0) return undefined;
  const distinctive = fragments.some(
    (fragment) => fragment.length >= MIN_FREE_FRAGMENT_CHARS,
  );
  const holds = (entry: Searchable): boolean =>
    fragments.every((fragment) => entry.text().includes(fragment));
  const named =
    claimedTurn === undefined
      ? undefined
      : entries.find((entry) => entry.turn === claimedTurn && holds(entry));
  if (named || !distinctive) return named;
  const distance = (entry: Searchable): number =>
    claimedTurn === undefined || entry.turn === undefined
      ? Number.MAX_SAFE_INTEGER
      : Math.abs(entry.turn - claimedTurn);
  let nearest: Searchable | undefined;
  for (const entry of entries) {
    if (!holds(entry)) continue;
    if (!nearest || distance(entry) < distance(nearest)) nearest = entry;
  }
  return nearest;
}

function anchorEvidence(
  written: unknown,
  entries: readonly Searchable[],
): unknown {
  const evidence = readWrittenEvidence(written);
  if (!isRecord(evidence)) return evidence;
  const { ref: _ref, verified: _verified, ...rest } = evidence;
  if (typeof rest.quote !== 'string' || rest.quote.trim().length === 0) {
    return rest;
  }
  const claimed = typeof rest.turn === 'number' ? rest.turn : undefined;
  const found = locate(rest.quote, claimed, entries);
  if (!found) return { ...rest, verified: false };
  return {
    ...rest,
    ...(found.turn !== undefined && { turn: found.turn }),
    ref: found.ref,
    verified: true,
  };
}

/**
 * The final analysis as the sidecar submitted it, each quoted piece of
 * evidence looked up in the run's timeline: one that is found gets the
 * entry's `ref` and the entry's turn, whichever turn the sidecar named, and
 * `verified: true`; one that is not gets `verified: false` and keeps its
 * turn. Anything that is not a finding's or a review note's evidence is
 * returned as it came, so an answer that breaks the shape still reaches the
 * parser whole.
 */
export function anchorAnalysisEvidence(
  input: unknown,
  timeline: readonly RunTimelineEntry[],
): unknown {
  if (!isRecord(input)) return input;
  const entries = searchable(timeline);
  const anchorItems = (items: unknown): unknown =>
    Array.isArray(items)
      ? items.map((item: unknown) =>
          isRecord(item) && Array.isArray(item.evidence)
            ? {
                ...item,
                evidence: item.evidence.map((evidence: unknown) =>
                  anchorEvidence(evidence, entries),
                ),
              }
            : item,
        )
      : items;
  return {
    ...input,
    ...('findings' in input && { findings: anchorItems(input.findings) }),
    ...('reviewNotes' in input && {
      reviewNotes: anchorItems(input.reviewNotes),
    }),
  };
}
