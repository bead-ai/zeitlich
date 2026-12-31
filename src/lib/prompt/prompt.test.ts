import { definePrompt } from './prompt.ts';
import { list, xml } from './render.ts';
import { defineSystemPrompt, defineUserPrompt } from './sections.ts';

import { describe, expect, it } from 'vitest';

describe('definePrompt', () => {
  it('renders sections in the order given, wrapping tagged ones', () => {
    const prompt = definePrompt<{ name: string }>([
      { tag: 'greeting', content: ({ name }) => `Hello ${name}.` },
      'Untagged text.',
      { tag: 'steps', content: list(['One', 'Two']) },
    ]);

    expect(prompt({ name: 'Ada' })).toBe(
      '<greeting>Hello Ada.</greeting>\n\nUntagged text.\n\n<steps>- One\n- Two</steps>',
    );
  });

  it('leaves out empty sections and returns null when all are empty', () => {
    const prompt = definePrompt<{ extra?: string }>([
      { tag: 'extra', content: ({ extra }) => extra },
      ({ extra }) => (extra ? 'Untagged.' : null),
      { tag: 'empty', content: [null, '', undefined] },
    ]);

    expect(prompt({})).toBeNull();
    expect(prompt({ extra: 'More.' })).toBe(
      '<extra>More.</extra>\n\nUntagged.',
    );
  });

  it('takes no argument when it needs no input', () => {
    expect(definePrompt(['Static.'])()).toBe('Static.');
  });

  it('nests XML by joining arrays of xml() calls', () => {
    const examples = definePrompt<{ cases: { bad: string; good?: string }[] }>([
      {
        tag: 'examples',
        content: ({ cases }) =>
          cases.map((example) =>
            xml('example', [
              xml('bad', example.bad),
              xml('good', example.good),
            ]),
          ),
      },
    ]);

    expect(examples({ cases: [{ bad: 'B', good: 'G' }, { bad: 'C' }] })).toBe(
      '<examples><example><bad>B</bad><good>G</good></example><example><bad>C</bad></example></examples>',
    );
    expect(examples({ cases: [] })).toBeNull();
  });

  it('refuses an invalid tag', () => {
    expect(() => definePrompt([{ tag: 'Bad-Tag', content: 'x' }])).toThrow(
      'must match',
    );
  });
});

describe('defineSystemPrompt', () => {
  const system = defineSystemPrompt();

  it('renders sections in the fixed order, whatever order they are given in', () => {
    expect(
      system.render({ objective: 'Do the task.', role: 'You are a tester.' }),
    ).toBe(
      '<role>You are a tester.</role>\n\n<objective>Do the task.</objective>',
    );
  });

  it('leaves out sections that are absent or empty', () => {
    expect(
      system.render({
        role: 'Role.',
        context: null,
        objective: '   ',
        rules: [],
      }),
    ).toBe('<role>Role.</role>');
  });

  it('takes a prompt function result as a section value', () => {
    const instructions = definePrompt<{ resumed: boolean }>([
      ({ resumed }) => list(['Point A', resumed && 'Point B', 'Point C']),
    ]);

    expect(system.render({ workflow: instructions({ resumed: false }) })).toBe(
      '<workflow>- Point A\n- Point C</workflow>',
    );
  });

  it('places inserted sections before or after their anchor, in declaration order', () => {
    expect(
      system.render({
        role: 'R',
        objective: 'T',
        insert: [
          { tag: 'second', after: 'role', content: '2' },
          { tag: 'third', after: 'role', content: '3' },
          { tag: 'first', before: 'role', content: '1' },
        ],
      }),
    ).toBe(
      [
        '<first>1</first>',
        '<role>R</role>',
        '<second>2</second>',
        '<third>3</third>',
        '<objective>T</objective>',
      ].join('\n\n'),
    );
  });

  it('keeps an inserted section in place when its anchor is absent', () => {
    expect(
      system.render({
        role: 'R',
        output: 'O',
        insert: [{ tag: 'glossary', after: 'context', content: 'Terms.' }],
      }),
    ).toBe(
      '<role>R</role>\n\n<glossary>Terms.</glossary>\n\n<output>O</output>',
    );
  });

  it('returns blocks split at cacheAfter', () => {
    expect(
      system.render({ role: 'R', objective: 'T', cacheAfter: 'role' }),
    ).toEqual([
      { type: 'text', text: '<role>R</role>' },
      { type: 'cachePoint', cachePoint: { type: 'default' } },
      { type: 'text', text: '<objective>T</objective>' },
    ]);
  });

  it('puts a TTL on the cache point when cacheAfter asks for one', () => {
    expect(
      system.render({
        role: 'R',
        objective: 'T',
        cacheAfter: { tag: 'role', ttl: '1h' },
      }),
    ).toEqual([
      { type: 'text', text: '<role>R</role>' },
      { type: 'cachePoint', cachePoint: { type: 'default', ttl: '1h' } },
      { type: 'text', text: '<objective>T</objective>' },
    ]);
  });

  it('drops the cache point when nothing precedes it', () => {
    expect(system.render({ objective: 'T', cacheAfter: 'role' })).toEqual([
      { type: 'text', text: '<objective>T</objective>' },
    ]);
  });

  it('uses an agent-defined order', () => {
    const custom = defineSystemPrompt(['goal', 'rules']);

    expect(custom.render({ rules: 'Follow them.', goal: 'Win.' })).toBe(
      '<goal>Win.</goal>\n\n<rules>Follow them.</rules>',
    );
  });

  it('refuses values the types cannot rule out', () => {
    const values = { role: 'R', unknown: 'U' } as Record<string, string>;
    expect(() => system.render(values)).toThrow('Prompt section "unknown"');
    expect(() =>
      system.render({
        insert: [{ tag: 'role', after: 'objective', content: 'x' }],
      }),
    ).toThrow('used more than once');
    expect(() =>
      system.render({
        insert: [
          { tag: 'extra', after: 'objective', content: 'x' },
          { tag: 'extra', before: 'objective', content: 'y' },
        ],
      }),
    ).toThrow('used more than once');
    expect(() =>
      system.render({
        insert: [{ tag: 'Bad-Tag', after: 'objective', content: 'x' }],
      }),
    ).toThrow('must match');
    expect(() =>
      system.render({
        insert: [
          { tag: 'extra', after: 'nowhere' as 'objective', content: 'x' },
        ],
      }),
    ).toThrow('exactly one of after or before');
    expect(() => system.render({ cacheAfter: 'nowhere' })).toThrow(
      'cacheAfter names "nowhere"',
    );
    expect(() => defineSystemPrompt(['a', 'a'])).toThrow('listed twice');
    expect(() => defineSystemPrompt(['insert'])).toThrow('reserved');
  });

  it('checks section names, anchors and input at the type level', () => {
    // Never called: tsc checks these, and the runtime checks would throw.
    const typeChecks = () => {
      const user = defineUserPrompt();
      // @ts-expect-error role is not a user message section
      user.render({ role: 'R' });
      // @ts-expect-error anchors name a section in the order
      user.render({ insert: [{ tag: 'x', after: 'role', content: 'x' }] });
      // @ts-expect-error section values are rendered already, not functions
      user.render({ question: () => 'T' });
      // @ts-expect-error a cacheAfter render returns blocks
      const blocks: string = user.render({
        question: 'T',
        cacheAfter: 'question',
      });
      // @ts-expect-error the input has no age
      definePrompt<{ name: string }>([({ age }) => age]);
      return blocks;
    };
    expect(typeChecks).toBeTypeOf('function');
  });
});

describe('list', () => {
  it('drops falsy items', () => {
    expect(list(['Point A', false, null, '', 'Point C'])).toBe(
      '- Point A\n- Point C',
    );
  });

  it('returns null when every item is dropped', () => {
    expect(list([false, null, ''])).toBeNull();
  });

  it('indents a sub-list under its item, and drops it with that item', () => {
    const items = (stored: boolean) => [
      'Log in.',
      !stored && 'You cannot log in:',
      ['Report it.', 'Stop.'],
    ];

    expect(list(items(false))).toBe(
      '- Log in.\n- You cannot log in:\n  - Report it.\n  - Stop.',
    );
    expect(list(items(true))).toBe('- Log in.');
  });

  it('numbers an ordered list after dropping items', () => {
    expect(
      list(['One', false, 'Two', ['Detail'], 'Three'], { ordered: true }),
    ).toBe('1. One\n2. Two\n   - Detail\n3. Three');
  });

  it('indents the continuation lines of a multi-line item', () => {
    expect(list(['First line\nsecond line'])).toBe(
      '- First line\n  second line',
    );
  });

  it('renders a leading sub-list at the current level', () => {
    expect(list([['Nested'], 'Item'])).toBe('- Nested\n- Item');
  });
});

describe('xml', () => {
  it('wraps content on one line', () => {
    expect(xml('role', 'You are a tester.')).toBe(
      '<role>You are a tester.</role>',
    );
  });

  it('joins arrays with nothing between, dropping empty items', () => {
    expect(xml('a', ['x', null, 'y', undefined, '', 'z'])).toBe('<a>xyz</a>');
  });

  it('accepts only scalars or a flat array of them', () => {
    // Never called: tsc checks it.
    const typeChecks = () =>
      // @ts-expect-error a nested array is not a value
      xml('a', ['x', ['y']]);
    expect(typeChecks).toBeTypeOf('function');
  });

  it('renders numbers and booleans as text', () => {
    expect(xml('count', 3)).toBe('<count>3</count>');
    expect(xml('flags', [true, ' ', false])).toBe('<flags>True False</flags>');
  });

  it('returns null for empty content', () => {
    expect(xml('a', '')).toBeNull();
    expect(xml('a', '  ')).toBeNull();
    expect(xml('a', [])).toBeNull();
    expect(xml('a', [null, ''])).toBeNull();
    expect(xml('a', null)).toBeNull();
  });

  it('drops an empty object, as getEnclosedInstructions does', () => {
    expect(xml('a', JSON.stringify({}))).toBeNull();
    expect(xml('a', ' {} ')).toBeNull();
    expect(xml('a', ['x', '{}', 'y'])).toBe('<a>xy</a>');
    expect(xml('a', '{"k":1}')).toBe('<a>{"k":1}</a>');
  });
});
