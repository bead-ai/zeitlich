import { toApplicationDefect } from '../../errors-temporal/index.ts';

import { type Bullet, type BulletChanges, defineBullets } from './bullets.ts';
import { renderContent } from './render.ts';
import type { PromptContent } from './types.ts';

/** One bullet of a tool description: text, or text worked out from the tool's options. */
export type ToolBullet<I> = Bullet<I>;

/** How one agent's description departs from the tool's own. */
export type ToolDescriptionChanges<K extends string> = BulletChanges<K>;

export interface ToolDescription<I, K extends string> {
  readonly order: readonly K[];
  /** The introduction, a blank line, then the bullets that render for these options. */
  render(input: I, changes?: ToolDescriptionChanges<K>): string;
}

/**
 * A tool description as an introduction and named bullets, each a value or a
 * function of the tool's options. The bullets render as a list in the order
 * declared; one that renders empty is left out.
 *
 * @example
 * ```typescript
 * const description = defineToolDescription<{ workers: boolean }>()({
 *   intro: 'Ask the user a question.',
 *   bullets: {
 *     turn: ({ workers }) => workers && 'Refused while a worker is at work.',
 *     options: 'Put the option you would choose first.',
 *   },
 * });
 * description.render({ workers: true }, {
 *   insert: [{ after: 'turn', bullet: 'Ask one question at a time.' }],
 * });
 * ```
 */
export function defineToolDescription<I = void>() {
  return <K extends string>(spec: {
    intro: PromptContent<I>;
    bullets: { readonly [P in K]: ToolBullet<I> };
  }): ToolDescription<I, K> => {
    const bullets = defineBullets<I>()(spec.bullets);
    return {
      order: bullets.order,
      render(input, changes) {
        const rendered = bullets.render(input, changes);
        const intro = renderContent(
          typeof spec.intro === 'function' ? spec.intro(input) : spec.intro,
        );
        if (intro === null) {
          throw toApplicationDefect(
            new Error('A tool description needs an introduction'),
          );
        }
        return rendered === null ? intro : `${intro}\n\n${rendered}`;
      },
    };
  };
}
