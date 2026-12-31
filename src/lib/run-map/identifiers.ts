import { entryTexts } from '../run-timeline/entry-text.ts';
import type { RunTimelineEntry } from '../run-timeline/types.ts';
import type { RunMapIdentifier, RunMapIdentifierKind } from './types.ts';

/** Past this, a text is not scanned further: a huge result is a huge result. */
const SCAN_CHARS = 20_000;
const MIN_PATH_CHARS = 4;
const QUOTED_MIN_CHARS = 3;
const QUOTED_ARG_MAX_CHARS = 80;
const QUOTED_RESULT_MAX_CHARS = 60;
const QUOTED_RESULTS_PER_ENTRY = 5;
const ARG_DEPTH = 3;

const URL_PATTERN = /\bhttps?:\/\/[^\s"'<>)\]]+/g;
const UUID_PATTERN =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** Prefixed ids such as `doc_pg_…` and `doc_md_…`. */
const ID_PATTERN = /\b[a-z]{2,8}(?:_[a-z]{2,8}){0,2}_[A-Za-z0-9]{8,}\b/g;
const SLASH_PATH_PATTERN =
  /(?:^|[\s"'`(=:,[])((?:\.{0,2}\/)?(?:[\w.@-]+\/)+[\w.@-]+)/g;
const FILE_NAME_PATTERN =
  /\b[\w-]+\.(?:ts|tsx|js|mjs|cjs|json|md|txt|csv|xlsx|xlsm|xls|pdf|docx|doc|pptx|png|jpg|jpeg|gif|yaml|yml|sql|py|sh|html|xml|zip|msg|eml)\b/g;
const QUOTED_PATTERN = /"([^"\n]{3,60})"/g;

const STOPWORDS = new Set([
  'the',
  'and',
  'or',
  'of',
  'to',
  'a',
  'an',
  'in',
  'on',
  'for',
  'with',
  'true',
  'false',
  'null',
  'none',
  'ok',
  'error',
  'done',
  'yes',
  'no',
  'string',
  'number',
  'object',
]);

interface Candidate {
  kind: RunMapIdentifierKind;
  value: string;
}

const trimPunctuation = (value: string): string =>
  value.replace(/[.,;:)\]]+$/, '');

function* scan(
  pattern: RegExp,
  text: string,
  group = 0,
): Generator<string, void, undefined> {
  pattern.lastIndex = 0;
  for (;;) {
    const match = pattern.exec(text);
    if (!match) return;
    const value = match[group];
    if (value !== undefined) yield value;
  }
}

/** Strings nested in a parsed JSON argument object, keys excluded. */
function* jsonStrings(
  value: unknown,
  depth: number,
): Generator<string, void, undefined> {
  if (typeof value === 'string') {
    yield value;
    return;
  }
  if (depth === 0 || typeof value !== 'object' || value === null) return;
  const children = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) yield* jsonStrings(child, depth - 1);
}

function isQuotable(value: string, max: number): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length >= QUOTED_MIN_CHARS &&
    trimmed.length <= max &&
    !trimmed.includes('\n') &&
    !/^[\d\s.,%-]+$/.test(trimmed) &&
    !STOPWORDS.has(trimmed.toLowerCase())
  );
}

/** Identifier candidates of one text, in the order found; `isArgs` adds the JSON string values. */
function candidatesOf(
  text: string,
  isArgs: boolean,
  maxValueChars: number,
): Candidate[] {
  const window = text.slice(0, SCAN_CHARS);
  const found: Candidate[] = [];
  const taken = new Set<string>();
  const take = (kind: RunMapIdentifierKind, raw: string) => {
    const value = raw.trim().slice(0, maxValueChars);
    if (value.length === 0 || taken.has(value)) return;
    taken.add(value);
    found.push({ kind, value });
  };

  for (const url of scan(URL_PATTERN, window))
    take('url', trimPunctuation(url));
  // Masked, so a url's path segments are not read again as a path.
  const masked = window.replace(URL_PATTERN, ' ');
  for (const uuid of scan(UUID_PATTERN, masked))
    take('uuid', uuid.toLowerCase());
  for (const id of scan(ID_PATTERN, masked)) {
    if (!/_\d+$/.test(id)) take('id', id);
  }
  for (const path of scan(SLASH_PATH_PATTERN, masked, 1)) {
    if (path.length >= MIN_PATH_CHARS && !path.includes('//')) {
      take('path', trimPunctuation(path));
    }
  }
  for (const file of scan(FILE_NAME_PATTERN, masked)) take('path', file);

  if (isArgs) {
    try {
      for (const value of jsonStrings(JSON.parse(window), ARG_DEPTH)) {
        if (isQuotable(value, QUOTED_ARG_MAX_CHARS)) take('quoted', value);
      }
    } catch {
      // Not JSON: the text scans above already covered it.
    }
  } else {
    let quoted = 0;
    for (const value of scan(QUOTED_PATTERN, masked, 1)) {
      if (quoted >= QUOTED_RESULTS_PER_ENTRY) break;
      if (isQuotable(value, QUOTED_RESULT_MAX_CHARS)) {
        take('quoted', value);
        quoted++;
      }
    }
  }
  return found;
}

export interface ExtractIdentifiersOptions {
  maxIdentifiers: number;
  maxIdentifierChars: number;
  maxIdentifiersPerEntry: number;
  maxRefsPerKey: number;
}

export interface ExtractedIdentifiers {
  identifiers: RunMapIdentifier[];
  /** Distinct identifiers before the cap. */
  total: number;
}

/**
 * Paths, urls, prefixed ids, uuids and short quoted strings mentioned in tool
 * calls, tool results and human messages, each with the entries that mention
 * it. The system prompt and the model's thinking are left out: the one is
 * fixed, the other is not a fact about the run.
 */
export function extractIdentifiers(
  entries: readonly RunTimelineEntry[],
  options: ExtractIdentifiersOptions,
): ExtractedIdentifiers {
  const found = new Map<
    string,
    RunMapIdentifier & { first: number; refsTotal: number }
  >();
  for (const [index, entry] of entries.entries()) {
    if (
      entry.kind !== 'tool.call' &&
      entry.kind !== 'tool.result' &&
      entry.kind !== 'human'
    ) {
      continue;
    }
    const seen = new Set<string>();
    let kept = 0;
    for (const text of entryTexts(entry)) {
      for (const candidate of candidatesOf(
        text,
        entry.kind === 'tool.call',
        options.maxIdentifierChars,
      )) {
        if (kept >= options.maxIdentifiersPerEntry) break;
        const key = `${candidate.kind}\u0000${candidate.value}`;
        if (seen.has(key)) continue;
        seen.add(key);
        kept++;
        const existing = found.get(key);
        if (existing) {
          existing.count++;
          if (existing.refs.length < options.maxRefsPerKey) {
            existing.refs.push(entry.ref);
          }
        } else {
          found.set(key, {
            ...candidate,
            count: 1,
            refs: [entry.ref],
            first: index,
            refsTotal: 1,
          });
        }
      }
    }
  }
  const sorted = [...found.values()].sort(
    (left, right) => right.count - left.count || left.first - right.first,
  );
  return {
    identifiers: sorted
      .slice(0, options.maxIdentifiers)
      .map(
        ({ first: _first, refsTotal: _refsTotal, ...identifier }) => identifier,
      ),
    total: sorted.length,
  };
}
