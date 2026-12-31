import type { RunAnalysis, SidecarEntry } from '../sidecar/types.ts';
import { runItemTrails } from './item-trail.ts';

import { describe, expect, it } from 'vitest';

const analysisWith = (extra: Partial<RunAnalysis>): RunAnalysis => ({
  v: 2,
  execution: { workflowId: 'w', runId: 'r' },
  thread: { threadKey: 'messages', threadId: 'root' },
  agentName: 'agent',
  workflowType: 'Agent',
  threadMode: 'new',
  status: 'COMPLETED',
  exitReason: 'completed',
  turns: 4,
  findings: [],
  entries: [],
  entriesDropped: 0,
  analysisStatus: 'complete',
  promptVersion: '13',
  analysedAt: 'then',
  ...extra,
});

const note = (
  fromTurn: number,
  at: string,
  extra: Partial<SidecarEntry> = {},
): SidecarEntry => ({
  fromTurn,
  toTurn: fromTurn,
  text: `turn ${fromTurn}`,
  at,
  ...extra,
});

describe('runItemTrails', () => {
  it('follows an item through every thread of the group, in the order the notes were written', () => {
    const { items, droppedNotes } = runItemTrails([
      {
        threadId: 'root',
        role: 'root',
        sidecar: {
          dropped: 2,
          entries: [
            note(1, '2026-12-18T10:00:00Z', { items: ['criterion A'] }),
            note(3, '2026-12-18T10:05:00Z', {
              items: ['Criterion A.', 'criterion B'],
              problems: [
                {
                  category: 'wrong_conclusion',
                  subject: 'criterion B',
                  severity: 'high',
                  summary: 'Passed B on an unsigned form.',
                },
                {
                  category: 'tool_friction',
                  severity: 'low',
                  summary: 'The write was refused once.',
                },
              ],
            }),
          ],
          analysis: analysisWith({
            summary: {
              v: 1,
              abstract: '',
              outcome: '',
              phases: [],
              results: [
                {
                  item: 'criterion A',
                  result: 'No exceptions',
                  agreement: 'agree',
                },
              ],
              promptVersion: '13',
            },
            findings: [
              {
                category: 'evidence_missing',
                subject: 'criterion a',
                severity: 'medium',
                summary: 'Sample 3 has no approval.',
                evidence: [{ turn: 3 }],
                standing: 'stands',
              },
              {
                category: 'tool_friction',
                subject: 'tool WriteCells',
                severity: 'low',
                summary: 'Refused once.',
                evidence: [{ turn: 3 }],
              },
            ],
            reviewNotes: [
              {
                subject: 'criterion B',
                severity: 'low',
                summary: 'Check the policy date.',
                evidence: [{ turn: 4 }],
              },
            ],
          }),
        },
      },
      {
        threadId: 'child',
        role: 'subagent',
        sidecar: {
          dropped: 0,
          entries: [
            note(2, '2026-12-18T10:02:00Z', { items: ['criterion A'] }),
            note(4, '2026-12-18T10:03:00Z', {
              problems: [
                {
                  category: 'evidence_missing',
                  subject: 'criterion A',
                  severity: 'low',
                  summary: 'Skipped sample 4.',
                },
              ],
            }),
          ],
        },
      },
    ]);

    expect(droppedNotes).toBe(2);
    expect(items.map((trail) => trail.item)).toEqual([
      'criterion A',
      'criterion B',
    ]);
    const [a, b] = items;
    expect(a?.results).toEqual([
      {
        threadId: 'root',
        role: 'root',
        result: 'No exceptions',
        agreement: 'agree',
      },
    ]);
    expect(
      a?.steps.map((step) => [step.threadId, step.fromTurn, step.named]),
    ).toEqual([
      ['root', 1, true],
      ['child', 2, true],
      ['child', 4, false],
      ['root', 3, true],
    ]);
    expect(a?.steps[3]?.problems.map((problem) => problem.summary)).toEqual([
      'The write was refused once.',
    ]);
    expect(a?.findings).toEqual([
      {
        threadId: 'root',
        role: 'root',
        source: 'finding',
        category: 'evidence_missing',
        severity: 'medium',
        summary: 'Sample 3 has no approval.',
        turn: 3,
        standing: 'stands',
      },
    ]);
    expect(b?.results).toEqual([]);
    expect(b?.steps[0]?.problems.map((problem) => problem.summary)).toEqual([
      'Passed B on an unsigned form.',
      'The write was refused once.',
    ]);
    expect(b?.findings.map((finding) => finding.source)).toEqual(['review']);
  });

  it('puts the latest analysis last, whichever thread made it', () => {
    const concluding = (analysedAt: string, result: string) =>
      analysisWith({
        analysedAt,
        summary: {
          v: 1,
          abstract: '',
          outcome: '',
          phases: [],
          results: [{ item: 'criterion A', result, agreement: 'agree' }],
          promptVersion: '13',
        },
      });
    const { items } = runItemTrails([
      {
        threadId: 'root',
        role: 'root',
        sidecar: {
          dropped: 0,
          entries: [],
          analysis: concluding('2026-12-18T11:00:00Z', 'Exception'),
        },
      },
      {
        threadId: 'child',
        role: 'subagent',
        sidecar: {
          dropped: 0,
          entries: [],
          analysis: concluding('2026-12-18T10:00:00Z', 'No exceptions'),
        },
      },
    ]);

    expect(items[0]?.results.map((result) => result.result)).toEqual([
      'No exceptions',
      'Exception',
    ]);
  });

  it('names no item when no note or result does', () => {
    expect(
      runItemTrails([
        {
          threadId: 'root',
          role: 'root',
          sidecar: { dropped: 0, entries: [note(1, 'then')] },
        },
        { threadId: 'child', role: 'subagent' },
      ]),
    ).toEqual({ items: [], droppedNotes: 0 });
  });
});
