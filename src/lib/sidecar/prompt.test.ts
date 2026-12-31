import {
  MAX_FINAL_NOTES_CHARS,
  MAX_SIDECAR_REASONING_CHARS,
  sidecarCoveredTurnsParagraph,
  sidecarFinalInstruction,
  sidecarReasoningParagraph,
  sidecarTurnInstruction,
  sidecarTurnNumberingParagraph,
} from './prompt.ts';
import { SIDECAR_ANALYSIS_TOOL, sidecarTools } from './tools.ts';
import type { SidecarEntry } from './types.ts';

import { describe, expect, it } from 'vitest';

describe('sidecar instructions', () => {
  it('names how many of the latest turns it covers, as assistant messages', () => {
    expect(sidecarTurnInstruction({ turns: 1 })).toContain(
      "the assistant's latest turn (its last assistant message above and the tool results that answer it) only",
    );
    expect(sidecarTurnInstruction({ turns: 4 })).toContain(
      "the assistant's latest 4 turns (its last 4 assistant messages above and the tool results that answer them) only",
    );
  });

  it('hands over the previous note so the next one does not repeat it', () => {
    expect(sidecarTurnInstruction({ turns: 1 })).not.toContain('last note');
    expect(
      sidecarTurnInstruction({ turns: 1, previous: 'It read the ledger.' }),
    ).toContain('the last note read: "It read the ledger."');
  });

  it('asks for the note through its tool, with the problem categories', () => {
    const text = sidecarTurnInstruction({ turns: 1 });
    expect(text).toContain('by calling sidecar_record_note, and no other tool');
    expect(text).toContain('"refs"');
    expect(text).toContain('wasted_effort');
  });

  it('asks for the summary, the finding categories and the review notes through its tool', () => {
    const text = sidecarFinalInstruction();
    expect(text).toContain(
      'calling sidecar_submit_analysis, and no other tool',
    );
    expect(text).toContain('"summary"');
    expect(text).toContain('- tool_error_unrecovered:');
    expect(text).toContain('"fromTurn"');
    expect(text).toContain('"reviewNotes"');
  });

  it('asks for the split of the reasoning only into topics the agent declares', () => {
    const guidance = {
      thinkingTopics: [
        { id: 'conclusions', definition: 'whether an criterion passes' },
      ],
    };
    expect(sidecarTurnInstruction({ turns: 1 }, guidance)).toContain(
      'A topic is one of conclusions (whether an criterion passes).',
    );
    expect(sidecarTurnInstruction({ turns: 1 })).not.toContain('"thinking"');
    expect(sidecarFinalInstruction({ guidance })).not.toContain('"thinking"');
  });

  it('asks a note for its items only when the agent says what an item is', () => {
    const guidance = {
      items: 'a checklist entry, written "criterion <ref>"',
    };
    expect(sidecarTurnInstruction({ turns: 1 }, guidance)).toContain(
      'An item is a checklist entry, written "criterion <ref>", spelt exactly as a subject names it.',
    );
    expect(sidecarTurnInstruction({ turns: 1 })).not.toContain('"items"');
    expect(sidecarFinalInstruction({ guidance })).not.toContain('"items"');
  });

  it('asks for places of the kinds the agent declares, and for none without any', () => {
    const guidance = {
      refKinds: [{ id: 'ticket', definition: 'a ticket, its id the number' }],
    };
    for (const text of [
      sidecarTurnInstruction({ turns: 1 }, guidance),
      sidecarFinalInstruction({ guidance }),
    ]) {
      expect(text).toContain('"ticket" (a ticket, its id the number)');
    }
    for (const text of [
      sidecarTurnInstruction({ turns: 1 }),
      sidecarFinalInstruction(),
    ]) {
      expect(text).toContain('"places": always ""');
    }
  });

  it("adds the agent's guidance, its categories and the turns' checks, leaving the default text as it was without them", () => {
    const guidance = {
      instructions: 'Judge it against the approved plan.',
      categories: [
        { id: 'plan_deviation', definition: 'It departs from the plan.' },
      ],
    };
    const plain = sidecarTurnInstruction({ turns: 1 });
    expect(sidecarTurnInstruction({ turns: 1 }, {})).toBe(plain);
    const turn = sidecarTurnInstruction(
      { turns: 1, context: ['Was P1 performed?'] },
      guidance,
    );
    expect(
      turn.startsWith(
        plain.replace(
          'reasoning_confusion, malformed_tool_call)',
          'reasoning_confusion, malformed_tool_call, plan_deviation (It departs from the plan.))',
        ),
      ),
    ).toBe(true);
    expect(turn).toContain('Judge it against the approved plan.');
    expect(turn).toContain('<check>\nWas P1 performed?\n</check>');

    const final = sidecarFinalInstruction({
      guidance,
      context: ['Was P1 performed?'],
    });
    expect(final).toContain('- plan_deviation: It departs from the plan.');
    expect(final).toContain('<check>\nWas P1 performed?\n</check>');
    expect(sidecarFinalInstruction({ guidance: {} })).toBe(
      sidecarFinalInstruction(),
    );
  });
});

it('asks for a finding’s fields in the order its tool writes them', () => {
  const fields = sidecarTools()
    .filter((tool) => tool.name === SIDECAR_ANALYSIS_TOOL)
    .flatMap(({ schema }) => {
      const { properties } = schema as {
        properties: { findings: { items: { required: string[] } } };
      };
      return properties.findings.items.required;
    });
  const text = sidecarFinalInstruction();
  const shape = text.slice(text.indexOf('Each is, in this order, {'));
  const places = fields.map((field) => shape.indexOf(`"${field}"`));
  expect(places).toHaveLength(9);
  expect(places).not.toContain(-1);
  expect(places).toEqual([...places].sort((left, right) => left - right));
});

describe('the final instruction’s notes', () => {
  const note = (turn: number, extra: Partial<SidecarEntry> = {}) => ({
    fromTurn: turn,
    toTurn: turn,
    text: `Did step ${turn}.`,
    at: 'now',
    ...extra,
  });

  it('lists the notes by their turns with the problems they recorded, and nothing without notes', () => {
    expect(sidecarFinalInstruction({ notes: [] })).toBe(
      sidecarFinalInstruction(),
    );
    const text = sidecarFinalInstruction({
      notes: [
        note(1),
        {
          ...note(2, {
            problems: [
              {
                category: 'wrong_conclusion',
                subject: 'criterion C',
                severity: 'high',
                summary: 'Passed a failing sample.',
              },
            ],
          }),
          toTurn: 4,
        },
      ],
    });
    expect(text).toContain(
      '<notes>\nt1: Did step 1.\nt2-t4: Did step 2.\n  problem high wrong_conclusion (criterion C): Passed a failing sample.\n</notes>',
    );
    expect(text).toContain('number a turn as its note does');
    expect(text).toContain('list it in "dismissed"');
  });

  it('sends the final call back to a turn whose problems could not be read', () => {
    expect(
      sidecarFinalInstruction({ notes: [note(4, { unreadProblems: 2 })] }),
    ).toContain(
      't4: Did step 4.\n  2 more of its problems could not be read: look at the turn again',
    );
  });

  it('drops the earliest notes without a problem first when they outgrow the budget', () => {
    const long = 'x'.repeat(290);
    const count = Math.ceil(MAX_FINAL_NOTES_CHARS / 290) + 5;
    const notes = Array.from({ length: count }, (_, index) =>
      note(index + 1, {
        text: long,
        ...(index === 0 && {
          problems: [
            { category: 'wasted_effort', severity: 'low', summary: 'Kept.' },
          ],
        }),
      }),
    );
    const text = sidecarFinalInstruction({ notes });
    const listed = text.slice(text.indexOf('<notes>'));
    expect(listed.length).toBeLessThan(MAX_FINAL_NOTES_CHARS + 100);
    expect(listed).toMatch(/^<notes>\n\(\d+ earlier notes left out\)\nt1: /);
    expect(listed).not.toContain('\nt2: ');
    expect(listed).toContain(`\nt${count}: `);
  });
});

describe('sidecarTurnNumberingParagraph', () => {
  it('names the first and last turn of a thread sent whole', () => {
    expect(
      sidecarTurnNumberingParagraph({
        lastTurn: 12,
        shownTurns: 12,
        copiedTurns: 0,
      }),
    ).toBe(
      '\n\nHow the turns are numbered: The first assistant message above is turn 1 and the last is turn 12.',
    );
  });

  it('says which turns a compaction left out', () => {
    expect(
      sidecarTurnNumberingParagraph({
        lastTurn: 40,
        shownTurns: 6,
        copiedTurns: 0,
      }),
    ).toContain(
      'Turns 1 to 34 are no longer shown: the conversation was compacted, and its summary stands in for them. The first assistant message above is turn 35 and the last is turn 40.',
    );
  });

  it('sets a fork’s copied turns apart from its own', () => {
    const text = sidecarTurnNumberingParagraph({
      lastTurn: 3,
      shownTurns: 3,
      copiedTurns: 20,
    });
    expect(text).toContain(
      'The first 20 assistant messages above were copied from an earlier run',
    );
    expect(text).toContain(
      'The first assistant message after that is turn 1 and the last is turn 3.',
    );
  });

  it('is empty when nothing of the run was sent', () => {
    expect(
      sidecarTurnNumberingParagraph({
        lastTurn: 0,
        shownTurns: 0,
        copiedTurns: 0,
      }),
    ).toBe('');
  });
});

describe('sidecarCoveredTurnsParagraph', () => {
  it('is empty without turns', () => {
    expect(sidecarCoveredTurnsParagraph([])).toBe('');
  });

  it('pins a short turn after a long one to its own message and tools', () => {
    const text = sidecarCoveredTurnsParagraph([
      { turn: 53, tools: ['ReadReport'], shown: true },
    ]);
    expect(text).toMatch(/^\n\n/);
    expect(text).toContain(
      'turn 53 only: the last assistant message above, which called ReadReport.',
    );
    expect(text).toContain(
      'Turns 1 to 52 come before it and are not part of this note',
    );
  });

  it('lists each covered turn with its tools, counting repeats', () => {
    const text = sidecarCoveredTurnsParagraph([
      {
        turn: 2,
        tools: ['WriteCells', 'WriteCells', 'PlaceEvidence'],
        shown: true,
      },
      { turn: 3, tools: [], shown: true },
    ]);
    expect(text).toContain(
      'turns 2 to 3 only, the last 2 assistant messages above: turn 2 called WriteCells ×2, PlaceEvidence; turn 3 called no tool.',
    );
    expect(text).toContain('Turn 1 comes before them and is not part');
  });

  it('sends a turn a compaction left out to the summary rather than to a message above', () => {
    const text = sidecarCoveredTurnsParagraph([
      { turn: 2, tools: ['WriteCells'], shown: false },
      { turn: 3, tools: ['ReadReport'], shown: true },
    ]);
    expect(text).toContain(
      'turns 2 to 3 only. One of them is no longer shown, as the conversation was compacted and the summary above stands in for it: turn 2 called WriteCells. The rest is the last assistant message above, which called ReadReport.',
    );
    expect(text).not.toContain('the last 2 assistant messages');
    expect(
      sidecarCoveredTurnsParagraph([{ turn: 4, tools: [], shown: false }]),
    ).toContain(
      'turn 4 only. One of them is no longer shown, as the conversation was compacted and the summary above stands in for it: turn 4 called no tool. Turns 1 to 3',
    );
  });

  it('says nothing of earlier turns when the note starts at turn 1', () => {
    expect(
      sidecarCoveredTurnsParagraph([{ turn: 1, tools: ['Read'], shown: true }]),
    ).not.toContain('before');
  });
});

describe('sidecarReasoningParagraph', () => {
  it('is empty when no turn has reasoning', () => {
    expect(sidecarReasoningParagraph([])).toBe('');
    expect(sidecarReasoningParagraph([{ turn: 2, text: '  ' }])).toBe('');
  });

  it('asks for reasoning_confusion and tags each turn', () => {
    const text = sidecarReasoningParagraph([
      { turn: 3, text: 'Which ledger?' },
      { turn: 4, text: 'The journal.' },
    ]);
    expect(text).toMatch(/^\n\n/);
    expect(text).toContain('reasoning_confusion');
    expect(text).toContain('<reasoning turn="3">\nWhich ledger?\n</reasoning>');
    expect(text).toContain('<reasoning turn="4">\nThe journal.\n</reasoning>');
  });

  it("keeps the end of each turn's reasoning within its share of the cap", () => {
    const long = `${'a'.repeat(MAX_SIDECAR_REASONING_CHARS)}END`;
    const text = sidecarReasoningParagraph([
      { turn: 1, text: long },
      { turn: 2, text: long },
    ]);
    const kept = [
      ...text.matchAll(/<reasoning turn="\d">\n([^<]*)\n<\/reasoning>/g),
    ].map((match) => match[1] ?? '');
    expect(kept).toHaveLength(2);
    for (const turn of kept) {
      expect(turn.length).toBe(MAX_SIDECAR_REASONING_CHARS / 2);
      expect(turn.startsWith('…')).toBe(true);
      expect(turn.endsWith('END')).toBe(true);
    }
  });
});
