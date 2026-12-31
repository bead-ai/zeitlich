import { capText } from '../run-timeline/entry-text.ts';

/** Argument fields worth showing first, in order. */
const LEADING_KEYS = [
  'path',
  'file',
  'filePath',
  'pattern',
  'query',
  'command',
  'cmd',
  'url',
  'name',
  'id',
  'prompt',
  'description',
];
const MAX_DIGEST_KEYS = 3;
const MAX_DIGEST_VALUE_CHARS = 24;

function digestValue(value: unknown): string {
  if (typeof value === 'string') {
    return JSON.stringify(capText(value, MAX_DIGEST_VALUE_CHARS));
  }
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null
  ) {
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.length}]`;
  if (typeof value === 'object') {
    return `{${Object.keys(value).length}}`;
  }
  return '?';
}

/**
 * The arguments cut to a few named fields: the ones a reader scans for first,
 * then the rest in order. Arguments that are not a JSON object are cut as text.
 */
export function argDigest(args: string, maxChars: number): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return capText(args, maxChars);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return capText(args, maxChars);
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  const ordered = [
    ...LEADING_KEYS.filter((key) => keys.includes(key)),
    ...keys.filter((key) => !LEADING_KEYS.includes(key)),
  ];
  const parts = ordered
    .slice(0, MAX_DIGEST_KEYS)
    .map((key) => `${key}=${digestValue(record[key])}`);
  const more = ordered.length > MAX_DIGEST_KEYS ? ', …' : '';
  return capText(`{${parts.join(', ')}${more}}`, maxChars);
}

/** `340`, `1.2k`, `3.4M`. */
export function formatSize(chars: number): string {
  if (chars < 1_000) return String(chars);
  if (chars < 1_000_000) return `${(chars / 1_000).toFixed(1)}k`;
  return `${(chars / 1_000_000).toFixed(1)}M`;
}
