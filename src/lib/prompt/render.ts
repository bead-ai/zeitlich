import { toApplicationDefect } from '../../errors-temporal/index.ts';

import type { ListItem, Renderable, Scalar } from './types.ts';

const TAG_NAME = /^[a-z][a-z0-9_]*$/;

export function assertTagName(tag: string): void {
  if (!TAG_NAME.test(tag)) {
    throw toApplicationDefect(
      new Error(`Prompt tag "${tag}" must match ${TAG_NAME.source}`),
    );
  }
}

function listLines(items: readonly ListItem[], ordered: boolean): string[] {
  const lines: string[] = [];
  let number = 0;
  // Starts true so a leading sub-list, which has no item to hang under,
  // renders at this level instead of vanishing.
  let previousKept = true;
  let previousPrefixWidth = 0;
  for (const item of items) {
    if (Array.isArray(item)) {
      if (!previousKept) continue;
      const indent = ' '.repeat(previousPrefixWidth);
      for (const line of listLines(item as readonly ListItem[], false)) {
        lines.push(indent + line);
      }
      continue;
    }
    const text = typeof item === 'string' ? item.trim() : '';
    previousKept = text !== '';
    if (!previousKept) continue;
    number += 1;
    const prefix = ordered ? `${number}. ` : '- ';
    previousPrefixWidth = prefix.length;
    const [first, ...rest] = text.split('\n');
    lines.push(prefix + first);
    const continuation = ' '.repeat(prefix.length);
    for (const line of rest) lines.push(line === '' ? '' : continuation + line);
  }
  return lines;
}

/**
 * Renders a markdown list, dropping falsy items (`false` included), or null
 * when none is left. Ordered lists are numbered after dropping, so the
 * numbers stay consecutive.
 */
export function list(
  items: readonly ListItem[],
  options: { ordered?: boolean } = {},
): string | null {
  const text = listLines(items, options.ordered ?? false).join('\n');
  return text === '' ? null : text;
}

function scalarText(value: Scalar): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  // `JSON.stringify({})`: an empty object says nothing, like empty text.
  if (typeof value === 'string' && value.trim() === '{}') return '';
  return String(value);
}

function joined(content: Renderable): string {
  return Array.isArray(content)
    ? (content as readonly Scalar[]).map(scalarText).join('')
    : scalarText(content as Scalar);
}

/** The text a {@link Renderable} renders as, or null when it is empty. */
export function renderContent(content: Renderable): string | null {
  const text = joined(content).trim();
  return text === '' ? null : text;
}

/** Wraps content in a tag, or returns null when the content is empty. */
export function xml(tag: string, content: Renderable): string | null {
  assertTagName(tag);
  const body = renderContent(content);
  return body === null ? null : `<${tag}>${body}</${tag}>`;
}
