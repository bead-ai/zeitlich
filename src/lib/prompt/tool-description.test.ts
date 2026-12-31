import { defineToolDescription } from './tool-description.ts';

import { describe, expect, it } from 'vitest';

const description = defineToolDescription<{ workers: boolean; who: string }>()({
  intro: ({ who }) => `Ask the ${who} a question.`,
  bullets: {
    turn: ({ workers }) => workers && 'Refused while a worker is at work.',
    options: 'Put the option you would choose first.',
    reply: ({ who }) => `The ${who} replies later.`,
  },
});

describe('defineToolDescription', () => {
  it('renders the introduction, then the bullets in the order declared', () => {
    expect(description.render({ workers: true, who: 'user' })).toBe(
      'Ask the user a question.\n\n- Refused while a worker is at work.\n- Put the option you would choose first.\n- The user replies later.',
    );
  });

  it('leaves out a bullet the options switch off', () => {
    expect(description.render({ workers: false, who: 'user' })).toBe(
      'Ask the user a question.\n\n- Put the option you would choose first.\n- The user replies later.',
    );
  });

  it('lets an agent omit, replace and insert bullets by name', () => {
    expect(
      description.render(
        { workers: true, who: 'user' },
        {
          omit: ['reply'],
          replace: { options: 'Give no options.' },
          insert: [
            { before: 'turn', bullet: 'First.' },
            { after: 'turn', bullet: 'Ask one question at a time.' },
            { after: 'reply', bullet: 'Last.' },
          ],
        },
      ),
    ).toBe(
      'Ask the user a question.\n\n- First.\n- Refused while a worker is at work.\n- Ask one question at a time.\n- Give no options.\n- Last.',
    );
  });

  it('keeps a bullet inserted beside one the options switch off', () => {
    expect(
      description.render(
        { workers: false, who: 'user' },
        {
          omit: ['options', 'reply'],
          insert: [{ after: 'turn', bullet: 'Ask one question at a time.' }],
        },
      ),
    ).toBe('Ask the user a question.\n\n- Ask one question at a time.');
  });

  it('renders the introduction alone when no bullet is left', () => {
    expect(
      description.render(
        { workers: false, who: 'user' },
        { omit: ['options', 'reply'] },
      ),
    ).toBe('Ask the user a question.');
  });

  it('refuses a name that is not one of its bullets', () => {
    const input = { workers: true, who: 'user' };
    expect(() =>
      description.render(input, { omit: ['missing' as 'turn'] }),
    ).toThrow('omit names "missing"');
    expect(() =>
      description.render(input, { replace: { ['missing' as 'turn']: 'x' } }),
    ).toThrow('replace names "missing"');
    expect(() =>
      description.render(input, {
        insert: [{ after: 'missing' as 'turn', bullet: 'x' }],
      }),
    ).toThrow('insert names "missing"');
  });
});
