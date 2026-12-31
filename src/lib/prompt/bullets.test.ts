import { defineBullets } from './bullets.ts';

import { describe, expect, it } from 'vitest';

const rule = defineBullets()({
  first: 'Cite a place before you rely on it.',
  second: 'Reference it by its ID.',
});

describe('defineBullets', () => {
  it('renders the shared bullets with an agent’s own beside them', () => {
    expect(
      rule.render(undefined, {
        insert: [{ after: 'first', bullet: 'Cite evidence files only.' }],
      }),
    ).toBe(
      '- Cite a place before you rely on it.\n- Cite evidence files only.\n- Reference it by its ID.',
    );
  });

  it('renders nothing when no bullet is left', () => {
    expect(rule.render(undefined, { omit: ['first', 'second'] })).toBeNull();
  });
});
