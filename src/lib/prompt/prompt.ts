import { assertTagName, renderContent, xml } from './render.ts';
import type { Prompt, PromptSection } from './types.ts';

/**
 * A prompt built from input: its sections render in the order given, each
 * wrapped in its tag when it has one, and an empty section is left out.
 */
export function definePrompt<I = void>(
  sections: readonly PromptSection<I>[],
): Prompt<I> {
  for (const section of sections) {
    if (isTagged(section)) assertTagName(section.tag);
  }
  return (input) => {
    const parts = sections
      .map((section) => {
        if (!isTagged(section)) return renderContent(resolve(section, input));
        return xml(section.tag, resolve(section.content, input));
      })
      .filter((part) => part !== null);
    return parts.length > 0 ? parts.join('\n\n') : null;
  };
}

function isTagged<I>(
  section: PromptSection<I>,
): section is Extract<PromptSection<I>, { tag: string }> {
  return (
    typeof section === 'object' &&
    section !== null &&
    !Array.isArray(section) &&
    'tag' in section
  );
}

function resolve<I>(
  content: Exclude<PromptSection<I>, { tag: string }>,
  input: I,
) {
  return typeof content === 'function' ? content(input) : content;
}
