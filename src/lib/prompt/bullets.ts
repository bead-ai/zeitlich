import { toApplicationDefect } from '../../errors-temporal/index.ts';

import { list } from './render.ts';
import type { Falsy } from './types.ts';

/** One named bullet: text, or text worked out from the options. */
export type Bullet<I> = string | Falsy | ((input: I) => string | Falsy);

/** A bullet of the agent's own, placed beside one of the shared ones. */
export type InsertedBullet<K extends string> = { bullet: string } & (
  | { after: K; before?: never }
  | { before: K; after?: never }
);

/** How one agent's bullets depart from the shared ones. */
export interface BulletChanges<K extends string> {
  omit?: readonly K[];
  replace?: { readonly [P in K]?: string };
  insert?: readonly InsertedBullet<K>[];
}

export interface Bullets<I, K extends string> {
  readonly order: readonly K[];
  /** The bullets that render for these options as a list, or null when none is left. */
  render(input: I, changes?: BulletChanges<K>): string | null;
}

function invalid(message: string): never {
  throw toApplicationDefect(new Error(message));
}

/**
 * Named bullets that more than one agent's prompt shares, each a value or a
 * function of the options. They render as a list in the order declared; one
 * that renders empty is left out.
 *
 * @example
 * ```typescript
 * const rule = defineBullets<{ workers: boolean }>()({
 *   turn: ({ workers }) => workers && 'Refused while a worker is at work.',
 *   options: 'Put the option you would choose first.',
 * });
 * rule.render({ workers: true }, {
 *   insert: [{ after: 'turn', bullet: 'Ask one question at a time.' }],
 * });
 * ```
 */
export function defineBullets<I = void>() {
  return <K extends string>(
    bullets: {
      readonly [P in K]: Bullet<I>;
    },
  ): Bullets<I, K> => {
    const order = Object.keys(bullets) as K[];
    const known = new Set<string>(order);
    const assertKnown = (name: string, use: string) => {
      if (!known.has(name)) {
        invalid(
          `A bullet list's ${use} names "${name}", which is not one of: ${order.join(', ')}`,
        );
      }
    };

    const textOf = (name: K, input: I): string | Falsy => {
      const bullet: Bullet<I> = bullets[name];
      return typeof bullet === 'function' ? bullet(input) : bullet;
    };

    return {
      order,
      render(input, changes = {}) {
        const omitted = new Set<string>(changes.omit ?? []);
        const replaced: Partial<Record<string, string>> = changes.replace ?? {};
        const inserted = changes.insert ?? [];
        for (const name of omitted) assertKnown(name, 'omit');
        for (const name of Object.keys(replaced)) assertKnown(name, 'replace');
        for (const { after, before } of inserted) {
          const anchor = after ?? before;
          if ((after === undefined) === (before === undefined) || !anchor) {
            invalid('An inserted bullet needs exactly one of after or before');
          }
          assertKnown(anchor, 'insert');
        }
        const insertedAt = (key: 'after' | 'before', name: K) =>
          inserted
            .filter((entry) => entry[key] === name)
            .map((entry) => entry.bullet);

        return list(
          order.flatMap((name) => [
            ...insertedAt('before', name),
            omitted.has(name) ? null : (replaced[name] ?? textOf(name, input)),
            ...insertedAt('after', name),
          ]),
        );
      },
    };
  };
}
