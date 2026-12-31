/**
 * Strict tool use keeps the sidecar's input valid JSON, not its items apart:
 * a model that closes a string with the wrong mark goes on writing the item's
 * next fields, and the next items, inside that string. Such an item carries
 * the first one's category and the last one's other fields, so none of it can
 * be attributed and it is dropped whole.
 */

const FIELD_NAMES = [
  'category',
  'subject',
  'severity',
  'summary',
  'evidence',
  'confidence',
  'standing',
  'resolvedTurn',
  'refs',
  'places',
  'reason',
  'turn',
  'quote',
  'item',
  'result',
  'agreement',
  'detail',
].join('|');

const NEXT_FIELD = new RegExp(`,\\s*(\\{)?\\s*"(?:${FIELD_NAMES})"\\s*:`, 'g');
const CLOSING_TAG = new RegExp(`</(${FIELD_NAMES}|parameter)>`, 'i');
const TRAILING_SUBJECT = /\bSubject:?\s[^()]{1,80}\)\s*$/;

const count = (text: string, mark: string): number =>
  text.split(mark).length - 1;

/** Whether a text runs on into other fields. JSON the text quotes whole, its braces opened inside it, does not count. */
export function holdsOtherFields(text: string): boolean {
  for (const match of text.matchAll(NEXT_FIELD)) {
    const before = text.slice(0, match.index);
    const depth = count(before, '{') - count(before, '}');
    // A run-on reaches the next object only by closing one it never opened;
    // a quoted list opens and closes each of its own.
    if (match[1] ? depth < 0 : depth <= 0) return true;
  }
  const tag = CLOSING_TAG.exec(text);
  if (tag?.[1] && !text.slice(0, tag.index).includes(`<${tag[1]}`)) return true;
  return TRAILING_SUBJECT.test(text) && count(text, ')') > count(text, '(');
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// A quote is the run's words, which may be anything.
const isMerged = (item: unknown): boolean =>
  isRecord(item) &&
  Object.entries(item).some(
    ([key, value]) =>
      key !== 'quote' && typeof value === 'string' && holdsOtherFields(value),
  );

/** `answer` without the list items that run into one another, and where those were. */
export function dropMergedItems(answer: unknown): {
  value: unknown;
  merged: string[];
} {
  const merged: string[] = [];
  const walk = (node: unknown, path: string): unknown => {
    if (Array.isArray(node)) {
      return node.flatMap((item: unknown, index) => {
        const at = `${path}.${index}`;
        if (!isMerged(item)) return [walk(item, at)];
        merged.push(at);
        return [];
      });
    }
    if (!isRecord(node)) return node;
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => [
        key,
        walk(value, path ? `${path}.${key}` : key),
      ]),
    );
  };
  return { value: walk(answer, ''), merged };
}
