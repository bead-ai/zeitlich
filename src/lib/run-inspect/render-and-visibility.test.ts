import type { RunAnalysis } from '../sidecar/types.ts';
import type { ThreadLineage, ThreadLineageWriter } from '../thread/lineage.ts';
import { groupFromLineage } from './group.ts';
import { renderAnalysis, renderSidecarEntries } from './render.ts';
import {
  buildVisibilityQuery,
  listExecutions,
  quoteVisibilityValue,
  summarizeExecution,
} from './visibility.ts';

import type { Client, WorkflowExecutionInfo } from '@temporalio/client';
import { describe, expect, it } from 'vitest';

const bareAnalysis: RunAnalysis = {
  v: 2,
  execution: { workflowId: 'w', runId: 'r' },
  thread: { threadKey: 'messages', threadId: 't' },
  agentName: 'agent',
  workflowType: 'Agent',
  threadMode: 'new',
  status: 'COMPLETED',
  exitReason: 'completed',
  turns: 12,
  findings: [],
  entries: [],
  entriesDropped: 0,
  analysisStatus: 'complete',
  promptVersion: '8',
  analysedAt: 'then',
};

describe('groupFromLineage', () => {
  const writer = (
    workflowId: string,
    extra: Partial<ThreadLineageWriter> = {},
  ): ThreadLineageWriter => ({
    execution: { workflowId, runId: `${workflowId}-run` },
    workflowType: 'Agent',
    agentName: 'agent',
    mode: 'new',
    startedAt: '2026-01-01T00:00:00.000Z',
    sessions: 1,
    ...extra,
  });
  const ref = { threadKey: 'messages', threadId: 't-root' };

  it('makes one node per writer, pointing at the thread', () => {
    const ledger: ThreadLineage = {
      v: 1,
      writers: [
        writer('a', {
          endedAt: 'e',
          exitReason: 'completed',
          status: 'COMPLETED',
        }),
        writer('b', { mode: 'continue' }),
        writer('child', {
          mode: 'continue',
          parent: { workflowId: 'b', runId: 'b-run' },
        }),
      ],
      dropped: 0,
    };
    const { member, nodes, notes } = groupFromLineage(ref, ledger, {
      role: 'root',
      threadKeyAssumed: false,
      snapshot: { source: 'cold', adapter: 'anthropic', messages: 9 },
    });
    expect(member).toEqual({
      ...ref,
      role: 'root',
      threadKeyAssumed: false,
      writers: ledger.writers,
      snapshot: { source: 'cold', adapter: 'anthropic', messages: 9 },
    });
    expect(
      nodes.map((node) => [
        node.execution.workflowId,
        node.threadMode,
        node.parent?.workflowId,
      ]),
    ).toEqual([
      ['a', 'new', undefined],
      ['b', 'continue', undefined],
      ['child', 'continue', 'b'],
    ]);
    expect(nodes[0]).toMatchObject({
      member: ref,
      status: 'COMPLETED',
      exitReason: 'completed',
      endedAt: 'e',
      evidence: ['ledger'],
    });
    expect(notes).toEqual([]);
  });

  it('notes a missing ledger and dropped writers, and carries a fork source', () => {
    expect(
      groupFromLineage(ref, undefined, {
        role: 'root',
        threadKeyAssumed: true,
      }),
    ).toMatchObject({
      member: { writers: [], threadKeyAssumed: true },
      nodes: [],
      notes: [expect.stringContaining('no lineage ledger')],
    });
    const source = {
      threadKey: 'messages',
      threadId: 't-src',
      forkedAt: 'f',
      byExecution: { workflowId: 'c', runId: 'c-run' },
    };
    const forked = groupFromLineage(
      ref,
      { v: 1, source, writers: [writer('c', { mode: 'fork' })], dropped: 2 },
      { role: 'subagent', threadKeyAssumed: false },
    );
    expect(forked.member.source).toEqual(source);
    expect(forked.notes).toEqual([
      expect.stringContaining('2 earliest writer(s) dropped'),
    ]);
  });
});

describe('visibility', () => {
  const info = (
    workflowId: string,
    extra: Partial<WorkflowExecutionInfo> = {},
  ): WorkflowExecutionInfo => ({
    type: 'Agent',
    workflowId,
    runId: `${workflowId}-run`,
    taskQueue: 'q',
    status: { code: 2, name: 'COMPLETED' },
    historyLength: 1,
    startTime: new Date('2026-01-01T00:00:00.000Z'),
    closeTime: new Date('2026-01-01T00:10:00.000Z'),
    searchAttributes: { agentStatus: ['FAILED'] },
    typedSearchAttributes: {} as never,
    parentExecution: { workflowId: 'p', runId: 'p-run' },
    rootExecution: { workflowId: 'r', runId: 'r-run' },
    raw: {},
    ...extra,
  });

  it('buildVisibilityQuery escapes values and joins the filters', () => {
    expect(quoteVisibilityValue('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(
      buildVisibilityQuery({
        query: 'reportId = "x"',
        workflowType: 'Agent',
        parent: { workflowId: 'p', runId: 'p-run' },
        agentStatus: 'FAILED',
        executionStatus: 'CONTINUED_AS_NEW',
        startedAfter: '2026-01-01T00:00:00Z',
      }),
    ).toBe(
      '(reportId = "x") AND WorkflowType = "Agent" AND ParentWorkflowId = "p" AND ParentRunId = "p-run" AND agentStatus = "FAILED" AND ExecutionStatus = "ContinuedAsNew" AND StartTime >= "2026-01-01T00:00:00.000Z"',
    );
    expect(buildVisibilityQuery({})).toBe('');
  });

  it('summarizeExecution reads the handles, the agent status and the times', () => {
    expect(summarizeExecution(info('w'))).toEqual({
      execution: { workflowId: 'w', runId: 'w-run' },
      type: 'Agent',
      executionStatus: 'COMPLETED',
      agentStatus: 'FAILED',
      startTime: '2026-01-01T00:00:00.000Z',
      closeTime: '2026-01-01T00:10:00.000Z',
      parent: { workflowId: 'p', runId: 'p-run' },
      root: { workflowId: 'r', runId: 'r-run' },
    });
    expect(
      summarizeExecution(
        info('w', {
          closeTime: undefined,
          searchAttributes: {},
          parentExecution: undefined,
          rootExecution: undefined,
        }),
      ),
    ).toEqual({
      execution: { workflowId: 'w', runId: 'w-run' },
      type: 'Agent',
      executionStatus: 'COMPLETED',
      startTime: '2026-01-01T00:00:00.000Z',
    });
  });

  it('listExecutions stops at the limit and reports the query it ran', async () => {
    const queries: unknown[] = [];
    const client = {
      workflow: {
        list: (options: unknown) => {
          queries.push(options);
          return (async function* () {
            yield info('a');
            yield info('b');
            yield info('c');
          })();
        },
      },
    } as unknown as Client;
    const result = await listExecutions(client, { workflowType: 'Agent' }, 2);
    expect(result.query).toBe('WorkflowType = "Agent"');
    expect(result.executions.map((e) => e.execution.workflowId)).toEqual([
      'a',
      'b',
    ]);
    expect(result.truncated).toBe(true);
    expect(queries).toEqual([{ query: 'WorkflowType = "Agent"' }]);
    const all = await listExecutions(client, {});
    expect(queries[1]).toEqual({});
    expect(all.truncated).toBe(false);
  });
});

describe('render', () => {
  it("renders a note's structured fields under its line, and a prose note alone", () => {
    const text = renderSidecarEntries([
      {
        fromTurn: 1,
        toTurn: 2,
        text: 'Read the listing.',
        kind: 'explore',
        tools: ['Read'],
        refs: ['listing.xlsx'],
        found: 'It has 40 rows.',
        problems: [
          {
            category: 'wasted_effort',
            severity: 'low',
            summary: 'Read it twice.',
          },
        ],
        at: '2026-11-05T10:00:00.000Z',
      },
      { fromTurn: 3, toTurn: 3, text: 'Done.', at: '2026-11-05T10:01:00.000Z' },
    ]);
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/^t1-t2 \(explore\): /);
    expect(lines[1]).toMatch(/^ {2}found: /);
    expect(lines[2]).toMatch(/^ {2}tools: <<<UNTRUSTED/);
    expect(lines[3]).toMatch(/^ {2}refs: /);
    expect(lines[4]).toMatch(/^ {2}problem low wasted_effort: /);
    expect(lines[5]).toMatch(/^t3: /);
    expect(lines).toHaveLength(6);
  });

  it('names the entries a note’s turns span when it is told where the turns are, and what a problem concerns', () => {
    const spans: Record<number, { fromRef: string; toRef: string }> = {
      1: { fromRef: 'e1', toRef: 'e3' },
      2: { fromRef: 'e4', toRef: 'e9' },
      3: { fromRef: 'e10', toRef: 'e10' },
    };
    const lines = renderSidecarEntries(
      [
        {
          fromTurn: 1,
          toTurn: 2,
          text: 'Read the listing.',
          problems: [
            {
              category: 'wrong_conclusion',
              subject: 'criterion C',
              severity: 'high',
              summary: 'Passed a failing sample.',
            },
          ],
          at: 'x',
        },
        { fromTurn: 3, toTurn: 3, text: 'Done.', at: 'y' },
        { fromTurn: 4, toTurn: 4, text: 'Past the timeline.', at: 'z' },
      ],
      (turn) => spans[turn],
    ).split('\n');
    expect(lines[0]).toMatch(/^t1-t2 \[e1-e9\]: /);
    expect(lines[1]).toMatch(
      /^ {2}problem high wrong_conclusion \[<<<UNTRUSTED:criterion C:UNTRUSTED>>>\]: /,
    );
    expect(lines[2]).toMatch(/^t3 \[e10\]: /);
    expect(lines[3]).toMatch(/^t4: /);
  });

  it('renders what a finding is about, where its evidence is and the words it quotes', () => {
    const analysis: RunAnalysis = {
      ...bareAnalysis,
      findings: [
        {
          category: 'wrong_conclusion',
          subject: 'criterion C · ITEM_4',
          severity: 'high',
          summary: 'Passed a failing sample.',
          confidence: 0.9,
          evidence: [
            { turn: 12, quote: 'so C is a PASS', ref: 'e40', verified: true },
            { turn: 3, quote: 'never said', verified: false },
            { turn: 5 },
          ],
        },
        {
          category: 'reasoning_confusion',
          severity: 'medium',
          summary: 'Unsure which ledger was meant.',
          evidence: [{ turn: 7 }],
          origin: 'turn_note',
        },
      ],
      reviewNotes: [
        {
          subject: 'sheet Summary',
          severity: 'low',
          summary: 'The total differs.',
          evidence: [{ turn: 9, quote: '4,210', ref: 'e31', verified: true }],
        },
      ],
      dismissed: [
        {
          turn: 8,
          category: 'wrong_conclusion',
          subject: 'criterion D',
          reason: 'Turn 10 shows the sample was opened.',
        },
      ],
    };
    const text = renderAnalysis(analysis);
    expect(text).toContain(
      '=== DISMISSED (no problem after all) ===\n- t8 wrong_conclusion [<<<UNTRUSTED:criterion D:UNTRUSTED>>>] (from a turn note): <<<UNTRUSTED:Turn 10 shows the sample was opened.:UNTRUSTED>>>',
    );
    expect(text).toContain(
      [
        '- high wrong_conclusion [<<<UNTRUSTED:criterion C · ITEM_4:UNTRUSTED>>>] (0.9): <<<UNTRUSTED:Passed a failing sample.:UNTRUSTED>>> [t12 e40] [t3] [t5]',
        '    t12 quote: <<<UNTRUSTED:so C is a PASS:UNTRUSTED>>>',
        '    t3 quote, not found in the run: <<<UNTRUSTED:never said:UNTRUSTED>>>',
        '- medium reasoning_confusion (from a turn note): <<<UNTRUSTED:Unsure which ledger was meant.:UNTRUSTED>>> [t7]',
      ].join('\n'),
    );
    expect(text).toContain(
      '- low [<<<UNTRUSTED:sheet Summary:UNTRUSTED>>>]: <<<UNTRUSTED:The total differs.:UNTRUSTED>>> [t9 e31]\n    t9 quote: <<<UNTRUSTED:4,210:UNTRUSTED>>>',
    );
  });

  const finding = {
    category: 'wrong_conclusion',
    severity: 'high' as const,
    summary: 's',
  };

  it('says whether a finding stood at the end, where to look it up and which entries its turn spans', () => {
    const text = renderAnalysis(
      {
        ...bareAnalysis,
        findings: [
          {
            ...finding,
            standing: 'stands',
            evidence: [{ turn: 4, turnSpan: { fromRef: 'e10', toRef: 'e14' } }],
            refs: [
              { kind: 'cell', id: 'F9', within: ['Testing', 'wp.xlsx'] },
              { kind: 'note', id: 'N1' },
            ],
          },
          {
            ...finding,
            standing: 'resolved',
            resolvedTurn: 9,
            evidence: [{ turn: 5 }],
          },
          { ...finding, standing: 'unknown', evidence: [{ turn: 6 }] },
        ],
      },
      {
        turnRefs: (turn) =>
          turn === 9 ? { fromRef: 'e30', toRef: 'e33' } : undefined,
      },
    );
    expect(text).toContain(
      [
        '- high wrong_conclusion (stands at the end): <<<UNTRUSTED:s:UNTRUSTED>>> [t4 e10-e14]',
        '    refs: cell <<<UNTRUSTED:F9:UNTRUSTED>>> in <<<UNTRUSTED:Testing:UNTRUSTED>>> in <<<UNTRUSTED:wp.xlsx:UNTRUSTED>>>; note <<<UNTRUSTED:N1:UNTRUSTED>>>',
        '- high wrong_conclusion (resolved in t9 e30-e33): <<<UNTRUSTED:s:UNTRUSTED>>> [t5]',
        '- high wrong_conclusion (standing at the end unknown): <<<UNTRUSTED:s:UNTRUSTED>>> [t6]',
      ].join('\n'),
    );
  });

  it('marks a finding the report’s own text refuted, with or without a turn', () => {
    const dismissal = {
      category: 'wrong_conclusion',
      reason: 'No departure found.',
      origin: 'report' as const,
    };
    const text = renderAnalysis({
      ...bareAnalysis,
      dismissed: [{ ...dismissal, turn: 3 }, dismissal],
    });
    expect(text).toContain(
      [
        '=== DISMISSED (no problem after all) ===',
        '- t3 wrong_conclusion (a finding its own text refuted): <<<UNTRUSTED:No departure found.:UNTRUSTED>>>',
        '- wrong_conclusion (a finding its own text refuted): <<<UNTRUSTED:No departure found.:UNTRUSTED>>>',
      ].join('\n'),
    );
  });

  it('lists the result per item and whether the output says the same everywhere', () => {
    const text = renderAnalysis({
      ...bareAnalysis,
      summary: {
        v: 1,
        abstract: 'a',
        outcome: 'o',
        phases: [],
        promptVersion: '8',
        results: [
          {
            item: 'criterion A',
            result: 'No exceptions noted',
            refs: [{ kind: 'note', id: 'N1' }],
            agreement: 'contradict',
            detail: 'F9 says no exceptions, N1 insufficient evidence',
          },
          { item: 'criterion B', result: 'Pass', agreement: 'unchecked' },
        ],
      },
    });
    expect(text).toContain(
      [
        '- <<<UNTRUSTED:criterion A:UNTRUSTED>>> | <<<UNTRUSTED:No exceptions noted:UNTRUSTED>>> | note <<<UNTRUSTED:N1:UNTRUSTED>>> | CONTRADICTED: <<<UNTRUSTED:F9 says no exceptions, N1 insufficient evidence:UNTRUSTED>>>',
        '- <<<UNTRUSTED:criterion B:UNTRUSTED>>> | <<<UNTRUSTED:Pass:UNTRUSTED>>> | no refs | not checked against the output',
      ].join('\n'),
    );
  });

  it('states the turns a continuing execution wrote, and marks what an earlier one wrote', () => {
    const analysis: RunAnalysis = {
      ...bareAnalysis,
      turns: 2,
      summary: {
        v: 1,
        abstract: 'a',
        outcome: 'o',
        phases: [
          { kind: 'explore', fromTurn: 1, toTurn: 2, text: 'first' },
          { kind: 'act', fromTurn: 3, toTurn: 4, text: 'second' },
        ],
        promptVersion: '8',
      },
      findings: [
        { ...finding, evidence: [{ turn: 2 }] },
        { ...finding, evidence: [{ turn: 2 }, { turn: 3 }] },
        { ...finding, evidence: [] },
      ],
      entries: [
        { fromTurn: 1, toTurn: 2, text: 'Read.', at: 'x' },
        { fromTurn: 3, toTurn: 4, text: 'Wrote.', at: 'y' },
      ],
    };
    const writer = {
      agentName: 'agent',
      startedAt: 'then',
    };
    const text = renderAnalysis(analysis, {
      spans: [
        {
          ...writer,
          execution: { workflowId: 'w', runId: 'r-earlier' },
          mode: 'new',
          fromTurn: 1,
          toTurn: 2,
          fromRef: 'e2',
          toRef: 'e9',
        },
        {
          ...writer,
          execution: analysis.execution,
          mode: 'continue',
          fromTurn: 3,
          toTurn: 4,
          fromRef: 'e11',
          toRef: 'e18',
        },
      ],
    });
    expect(text).toContain('turns 2 (t3-t4 [e11-e18]) |');
    expect(text).toContain('- w / r-earlier | new | t1-t2 [e2-e9]');
    expect(
      text.split('\n').filter((line) => /earlier execution/.test(line)),
    ).toEqual([
      'explore t1-t2 (earlier execution): <<<UNTRUSTED:first:UNTRUSTED>>>',
      '- high wrong_conclusion (earlier execution): <<<UNTRUSTED:s:UNTRUSTED>>> [t2]',
      't1-t2 (earlier execution): <<<UNTRUSTED:Read.:UNTRUSTED>>>',
    ]);

    expect(renderAnalysis(analysis)).toContain(
      'turns 2 (not known which: the notes run to t4, numbered across the whole thread) |',
    );
  });

  it('marks a note that describes the same step as the one before it', () => {
    const step = {
      tools: ['ReadLayoutSource'],
      refs: ['statement.pdf'],
      at: 'x',
    };
    const lines = renderSidecarEntries([
      {
        ...step,
        fromTurn: 2,
        toTurn: 2,
        text: 'Read the layout of the bank statement.',
      },
      {
        ...step,
        fromTurn: 3,
        toTurn: 3,
        text: 'Read the layout of the statement.',
      },
      {
        ...step,
        fromTurn: 4,
        toTurn: 4,
        text: 'Found the closing balance on page two.',
      },
      {
        ...step,
        fromTurn: 5,
        toTurn: 5,
        text: 'Found the closing balance on page two.',
        refs: ['ledger.xlsx'],
      },
    ])
      .split('\n')
      .filter((line) => line.startsWith('t'));
    expect(lines.map((line) => line.split(':')[0])).toEqual([
      't2',
      't3 (repeats t2)',
      't4',
      't5',
    ]);
  });

  it('says where the sidecar recorded a problem that could not be read, and what was dropped beside the findings', () => {
    expect(
      renderSidecarEntries([
        { fromTurn: 1, toTurn: 1, text: 'Read.', at: 'x', unreadProblems: 1 },
      ]),
    ).toContain('1 more problem recorded');
    const analysis = { ...bareAnalysis, finalIssues: 'findings.2: dropped' };
    expect(renderAnalysis(analysis, { only: 'findings' })).toContain(
      'findings.2: dropped',
    );
    expect(renderAnalysis(analysis, { only: 'turns' })).not.toContain(
      'findings.2: dropped',
    );
  });
});
