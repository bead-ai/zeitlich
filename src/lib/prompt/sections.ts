import { toApplicationDefect } from '../../errors-temporal/index.ts';

import { assertTagName, xml } from './render.ts';
import type {
  CacheAfter,
  PromptBlock,
  PromptSections,
  Renderable,
  SectionValues,
} from './types.ts';

// General and static first; the reminders and the question last, where the
// model's attention is strongest.
export const SYSTEM_PROMPT_SECTIONS = [
  'role',
  'context',
  'objective',
  'workflow',
  'rules',
  'tool_guidance',
  'output',
  'safety',
  'stop_conditions',
  'reminders',
] as const;

export const USER_MESSAGE_SECTIONS = [
  'frame',
  'environment',
  'reference',
  'material',
  'examples',
  'instructions',
  'output_overrides',
  'question',
] as const;

export type SystemPromptSection = (typeof SYSTEM_PROMPT_SECTIONS)[number];
export type UserMessageSection = (typeof USER_MESSAGE_SECTIONS)[number];

const OPTION_KEYS = new Set(['insert', 'cacheAfter']);

function invalid(message: string): never {
  throw toApplicationDefect(new Error(message));
}

function resolveSlots<S extends string>(
  order: readonly S[],
  values: SectionValues<S> & { cacheAfter?: unknown },
): { tag: string; content: Renderable }[] {
  const predefined = new Set<string>(order);
  const given = values as Record<string, unknown>;
  for (const key of Object.keys(given)) {
    if (!predefined.has(key) && !OPTION_KEYS.has(key)) {
      invalid(`Prompt section "${key}" is not one of: ${order.join(', ')}`);
    }
  }

  const insert = values.insert ?? [];
  const inserted = new Set<string>();
  for (const section of insert) {
    assertTagName(section.tag);
    if (predefined.has(section.tag) || inserted.has(section.tag)) {
      invalid(`Prompt tag "${section.tag}" is used more than once`);
    }
    inserted.add(section.tag);
    const anchor = section.after ?? section.before;
    if (
      (section.after === undefined) === (section.before === undefined) ||
      anchor === undefined ||
      !predefined.has(anchor)
    ) {
      invalid(
        `Inserted prompt section "${section.tag}" needs exactly one of after or before, naming one of: ${order.join(', ')}`,
      );
    }
  }

  const insertedAt = (key: 'after' | 'before', tag: string) =>
    insert
      .filter((section) => section[key] === tag)
      .map((section) => ({ tag: section.tag, content: section.content }));

  return order.flatMap((tag) => [
    ...insertedAt('before', tag),
    { tag, content: given[tag] as Renderable },
    ...insertedAt('after', tag),
  ]);
}

function sectionsWithOrder<S extends string>(
  order: readonly S[],
): PromptSections<S> {
  const seen = new Set<string>();
  for (const tag of order) {
    assertTagName(tag);
    if (OPTION_KEYS.has(tag)) invalid(`Prompt tag "${tag}" is reserved`);
    if (seen.has(tag)) invalid(`Prompt tag "${tag}" is listed twice`);
    seen.add(tag);
  }

  const renderSlots = (slots: { tag: string; content: Renderable }[]) =>
    slots
      .map(({ tag, content }) => xml(tag, content))
      .filter((text) => text !== null)
      .join('\n\n');

  function render(
    values: SectionValues<S> & { cacheAfter: CacheAfter<S> },
  ): PromptBlock[];
  function render(
    values: SectionValues<S> & { cacheAfter?: undefined },
  ): string;
  function render(
    values: SectionValues<S> & { cacheAfter?: CacheAfter<S> },
  ): string | PromptBlock[] {
    const slots = resolveSlots(order, values);
    if (values.cacheAfter === undefined) return renderSlots(slots);
    const { tag: cacheAfter, ttl } =
      typeof values.cacheAfter === 'string'
        ? { tag: values.cacheAfter, ttl: undefined }
        : values.cacheAfter;

    const cacheIndex = slots.findIndex((slot) => slot.tag === cacheAfter);
    if (cacheIndex === -1) {
      invalid(`cacheAfter names "${cacheAfter}", which is not a tag here`);
    }
    const head = renderSlots(slots.slice(0, cacheIndex + 1));
    const tail = renderSlots(slots.slice(cacheIndex + 1));
    const blocks: PromptBlock[] = [];
    if (head !== '') {
      blocks.push(
        { type: 'text', text: head },
        {
          type: 'cachePoint',
          cachePoint: { type: 'default', ...(ttl && { ttl }) },
        },
      );
    }
    if (tail !== '') blocks.push({ type: 'text', text: tail });
    return blocks;
  }

  return { order, render };
}

/**
 * A system prompt's sections in a fixed order, each wrapped in its tag; a
 * section left out or empty renders as nothing.
 */
export function defineSystemPrompt(): PromptSections<SystemPromptSection>;
export function defineSystemPrompt<const S extends string>(
  order: readonly S[],
): PromptSections<S>;
export function defineSystemPrompt(
  order: readonly string[] = SYSTEM_PROMPT_SECTIONS,
): PromptSections<string> {
  return sectionsWithOrder(order);
}

/** As {@link defineSystemPrompt}, for a user message. */
export function defineUserPrompt(): PromptSections<UserMessageSection>;
export function defineUserPrompt<const S extends string>(
  order: readonly S[],
): PromptSections<S>;
export function defineUserPrompt(
  order: readonly string[] = USER_MESSAGE_SECTIONS,
): PromptSections<string> {
  return sectionsWithOrder(order);
}
