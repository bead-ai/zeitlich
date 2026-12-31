import {
  mergeSidecarTurnSettings,
  type SidecarNoteFields,
} from './guidance.ts';
import { findingRefs } from './refs.ts';
import {
  finalAnalysisSchemaFor,
  parseFinalAnalysis,
  parseJsonAnswer,
  parseJsonAnswerAs,
  parseTurnNote,
} from './schema.ts';
import { readRunAnalysis } from './stored-refs.ts';
import { RUN_FINDING_CATEGORY_IDS } from './taxonomy.ts';
import { SIDECAR_ANALYSIS_TOOL, sidecarAnswer, sidecarTools } from './tools.ts';
import type { RunAnalysis } from './types.ts';

import { describe, expect, it } from 'vitest';

describe('mergeSidecarTurnSettings', () => {
  it('takes the highest effort and the largest cap any turn asked for', () => {
    expect(
      mergeSidecarTurnSettings([
        { effort: 'high' },
        undefined,
        { effort: 'medium', maxTokens: 4_096 },
        { maxTokens: 2_048 },
      ]),
    ).toEqual({ effort: 'high', maxTokens: 4_096 });
  });

  it('asks for nothing when no turn did', () => {
    expect(mergeSidecarTurnSettings([undefined, {}])).toBeUndefined();
  });
});

describe('sidecarTools', () => {
  it('describes both inputs as strict JSON schema objects', () => {
    const [note, analysis] = sidecarTools();
    expect(note?.strict).toBe(true);
    expect(analysis?.strict).toBe(true);
    expect(note?.schema).toMatchObject({
      type: 'object',
      required: ['text', 'kind', 'tools', 'refs', 'found', 'problems'],
    });
    expect(analysis?.schema).toMatchObject({
      type: 'object',
      required: ['summary', 'findings', 'reviewNotes', 'dismissed'],
    });
    // Strict tool use writes required fields first, so an optional one would
    // be written out of the order the instructions ask for.
    expect(analysis?.schema).toHaveProperty(
      'properties.findings.items.required',
      [
        'category',
        'subject',
        'summary',
        'evidence',
        'standing',
        'resolvedTurn',
        'severity',
        'places',
        'confidence',
      ],
    );
    expect(note?.schema).not.toHaveProperty('$schema');
  });

  // The provider compiles both into one grammar, with the agent's own strict
  // tools, and refuses every call once it is too large. Its limit is not
  // published. Measured on Haiku 5.5: lists cost the most, the ones inside
  // another list's objects above all, while enum values cost next to nothing.
  // At 10 lists and 45 fields two more lists of texts still fit; 13 lists and
  // 49 fields were refused.
  it('stays within the size the provider was seen to compile', () => {
    const sizeOf = (noteFields?: SidecarNoteFields) => {
      const size = { lists: 0, fields: 0 };
      const measure = (node: unknown): void => {
        if (typeof node !== 'object' || node === null) return;
        if ('type' in node && node.type === 'array') size.lists++;
        if ('type' in node && node.type === 'object' && 'properties' in node) {
          size.fields += Object.keys(node.properties as object).length;
        }
        for (const value of Object.values(node)) measure(value);
      };
      for (const tool of sidecarTools(RUN_FINDING_CATEGORY_IDS, noteFields)) {
        measure(tool.schema);
      }
      return size;
    };
    expect(sizeOf()).toEqual({ lists: 10, fields: 45 });
    expect(sizeOf({ thinkingTopics: ['conclusions'], items: true })).toEqual({
      lists: 10,
      fields: 47,
    });
  });

  it('adds one text field to the note, and no list, for each note field', () => {
    const [plain] = sidecarTools();
    const [extended, analysis] = sidecarTools(RUN_FINDING_CATEGORY_IDS, {
      thinkingTopics: ['evidence_reading', 'conclusions'],
      items: true,
    });
    const fields = (schema: unknown) =>
      Object.keys((schema as { properties: object }).properties);
    expect(fields(extended?.schema)).toEqual([
      ...fields(plain?.schema),
      'thinking',
      'items',
    ]);
    expect(extended?.schema).toMatchObject({
      properties: { thinking: { type: 'string' }, items: { type: 'string' } },
      required: expect.arrayContaining(['thinking', 'items']),
    });
    expect(analysis).toEqual(sidecarTools()[1]);
  });

  it("takes a call's input only when it is the tool asked for", () => {
    const toolCall = { name: SIDECAR_ANALYSIS_TOOL, input: { a: 1 } };
    expect(
      sidecarAnswer({ text: 't', toolCall }, SIDECAR_ANALYSIS_TOOL),
    ).toEqual({ text: 't', input: { a: 1 } });
    expect(sidecarAnswer({ text: 't', toolCall }, 'other')).toEqual({
      text: 't',
    });
  });
});

describe('parseJsonAnswer', () => {
  it('reads an object out of a fence or surrounding prose', () => {
    expect(parseJsonAnswer('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonAnswer('Sure: {"a":{"b":2}} there.')).toEqual({
      a: { b: 2 },
    });
    expect(() => parseJsonAnswer('nothing')).toThrow('no JSON object');
  });
});

const runFinalAnalysisSchema = finalAnalysisSchemaFor(RUN_FINDING_CATEGORY_IDS);

describe('finalAnalysisSchemaFor', () => {
  const summary = {
    abstract: 'Asked to read the ledger; read it.',
    outcome: 'Done.',
    phases: [{ kind: 'explore', fromTurn: 1, toTurn: 2, text: 'Read it.' }],
  };

  it('accepts a summary with findings, and defaults the findings', () => {
    const parsed = parseJsonAnswerAs(
      JSON.stringify({
        summary,
        findings: [
          {
            category: 'wasted_effort',
            severity: 'low',
            summary: 'Read the file twice.',
            evidence: ['t2: Reading again'],
            confidence: 0.6,
          },
        ],
      }),
      runFinalAnalysisSchema,
      'JSON only.',
    );
    expect(parsed.ok && parsed.value.findings).toHaveLength(1);
    const bare = parseJsonAnswerAs(
      JSON.stringify({ summary }),
      runFinalAnalysisSchema,
      'JSON only.',
    );
    expect(bare.ok && bare.value.findings).toEqual([]);
    expect(bare.ok && bare.value.reviewNotes).toEqual([]);
    expect(bare.ok && bare.value.dismissed).toEqual([]);
  });

  it('keeps what a finding or a note is about, and cuts a subject past its limit', () => {
    const item = {
      severity: 'high',
      summary: 'Concluded on one sheet.',
      evidence: [{ turn: 12, quote: 'first sheet only' }],
    };
    const strict = parseFinalAnalysis(
      {
        text: '',
        input: {
          summary,
          findings: [
            {
              ...item,
              category: 'insufficient_verification',
              subject: 'criterion C · ITEM_4',
            },
          ],
          reviewNotes: [{ ...item, subject: 'criterion C' }],
        },
      },
      'again',
    );
    expect(strict.ok && strict.value.findings[0]?.subject).toBe(
      'criterion C · ITEM_4',
    );
    expect(strict.ok && strict.value.reviewNotes[0]?.subject).toBe(
      'criterion C',
    );

    const long = parseFinalAnalysis(
      {
        text: '',
        input: {
          summary,
          findings: [
            {
              ...item,
              category: 'insufficient_verification',
              subject: 'x'.repeat(200),
            },
          ],
        },
      },
      'again',
    );
    expect(long.ok && long.value.findings[0]?.subject?.length).toBe(80);
  });

  it('accepts review notes, which carry no category', () => {
    const parsed = parseJsonAnswerAs(
      JSON.stringify({
        summary,
        reviewNotes: [
          {
            severity: 'medium',
            summary: 'The samples are dated after the period.',
            evidence: ['t1: 2025-11-14'],
          },
        ],
      }),
      runFinalAnalysisSchema,
      'JSON only.',
    );
    expect(parsed.ok && parsed.value.reviewNotes).toHaveLength(1);
  });

  it('complains about text that is not JSON and about the wrong shape', () => {
    const notJson = parseJsonAnswerAs(
      'nope',
      runFinalAnalysisSchema,
      'JSON only.',
    );
    expect(!notJson.ok && notJson.complaint).toContain(
      'could not be read as JSON',
    );
    const wrong = parseJsonAnswerAs(
      JSON.stringify({ summary: { abstract: 'a' } }),
      runFinalAnalysisSchema,
      'JSON only.',
    );
    expect(!wrong.ok && wrong.complaint).toContain(
      'did not fit the required shape',
    );
    expect(!wrong.ok && wrong.complaint).toContain('JSON only.');
  });
});

describe('parseFinalAnalysis', () => {
  const finding = {
    category: 'wasted_effort',
    severity: 'low',
    summary: 'Read the file twice.',
    evidence: [{ turn: 2, quote: 'Reading again' }],
  };
  const answer = (overrides: Record<string, unknown> = {}) => ({
    summary: {
      abstract: 'Asked to read the ledger; read it.',
      outcome: 'Done.',
      phases: [{ kind: 'explore', fromTurn: 1, toTurn: 2, text: 'Read.' }],
    },
    findings: [finding],
    ...overrides,
  });

  it('takes an answer that fits as asked, with no issues', () => {
    const parsed = parseFinalAnalysis(
      { text: `Here: ${JSON.stringify(answer())}` },
      'JSON only.',
    );
    expect(parsed).toMatchObject({ ok: true, value: { findings: [finding] } });
    expect(parsed.issues).toBeUndefined();
  });

  it('reads the tool call over the text', () => {
    const parsed = parseFinalAnalysis(
      { text: 'Submitting.', input: answer() },
      'JSON only.',
    );
    expect(parsed).toMatchObject({ ok: true, value: { findings: [finding] } });
  });

  it('keeps what a lookup added to a tool call’s quotes, and drops the same fields from prose', () => {
    const anchored = answer({
      findings: [
        {
          ...finding,
          evidence: [
            { turn: 2, quote: 'Reading again', ref: 'e7', verified: true },
          ],
        },
      ],
    });
    expect(
      parseFinalAnalysis({ text: '', input: anchored }, 'JSON only.'),
    ).toMatchObject({
      ok: true,
      value: {
        findings: [
          {
            evidence: [
              { turn: 2, quote: 'Reading again', ref: 'e7', verified: true },
            ],
          },
        ],
      },
    });

    const prose = parseFinalAnalysis(
      { text: JSON.stringify(anchored) },
      'JSON only.',
    );
    if (!prose.ok) throw new Error(prose.complaint);
    expect(prose.value.findings[0]?.evidence).toEqual([
      { turn: 2, quote: 'Reading again' },
    ]);
  });

  it('reads evidence written as one text, dropping one that names no turn', () => {
    const parsed = parseFinalAnalysis(
      {
        text: '',
        input: answer({
          findings: [
            { ...finding, evidence: ['t2: Reading again', 't3', 'no turn'] },
          ],
        }),
      },
      'JSON only.',
    );
    expect(parsed.ok && parsed.value.findings[0]?.evidence).toEqual([
      { turn: 2, quote: 'Reading again' },
      { turn: 3 },
    ]);
  });

  it('cuts text past its limit and drops only the items that do not fit', () => {
    const parsed = parseFinalAnalysis(
      {
        text: '',
        input: answer({
          summary: {
            abstract: 'Asked to test a sample.',
            outcome: 'o'.repeat(260),
            phases: [
              { kind: 'explore', fromTurn: 1, toTurn: 1, text: 'Read.' },
              { kind: 'plan', fromTurn: 2, toTurn: 2, text: 'Planned.' },
            ],
          },
          findings: [
            { ...finding, category: 'unsupported_claim' },
            { ...finding, evidence: [{ turn: 3, quote: 'q'.repeat(200) }] },
          ],
          reviewNotes: [{ severity: 'medium', summary: 'Check the dates.' }],
          dismissed: [
            { turn: 4, category: 'wasted_effort', reason: 'Opened later.' },
            { turn: 4, category: 'wasted_effort' },
          ],
        }),
      },
      'JSON only.',
    );
    if (!parsed.ok) throw new Error(parsed.issues);
    expect(parsed.value.dismissed).toEqual([
      { turn: 4, category: 'wasted_effort', reason: 'Opened later.' },
    ]);
    expect(parsed.value.summary.outcome).toHaveLength(200);
    expect(parsed.value.summary.outcome.endsWith('…')).toBe(true);
    expect(parsed.value.summary.phases.map((phase) => phase.text)).toEqual([
      'Read.',
    ]);
    expect(parsed.value.findings).toHaveLength(1);
    expect(parsed.value.findings[0]?.evidence[0]?.quote).toHaveLength(160);
    expect(parsed.value.reviewNotes).toEqual([
      { severity: 'medium', summary: 'Check the dates.', evidence: [] },
    ]);
    expect(parsed.issues).toContain('summary.outcome');
    expect(parsed.issues).toContain('summary.phases.1.kind');
    expect(parsed.issues).toContain('findings.0.category');
    expect(parsed.issues).toContain('findings.1.evidence.0.quote');
  });

  it('fails without its summary, saying why', () => {
    const parsed = parseFinalAnalysis(
      { text: '', input: { summary: { abstract: 'a' }, findings: [finding] } },
      'JSON only.',
    );
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.issues).toContain('summary.outcome');
    expect(!parsed.ok && parsed.complaint).toContain('JSON only.');
    expect(parseFinalAnalysis({ text: 'nope' }, 'JSON only.')).toMatchObject({
      ok: false,
      issues: 'not JSON: no JSON object in answer',
    });
  });
});

// As a model wrote them: the string closed with the wrong mark, so the
// item's next fields and the next item went into it. Names are made up.
const RUN_ON_SUMMARIES = [
  'Read the file twice."}, {"category": "reasoning_confusion", "severity": "medium',
  'Wrote that the approval was seen, though the citation is «not attached to the cell.», "subject": "sheet Completeness"}, {"category": "reasoning_confusion", "severity": "medium", "summary": "Took the preparer for the approver.',
  'Passed the criterion on one item.</summary>\n<parameter name="subject">criterion A',
  'Passed the criterion on one item. Subject criterion A.)',
];

describe('items whose text runs on into the next', () => {
  const sound = {
    category: 'wasted_effort',
    severity: 'low',
    summary: 'Read the file twice.',
    evidence: [{ turn: 2 }],
  };
  const summary = { abstract: 'Read it.', outcome: 'Done.', phases: [] };

  it.each(RUN_ON_SUMMARIES)(
    'drops the finding, keeps the others and asks for the report again: %s',
    (runOn) => {
      const parsed = parseFinalAnalysis(
        {
          text: '',
          input: {
            summary,
            findings: [
              {
                ...sound,
                category: 'insufficient_verification',
                summary: runOn,
              },
              sound,
            ],
          },
        },
        'JSON only.',
      );
      if (!parsed.ok) throw new Error(parsed.issues);
      expect(parsed.value.findings.map((finding) => finding.summary)).toEqual([
        'Read the file twice.',
      ]);
      expect(parsed.issues).toContain('findings.0: dropped');
      expect(parsed.complaint).toContain('findings.0');
    },
  );

  it.each(RUN_ON_SUMMARIES)(
    'counts a turn note’s problem it cannot read instead of keeping it: %s',
    (runOn) => {
      const { category, severity } = sound;
      const note = parseTurnNote({
        text: '',
        input: {
          text: 'Filled in the sheet.',
          kind: 'act',
          problems: [
            { category, severity, summary: runOn },
            { category, severity, summary: 'Read it twice.' },
          ],
        },
      });
      expect(note.problems?.map((problem) => problem.summary)).toEqual([
        'Read it twice.',
      ]);
      expect(note.unreadProblems).toBe(1);
    },
  );

  it.each([
    'Sent {"category": "x", "subject": "y"} to the tool, which refused it.',
    'Sent [{"category": "x"}, {"category": "y"}] to the tool, which refused it.',
    'Called it with the sheet, {"category": "x", "subject": "y"}, and it failed.',
    'Left the result (the subject of N1) out of the sheet (criterion A).',
    'Wrote <summary>done</summary> into the cell.',
  ])('keeps a summary that only quotes JSON or tags: %s', (text) => {
    const parsed = parseFinalAnalysis(
      {
        text: '',
        input: { summary, findings: [{ ...sound, summary: text }] },
      },
      'JSON only.',
    );
    expect(parsed.ok && parsed.value.findings[0]?.summary).toBe(text);
    expect(parsed.issues).toBeUndefined();
  });
});

const REF_KINDS = [
  { id: 'ticket', definition: 'a ticket', pattern: '^(?:#)?(\\d+)$' },
  { id: 'file', definition: 'a file' },
];

describe('findingRefs', () => {
  it('keeps what fits a kind the agent declared, once, and drops the rest', () => {
    expect(
      findingRefs(
        [
          'ticket | #12 | Backlog | ',
          'ticket|12|Backlog',
          'ticket | 12',
          'ticket | the first one',
          'file |  notes.md ',
          'file | ',
          'page | 4',
          '',
        ].join('; '),
        REF_KINDS,
      ),
    ).toEqual([
      { kind: 'ticket', id: '12', within: ['Backlog'] },
      { kind: 'ticket', id: '12' },
      { kind: 'file', id: 'notes.md' },
    ]);
    expect(findingRefs('file | notes.md')).toEqual([]);
  });

  it('keeps a semicolon that belongs to a name', () => {
    expect(
      findingRefs(
        'file | Budget; FY26 | Q1; Q2.zip; page | 4; ticket | 12 | Backlog; old',
        REF_KINDS,
      ),
    ).toEqual([
      { kind: 'file', id: 'Budget; FY26', within: ['Q1; Q2.zip'] },
      { kind: 'ticket', id: '12', within: ['Backlog; old'] },
    ]);
  });
});

describe('readRunAnalysis', () => {
  it('brings the refs and results prompt version 8 stored to the shape they have now, and leaves that shape alone', () => {
    const stored = {
      findings: [
        {
          refs: [
            { kind: 'cell', id: 'F9', sheet: 'Testing', workbook: 'wp.xlsx' },
            { kind: 'cell', sheet: 'Summary', workbook: 'wp.xlsx' },
            { kind: 'value', id: 'k3' },
          ],
        },
        {},
      ],
      summary: { results: [{ item: 'A', note: 'N1' }, { item: 'B' }] },
    } as unknown as RunAnalysis;
    const read = readRunAnalysis(stored);
    expect(read).toEqual({
      findings: [
        {
          refs: [
            { kind: 'cell', id: 'F9', within: ['Testing', 'wp.xlsx'] },
            { kind: 'sheet', id: 'Summary', within: ['wp.xlsx'] },
            { kind: 'value', id: 'k3' },
          ],
        },
        {},
      ],
      summary: {
        results: [
          { item: 'A', refs: [{ kind: 'note', id: 'N1' }] },
          { item: 'B' },
        ],
      },
    });
    expect(readRunAnalysis(read)).toEqual(read);
  });
});

describe('parseTurnNote', () => {
  it('leaves out a problem the note took back, and puts one that misstates a result at high', () => {
    const problem = {
      category: 'insufficient_verification',
      subject: '',
    };
    const note = parseTurnNote(
      {
        text: '',
        input: {
          text: 'Filled in the result.',
          kind: 'act',
          problems: [
            {
              ...problem,
              summary: 'Checked the dates; no departure found.',
              severity: 'none',
              places: '',
            },
            {
              ...problem,
              summary: 'F9 says no exceptions, N1 insufficient evidence.',
              severity: 'misstates_result',
              places: 'ticket | #12 | Backlog',
            },
          ],
        },
      },
      undefined,
      REF_KINDS,
    );
    expect(note.problems).toEqual([
      {
        category: 'insufficient_verification',
        severity: 'high',
        summary: 'F9 says no exceptions, N1 insufficient evidence.',
        refs: [{ kind: 'ticket', id: '12', within: ['Backlog'] }],
      },
    ]);
  });

  it('reads the structured note, leaving out what it did not fill', () => {
    expect(
      parseTurnNote({
        text: '',
        input: {
          text: 'Read the SFDC report for Q3064663.',
          kind: 'explore',
          tools: ['read_file'],
          refs: ['sfdc-report.xlsx', 'Q3064663'],
          found: 'The report has no currency field.',
          problems: [],
        },
      }),
    ).toEqual({
      text: 'Read the SFDC report for Q3064663.',
      kind: 'explore',
      tools: ['read_file'],
      refs: ['sfdc-report.xlsx', 'Q3064663'],
      found: 'The report has no currency field.',
    });
  });

  it('keeps the item a problem concerns', () => {
    const problem = {
      category: 'wasted_effort',
      subject: 'criterion C · ITEM_4',
      severity: 'medium',
      summary: 'Read the sample twice.',
    };
    expect(
      parseTurnNote({
        text: '',
        input: { text: 'Read the sample.', problems: [problem] },
      }).problems,
    ).toEqual([problem]);
  });

  it('keeps the note when a field does not fit, dropping that field', () => {
    expect(
      parseTurnNote({
        text: '',
        input: {
          text: 'Retried the upload.',
          kind: 'plan',
          refs: 'not a list',
          problems: [
            { category: 'made_up', severity: 'low', summary: 'x' },
            {
              category: 'repeated_action_loop',
              severity: 'low',
              summary: 'Uploaded the same file twice.',
            },
          ],
        },
      }),
    ).toEqual({
      text: 'Retried the upload.',
      problems: [
        {
          category: 'repeated_action_loop',
          severity: 'low',
          summary: 'Uploaded the same file twice.',
        },
      ],
    });
  });

  it('keeps the prose when there is no usable call', () => {
    expect(parseTurnNote({ text: '  It read the ledger. ' })).toEqual({
      text: 'It read the ledger.',
    });
    expect(
      parseTurnNote({ text: 'It read the ledger.', input: { kind: 'act' } }),
    ).toEqual({ text: 'It read the ledger.' });
  });
});
