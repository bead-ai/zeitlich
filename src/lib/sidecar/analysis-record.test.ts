import type { RunTimelineEntry } from '../run-timeline/types.ts';
import { anchorAnalysisEvidence } from './anchor.ts';
import { flaggedFindings, knownFinding } from './digest.ts';
import {
  appendSidecarContext,
  appendSidecarEntry,
  emptySidecarRecord,
  findingsFromNotes,
  MAX_SIDECAR_CONTEXT_CHARS,
  MAX_SIDECAR_CONTEXTS_PER_TURN,
  normaliseSidecarContexts,
  settleFinalReport,
  sidecarContextsFor,
  withNoteProblems,
} from './record.ts';
import type { SubmittedFinalAnalysis } from './schema.ts';
import type { RunFinding, SidecarEntry } from './types.ts';

import { describe, expect, it } from 'vitest';

describe('anchorAnalysisEvidence', () => {
  const timeline: RunTimelineEntry[] = [
    {
      ref: 'e0',
      threadId: 't',
      kind: 'system',
      text: 'Conclude PASS or FAIL.',
    },
    { ref: 'e1', threadId: 't', kind: 'human', text: 'Test attribute C.' },
    {
      ref: 'e2',
      threadId: 't',
      kind: 'assistant',
      turn: 1,
      text: 'Reading.',
    },
    {
      ref: 'e3',
      threadId: 't',
      kind: 'tool.call',
      turn: 1,
      toolCallId: 'c1',
      tool: 'Read',
      args: '{"path":"ledger.xlsx","note":"the \\"Q3\\" sheet\\nonly"}',
      fingerprint: 'Read:1',
    },
    {
      ref: 'e4',
      threadId: 't',
      kind: 'tool.result',
      turn: 1,
      toolCallId: 'c1',
      status: 'ok',
      preview: 'Approval dated 2025-01-14,   outside the period.',
    },
    {
      ref: 'e5',
      threadId: 't',
      kind: 'assistant',
      turn: 2,
      text: 'The approval is in the period, so attribute C is a PASS.',
    },
  ];

  const evidenceOf = (quote: string, turn?: number) => {
    const anchored = anchorAnalysisEvidence(
      {
        summary: { abstract: 'a' },
        findings: [
          { evidence: [{ ...(turn !== undefined && { turn }), quote }] },
        ],
      },
      timeline,
    ) as { findings: { evidence: unknown[] }[] };
    return anchored.findings[0]?.evidence[0];
  };

  it('gives a quote the entry and the turn it was found in, whichever turn was named', () => {
    expect(evidenceOf('attribute C is a PASS', 7)).toEqual({
      turn: 2,
      quote: 'attribute C is a PASS',
      ref: 'e5',
      verified: true,
    });
  });

  it.each([
    ['t7: attribute C is a PASS', 2, 'attribute C is a PASS'],
    ['Turn 2: "attribute C is a PASS"', 2, 'attribute C is a PASS'],
    ['attribute C is a PASS', 2, 'attribute C is a PASS'],
  ])('looks up evidence written as one text: %s', (written, turn, quote) => {
    expect(
      anchorAnalysisEvidence({ findings: [{ evidence: [written] }] }, timeline),
    ).toEqual({
      findings: [{ evidence: [{ turn, quote, ref: 'e5', verified: true }] }],
    });
  });

  it('reads through whitespace, case, JSON escapes and an ellipsis', () => {
    expect(
      evidenceOf('approval dated 2025-01-14, outside the period', 1),
    ).toMatchObject({ ref: 'e4', turn: 1, verified: true });
    expect(evidenceOf('the "Q3" sheet only', 1)).toMatchObject({
      ref: 'e3',
      verified: true,
    });
    expect(
      evidenceOf('The approval is in the period … attribute C is a PASS', 2),
    ).toMatchObject({ ref: 'e5', verified: true });
  });

  it('gives a message ahead of a turn the turn that answers it, and supplies a turn the answer left out', () => {
    expect(evidenceOf('Test attribute C.')).toEqual({
      turn: 1,
      quote: 'Test attribute C.',
      ref: 'e1',
      verified: true,
    });
  });

  it('marks a quote the run does not hold, keeping its turn', () => {
    expect(evidenceOf('the approval was never opened', 2)).toEqual({
      turn: 2,
      quote: 'the approval was never opened',
      verified: false,
    });
  });

  it('finds a quote outside the turn it names only where every part of it is', () => {
    expect(
      evidenceOf('Approval dated 2025-01-14 … outside the period', 2),
    ).toMatchObject({ ref: 'e4', turn: 1, verified: true });
    expect(evidenceOf('Approval dated 2025-01-14 … PASS', 2)).toEqual({
      turn: 2,
      quote: 'Approval dated 2025-01-14 … PASS',
      verified: false,
    });
  });

  it('looks for a short quote only in the turn it names, and never in the system prompt', () => {
    expect(evidenceOf('PASS', 2)).toMatchObject({ ref: 'e5', verified: true });
    expect(evidenceOf('PASS', 1)).toMatchObject({ turn: 1, verified: false });
    expect(evidenceOf('Conclude PASS or FAIL.', 1)).toMatchObject({
      verified: false,
    });
  });

  it('leaves evidence without a quote, review notes included, and anything else as it came', () => {
    expect(
      anchorAnalysisEvidence(
        {
          findings: 'none',
          reviewNotes: [
            { evidence: [{ turn: 2, ref: 'e9', verified: true }] },
            { evidence: [{ turn: 2, quote: 'Reading.' }] },
          ],
        },
        timeline,
      ),
    ).toEqual({
      findings: 'none',
      reviewNotes: [
        { evidence: [{ turn: 2 }] },
        {
          evidence: [{ turn: 1, quote: 'Reading.', ref: 'e2', verified: true }],
        },
      ],
    });
    expect(anchorAnalysisEvidence('prose', timeline)).toBe('prose');
  });
});

const finding = (
  overrides: Partial<RunFinding> & Pick<RunFinding, 'severity' | 'summary'>,
): RunFinding => ({
  category: 'insufficient_verification',
  evidence: [],
  ...overrides,
});

describe('flaggedFindings', () => {
  const rule = { minConfidence: 0.8, categories: ['plan_deviation'] };
  const quoted = [{ turn: 27, quote: 'passed on the screenshot' }];

  it('flags a confident high finding and any finding in an always-flagged category', () => {
    expect(
      flaggedFindings(
        {
          findings: [
            finding({
              severity: 'high',
              summary: 'wrong population',
              confidence: 0.9,
              evidence: quoted,
            }),
            finding({
              severity: 'medium',
              summary: 'left the plan',
              category: 'plan_deviation',
              evidence: quoted,
            }),
          ],
        },
        rule,
      ).map(({ summary }) => summary),
    ).toEqual(['wrong population', 'left the plan']);
  });

  it('leaves out an unsure high finding, a lesser one, one that quotes nothing and one whose quote the run does not hold', () => {
    expect(
      flaggedFindings(
        {
          findings: [
            finding({
              severity: 'high',
              summary: 'unsure',
              confidence: 0.5,
              evidence: quoted,
            }),
            finding({
              severity: 'medium',
              summary: 'lesser',
              confidence: 0.95,
              evidence: quoted,
            }),
            finding({
              severity: 'high',
              summary: 'unquoted',
              confidence: 0.95,
              evidence: [{ turn: 3 }],
            }),
            finding({
              severity: 'high',
              summary: 'quote not in the run',
              confidence: 0.95,
              evidence: [{ ...quoted[0], turn: 27, verified: false }],
            }),
          ],
        },
        rule,
      ),
    ).toEqual([]);
  });

  it('leaves out a finding a later turn resolved, whatever its category, and keeps one whose standing is unknown', () => {
    const high = (
      summary: string,
      overrides: Partial<RunFinding>,
    ): RunFinding =>
      finding({
        severity: 'high',
        summary,
        confidence: 0.9,
        evidence: quoted,
        ...overrides,
      });
    expect(
      flaggedFindings(
        {
          findings: [
            high('fixed', { standing: 'resolved', resolvedTurn: 30 }),
            high('fixed deviation', {
              category: 'plan_deviation',
              standing: 'resolved',
              resolvedTurn: 30,
            }),
            high('still there', { standing: 'stands' }),
            high('not settled', { standing: 'unknown' }),
          ],
        },
        rule,
      ).map(({ summary }) => summary),
    ).toEqual(['still there', 'not settled']);
  });
});

describe('knownFinding', () => {
  const findings = [
    finding({ severity: 'low', summary: 'reread a file' }),
    finding({ severity: 'medium', summary: 'Attribute B used one sheet' }),
    finding({ severity: 'medium', summary: 'Attribute B.1 was skipped' }),
    finding({
      severity: 'high',
      summary: 'Attribute C passed on a screenshot',
    }),
  ];

  it('prefers the finding that names what the feedback is about', () => {
    expect(knownFinding({ findings }, 'b')?.summary).toBe(
      'Attribute B used one sheet',
    );
  });

  it('matches on the subject the sidecar gave the finding', () => {
    const known = knownFinding(
      {
        findings: [
          finding({
            severity: 'high',
            summary: 'Concluded on one sheet.',
            subject: 'attribute D · ITEM_4',
          }),
        ],
      },
      'D',
    );

    expect(known?.subject).toBe('attribute D · ITEM_4');
  });

  it('gives nothing when no finding names it', () => {
    expect(knownFinding({ findings }, 'Z')).toBeNull();
    expect(knownFinding({ findings }, 'a')).toBeNull();
  });

  it('falls back to the most severe finding above low when the feedback has no scope', () => {
    expect(knownFinding({ findings }, null)?.summary).toBe(
      'Attribute C passed on a screenshot',
    );
    expect(knownFinding({ findings: findings.slice(0, 1) }, null)).toBeNull();
  });

  it('gives a resolved finding only when none that may still stand fits, and says it was resolved', () => {
    const resolved = finding({
      severity: 'high',
      summary: 'Attribute B cited the wrong sheet',
      standing: 'resolved',
      resolvedTurn: 12,
    });

    expect(
      knownFinding({ findings: [resolved, ...findings] }, 'B')?.summary,
    ).toBe('Attribute B used one sheet');
    expect(knownFinding({ findings: [resolved] }, 'B')).toMatchObject({
      summary: 'Attribute B cited the wrong sheet',
      standing: 'resolved',
      resolvedTurn: 12,
    });
  });
});

describe('sidecar record', () => {
  it('appendSidecarEntry appends in order and drops the oldest past the bound, counting them', () => {
    const entry = (turn: number) => ({
      fromTurn: turn,
      toTurn: turn,
      text: `t${turn}`,
      at: 'now',
    });
    let record = emptySidecarRecord();
    for (let turn = 1; turn <= 4; turn++) {
      record = appendSidecarEntry(record, entry(turn), 3);
    }
    expect(record.entries.map((e) => e.fromTurn)).toEqual([2, 3, 4]);
    expect(record.dropped).toBe(1);
    expect(emptySidecarRecord().entries).toEqual([]);
  });

  it('findingsFromNotes turns the notes’ medium and high problems into findings at their turn, most severe first', () => {
    const wrong = {
      category: 'wrong_conclusion',
      severity: 'medium' as const,
      summary: 'Attribute A passed against its own recorded facts.',
    };
    const findings = findingsFromNotes([
      {
        fromTurn: 1,
        toTurn: 2,
        text: 'Looked up the role.',
        at: 'x',
        problems: [
          { category: 'evidence_missing', severity: 'low', summary: 'Slow.' },
          wrong,
        ],
      },
      { fromTurn: 3, toTurn: 3, text: 'No problems.', at: 'y' },
      {
        fromTurn: 4,
        toTurn: 4,
        text: 'Submitted.',
        at: 'z',
        problems: [
          { ...wrong, severity: 'high' },
          {
            category: 'plan_deviation',
            severity: 'high',
            summary: 'Skipped the planned owner check.',
          },
        ],
      },
    ]);

    expect(findings).toEqual([
      {
        ...wrong,
        severity: 'high',
        evidence: [{ turn: 4 }],
        standing: 'unknown',
        origin: 'turn_note',
      },
      {
        category: 'plan_deviation',
        severity: 'high',
        summary: 'Skipped the planned owner check.',
        evidence: [{ turn: 4 }],
        standing: 'unknown',
        origin: 'turn_note',
      },
    ]);
  });

  describe('settleFinalReport', () => {
    type Submitted = SubmittedFinalAnalysis['findings'][number];
    const submitted = (overrides: Partial<Submitted> = {}): Submitted => ({
      category: 'wrong_conclusion',
      subject: 'attribute B',
      summary: 'F9 says no exceptions, N1 insufficient evidence.',
      evidence: [{ turn: 12 }],
      severity: 'medium',
      places: '',
      ...overrides,
    });
    const report = (
      findings: Submitted[],
      results: SubmittedFinalAnalysis['summary']['results'] = [],
    ): SubmittedFinalAnalysis => ({
      summary: { abstract: 'a', outcome: 'o', phases: [], results },
      findings,
      reviewNotes: [],
      dismissed: [],
    });

    it('dismisses a finding its own text refuted, with the note problem it answers, and gives the text as the reason', () => {
      const summary = 'Compared the dates with the plan; no departure found.';
      const settled = settleFinalReport(
        report([
          submitted({
            summary,
            severity: 'none',
            evidence: [{ turn: 2 }, { turn: 12 }],
          }),
        ]),
        [
          {
            fromTurn: 12,
            toTurn: 12,
            text: 'Compared the dates.',
            at: 'x',
            problems: [
              {
                category: 'wrong_conclusion',
                subject: 'attribute B',
                severity: 'medium',
                summary: 'The dates may depart from the plan.',
              },
            ],
          },
        ],
      );
      expect(settled.findings).toEqual([]);
      expect(settled.dismissed).toEqual([
        {
          turn: 2,
          category: 'wrong_conclusion',
          subject: 'attribute B',
          reason: summary,
          origin: 'report',
        },
      ]);
    });

    it('keeps a note problem about one item when the refuted finding names none', () => {
      const settled = settleFinalReport(
        report([submitted({ subject: undefined, severity: 'none' })]),
        [
          {
            fromTurn: 12,
            toTurn: 12,
            text: 'Concluded.',
            at: 'x',
            problems: [
              {
                category: 'wrong_conclusion',
                subject: 'attribute C',
                severity: 'medium',
                summary: 'Passed C on one item.',
              },
            ],
          },
        ],
      );
      expect(settled.findings.map((item) => item.subject)).toEqual([
        'attribute C',
      ]);
    });

    it('puts a misstated result at high while it stands, and one put right at low', () => {
      const settled = settleFinalReport(
        report([
          submitted({ severity: 'misstates_result', standing: 'stands' }),
          submitted({
            severity: 'misstates_result',
            standing: 'resolved',
            resolvedTurn: 20,
          }),
          submitted(),
        ]),
        [],
      );
      expect(settled.findings.map((item) => item.severity)).toEqual([
        'high',
        'low',
        'medium',
      ]);
      expect(settled).not.toHaveProperty('dismissed');
    });

    it.each([
      [{ standing: 'stands', resolvedTurn: 0 }, { standing: 'stands' }],
      [
        { standing: 'resolved', resolvedTurn: 20 },
        { standing: 'resolved', resolvedTurn: 20 },
      ],
      [{ standing: 'resolved', resolvedTurn: 0 }, { standing: 'unknown' }],
      [{ standing: 'resolved', resolvedTurn: 4 }, { standing: 'unknown' }],
    ] as const)('takes %o as %o', (given, expected) => {
      const [settled] = settleFinalReport(
        report([submitted(given)]),
        [],
      ).findings;
      expect({
        standing: settled?.standing,
        ...(settled?.resolvedTurn && { resolvedTurn: settled.resolvedTurn }),
      }).toEqual(expected);
    });

    it('keeps the results by item, and none when the run had no items', () => {
      const result = {
        item: 'attribute B',
        result: 'No exceptions noted',
        agreement: 'contradict' as const,
        detail: 'N1 says insufficient evidence',
      };
      expect(
        settleFinalReport(
          report([], [{ ...result, places: 'note | N1' }]),
          [],
          [{ id: 'note', definition: 'a note' }],
        ).summary.results,
      ).toEqual([{ ...result, refs: [{ kind: 'note', id: 'N1' }] }]);
      expect(settleFinalReport(report([]), []).summary).not.toHaveProperty(
        'results',
      );
    });
  });

  describe('withNoteProblems', () => {
    const note = (
      fromTurn: number,
      toTurn: number,
      problem: NonNullable<SidecarEntry['problems']>[number],
    ): SidecarEntry => ({
      fromTurn,
      toTurn,
      text: 'Submitted.',
      at: 'x',
      problems: [problem],
    });
    const reported: RunFinding = {
      category: 'wrong_conclusion',
      subject: 'attribute B · ITEM_1',
      severity: 'high',
      summary: 'Passed against a failing fact.',
      evidence: [{ turn: 3, quote: 'PASS' }],
    };

    it('adds a problem the final report does not carry, after its own findings and marked as a note’s', () => {
      const findings = withNoteProblems(
        [reported],
        [
          note(9, 9, {
            category: 'wrong_conclusion',
            subject: 'attribute D · ITEM_4',
            severity: 'high',
            summary: 'Concluded on a sample it never opened.',
          }),
        ],
      );

      expect(findings).toEqual([
        reported,
        {
          category: 'wrong_conclusion',
          subject: 'attribute D · ITEM_4',
          severity: 'high',
          summary: 'Concluded on a sample it never opened.',
          evidence: [{ turn: 9 }],
          standing: 'unknown',
          origin: 'turn_note',
        },
      ]);
    });

    it('leaves out a problem a finding of its category carries, by subject or by a turn its note covers', () => {
      const findings = withNoteProblems(
        [reported],
        [
          note(7, 7, {
            category: 'wrong_conclusion',
            subject: 'Attribute B ·  item_1',
            severity: 'medium',
            summary: 'Same attribute, worded by the note.',
          }),
          note(2, 4, {
            category: 'wrong_conclusion',
            severity: 'medium',
            summary: 'Same turns, no subject.',
          }),
          note(3, 3, {
            category: 'plan_deviation',
            severity: 'medium',
            summary: 'Another category in a cited turn.',
          }),
          note(5, 5, {
            category: 'wasted_effort',
            severity: 'low',
            summary: 'Too slight to promote.',
          }),
        ],
      );

      expect(findings.map((f) => f.summary)).toEqual([
        'Passed against a failing fact.',
        'Another category in a cited turn.',
      ]);
    });

    it('leaves out a problem the final report dismissed, at a turn its note covers and for the subject the dismissal names', () => {
      const misread = {
        category: 'wrong_conclusion',
        subject: 'attribute D · ITEM_4',
        severity: 'high' as const,
        summary: 'Concluded on a sample it never opened.',
      };
      const entries = [
        note(8, 9, misread),
        note(8, 9, { ...misread, subject: 'attribute E · ITEM_4' }),
        note(11, 11, { ...misread, summary: 'Concluded again, unopened.' }),
      ];
      const dismissal = {
        turn: 9,
        category: 'wrong_conclusion',
        reason: 'Turn 10 shows the sample was opened in turn 7.',
      };

      expect(
        withNoteProblems([], entries, [
          { ...dismissal, subject: 'Attribute D · item_4' },
        ]).map((f) => [f.subject, f.evidence[0]?.turn]),
      ).toEqual([
        ['attribute E · ITEM_4', 9],
        ['attribute D · ITEM_4', 11],
      ]);
      expect(
        withNoteProblems([], entries, [dismissal]).map(
          (f) => f.evidence[0]?.turn,
        ),
      ).toEqual([11]);
      expect(
        withNoteProblems([], entries, [
          { ...dismissal, category: 'plan_deviation' },
        ]),
      ).toHaveLength(3);
    });

    it('keeps a problem recorded again at a turn the dismissal does not name', () => {
      const repeated = {
        category: 'wrong_conclusion',
        severity: 'high' as const,
        summary: 'Concluded on a sample it never opened.',
      };
      const findings = withNoteProblems(
        [],
        [note(2, 2, repeated), note(8, 8, repeated)],
        [
          {
            turn: 2,
            category: 'wrong_conclusion',
            reason: 'Opened in turn 1.',
          },
        ],
      );

      expect(findings.map((f) => f.evidence[0]?.turn)).toEqual([8]);
    });
  });

  it('appendSidecarContext deduplicates checks, reads back by turn, drops oldest, and cuts long texts', () => {
    let record = emptySidecarRecord();
    record = appendSidecarContext(record, 'a1', ['Check A', 'Check A']);
    record = appendSidecarContext(record, 'a2', ['Check A', 'Check B']);
    record = appendSidecarContext(record, 'a3', ['  ']);
    expect(record.contexts).toEqual({
      texts: ['Check A', 'Check B'],
      turns: [
        { messageId: 'a1', texts: [0] },
        { messageId: 'a2', texts: [0, 1] },
      ],
    });
    expect(sidecarContextsFor(record, ['a2'])).toEqual(['Check A', 'Check B']);
    expect(sidecarContextsFor(record, ['a3'])).toEqual([]);
    expect(sidecarContextsFor(record)).toEqual(['Check A', 'Check B']);

    let bounded = emptySidecarRecord();
    bounded = appendSidecarContext(bounded, 'a1', ['Only a1'], 2);
    bounded = appendSidecarContext(bounded, 'a2', ['Shared'], 2);
    bounded = appendSidecarContext(
      bounded,
      'a3',
      ['Shared', 'x'.repeat(MAX_SIDECAR_CONTEXT_CHARS + 10)],
      2,
    );
    expect(bounded.contexts?.turns.map((turn) => turn.messageId)).toEqual([
      'a2',
      'a3',
    ]);
    expect(bounded.contexts?.texts[0]).toBe('Shared');
    expect(bounded.contexts?.texts[1]).toHaveLength(MAX_SIDECAR_CONTEXT_CHARS);
    expect(bounded.contexts?.texts).toHaveLength(2);
  });

  it('normaliseSidecarContexts trims, drops empty and repeated checks, and keeps at most the per-turn bound', () => {
    const many = Array.from(
      { length: MAX_SIDECAR_CONTEXTS_PER_TURN + 2 },
      (_, index) => `Check ${index}`,
    );
    expect(normaliseSidecarContexts([' A ', 'A', '', ...many])).toEqual([
      'A',
      ...many.slice(0, MAX_SIDECAR_CONTEXTS_PER_TURN - 1),
    ]);
  });
});
