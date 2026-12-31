import type { SidecarRequest, SidecarResponse } from '../model/sidecar.ts';
import type { PersistedThreadState } from '../state/types.ts';
import type { ThreadLineageWriter } from '../thread/lineage.ts';
import {
  type AnalyseRecordedRunInput,
  analyseRecordedRun,
} from './post-run.ts';
import {
  SIDECAR_PROMPT_VERSION,
  sidecarFinalInstruction,
  sidecarTurnInstruction,
} from './prompt.ts';

import { ApplicationFailure } from '@temporalio/common';
import { describe, expect, it, vi } from 'vitest';

const PREFIX = {
  systemPrompt: 'You reconcile ledgers.',
  tools: [{ name: 'Read', description: 'Reads a file', schema: {} }],
};

const writer: ThreadLineageWriter = {
  execution: { workflowId: 'wf-1', runId: 'run-1' },
  workflowType: 'Planner',
  agentName: 'planner',
  mode: 'new',
  startedAt: '2026-10-01T00:00:00.000Z',
  endedAt: '2026-10-01T00:05:00.000Z',
  status: 'COMPLETED',
  exitReason: 'completed',
  sessions: 1,
  assistantMessageIds: { first: 'a1', last: 'a2' },
  requestPrefix: 'fp-1',
};

const state = (
  overrides: Partial<PersistedThreadState> = {},
): PersistedThreadState => ({
  tasks: [],
  custom: {},
  lineage: { v: 1, writers: [writer], dropped: 0 },
  requestPrefixes: { 'fp-1': PREFIX },
  sidecar: {
    v: 1,
    entries: [
      { fromTurn: 1, toTurn: 2, text: 'Read and reconciled.', at: 'x' },
      { fromTurn: 3, toTurn: 3, text: 'A later run.', at: 'y' },
    ],
    dropped: 0,
  },
  ...overrides,
});

const MESSAGES = ['{"id":"h1"}', '{"id":"a1"}', '{"id":"a2"}', '{"id":"b1"}'];

const ANSWER = JSON.stringify({
  summary: {
    abstract: 'Asked to reconcile ledger.xlsx; read it and reconciled.',
    outcome: 'Reconciled, as asked.',
    phases: [
      { kind: 'act', fromTurn: 1, toTurn: 2, text: 'Read, reconciled.' },
    ],
  },
  findings: [
    {
      category: 'premature_termination',
      severity: 'low',
      summary: 'Did not say which rows matched.',
      evidence: [{ turn: 2 }],
    },
  ],
});

function scripted(answers: string[]) {
  return vi.fn(async (_request: SidecarRequest): Promise<SidecarResponse> => {
    const text = answers.shift();
    if (text === undefined) throw new Error('no scripted answer');
    return {
      text,
      turns: 2,
      model: 'bedrock:cheap',
      usage: { inputTokens: 100, outputTokens: 10 },
      map: { v: 1 } as never,
    };
  });
}

const input = (
  invoke: ReturnType<typeof scripted>,
  overrides: Partial<AnalyseRecordedRunInput> = {},
): AnalyseRecordedRunInput => ({
  thread: { threadKey: 'messages', threadId: 't1' },
  snapshot: { messages: MESSAGES, state: state(), adapter: 'anthropic' },
  execution: writer.execution,
  invokers: { anthropic: invoke },
  ...overrides,
});

describe('analyseRecordedRun', () => {
  it("writes the execution's turn notes again before the final call, when the adapter lists its turns", async () => {
    const turnOf: Record<string, number> = { a1: 1, a2: 2 };
    const invoke = vi.fn(
      async (request: SidecarRequest): Promise<SidecarResponse> => ({
        text: request.withMap
          ? ANSWER
          : `  Note through ${request.throughMessageId}.  `,
        turns: turnOf[request.throughMessageId ?? ''] ?? 2,
        model: 'bedrock:cheap',
      }),
    );
    const result = await analyseRecordedRun(
      input(invoke, {
        assistantMessageIds: {
          anthropic: (messages) =>
            messages
              .map((line) => (JSON.parse(line) as { id: string }).id)
              .filter((id) => id.startsWith('a') || id.startsWith('b')),
        },
      }),
    );

    expect(
      invoke.mock.calls.map(([request]) => [
        request.instruction,
        request.throughMessageId,
        request.maxTokens,
        request.reasoningTurns,
      ]),
    ).toEqual([
      [sidecarTurnInstruction({ turns: 1 }), 'a1', undefined, 1],
      [
        sidecarTurnInstruction({ turns: 1, previous: 'Note through a1.' }),
        'a2',
        undefined,
        1,
      ],
      [
        sidecarFinalInstruction({
          notes: [
            { fromTurn: 1, toTurn: 1, text: 'Note through a1.', at: '' },
            { fromTurn: 2, toTurn: 2, text: 'Note through a2.', at: '' },
          ],
        }),
        'a2',
        12_288,
        undefined,
      ],
    ]);
    expect(invoke.mock.calls.map(([request]) => request.numberTurns)).toEqual([
      undefined,
      undefined,
      true,
    ]);
    if (!result.analysed) throw new Error(result.detail);
    expect(result.analysis.entries).toEqual([
      expect.objectContaining({
        fromTurn: 1,
        toTurn: 1,
        text: 'Note through a1.',
      }),
      expect.objectContaining({
        fromTurn: 2,
        toTurn: 2,
        text: 'Note through a2.',
      }),
    ]);
    expect(result.analysis.entriesDropped).toBe(0);
  });

  it("sends the session's own notes, cut at the run's last turn, with the only call when it keeps them", async () => {
    const invoke = scripted([ANSWER]);
    const result = await analyseRecordedRun(
      input(invoke, {
        keepNotes: true,
        assistantMessageIds: {
          anthropic: (messages) =>
            messages
              .map((line) => (JSON.parse(line) as { id: string }).id)
              .filter((id) => id.startsWith('a') || id.startsWith('b')),
        },
      }),
    );

    const ownNote = {
      fromTurn: 1,
      toTurn: 2,
      text: 'Read and reconciled.',
      at: 'x',
    };
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0]?.[0].instruction).toBe(
      sidecarFinalInstruction({ notes: [ownNote] }),
    );
    if (!result.analysed) throw new Error(result.detail);
    expect(result.analysis.entries).toEqual([ownNote]);
  });

  it("leaves an earlier run's notes on the thread out of a continuing run's final call and findings", async () => {
    const invoke = scripted([ANSWER]);
    const continuing: ThreadLineageWriter = {
      ...writer,
      execution: { workflowId: 'wf-1', runId: 'run-2' },
      assistantMessageIds: { first: 'b1', last: 'b1' },
    };
    const ownNote = { fromTurn: 3, toTurn: 3, text: 'Answered.', at: 'y' };
    const result = await analyseRecordedRun(
      input(invoke, {
        keepNotes: true,
        execution: continuing.execution,
        assistantMessageIds: {
          anthropic: (messages) =>
            messages
              .map((line) => (JSON.parse(line) as { id: string }).id)
              .filter((id) => id.startsWith('a') || id.startsWith('b')),
        },
        snapshot: {
          messages: MESSAGES,
          adapter: 'anthropic',
          state: state({
            lineage: { v: 1, writers: [writer, continuing], dropped: 0 },
            sidecar: {
              v: 1,
              entries: [
                {
                  fromTurn: 1,
                  toTurn: 2,
                  text: 'Concluded.',
                  problems: [
                    {
                      category: 'wrong_conclusion',
                      severity: 'high',
                      summary: 'Called the access resolved.',
                    },
                  ],
                  at: 'x',
                },
                ownNote,
              ],
              dropped: 0,
            },
          }),
        },
      }),
    );

    expect(invoke.mock.calls[0]?.[0].instruction).toBe(
      sidecarFinalInstruction({ notes: [ownNote] }),
    );
    if (!result.analysed) throw new Error(result.detail);
    expect(result.analysis.findings.map((finding) => finding.summary)).toEqual([
      'Did not say which rows matched.',
    ]);
  });

  it("reports the thinking of the session's dropped notes too, from the breakdown it kept for the run", async () => {
    const kept = {
      runId: 'run-1',
      breakdown: {
        topics: [{ topic: 'computation', chars: 900 }],
        unlabelledChars: 0,
      },
    };
    const withThinking = (runId: string) =>
      input(scripted([ANSWER]), {
        keepNotes: true,
        snapshot: {
          messages: MESSAGES,
          adapter: 'anthropic',
          state: state({
            sidecar: {
              v: 1,
              entries: [
                {
                  fromTurn: 2,
                  toTurn: 2,
                  text: 'Reconciled.',
                  thinking: [{ topic: 'computation', share: 1 }],
                  thinkingChars: 100,
                  at: 'x',
                },
              ],
              dropped: 40,
              thinking: { ...kept, runId },
            },
          }),
        },
      });

    const own = await analyseRecordedRun(withThinking('run-1'));
    if (!own.analysed) throw new Error(own.detail);
    expect(own.analysis.thinking).toEqual(kept.breakdown);

    const another = await analyseRecordedRun(withThinking('run-0'));
    if (!another.analysed) throw new Error(another.detail);
    expect(another.analysis.thinking).toEqual({
      topics: [{ topic: 'computation', chars: 100 }],
      unlabelledChars: 0,
    });
  });

  it("asks with the guidance the run's prefix kept and the checks its turns asked for", async () => {
    const guidance = {
      instructions: 'Hold the reconciliation to the plan.',
      categories: [
        { id: 'plan_deviation', definition: 'It departs from the plan.' },
      ],
    };
    const turnOf: Record<string, number> = { a1: 1, a2: 2 };
    const invoke = vi.fn(
      async (request: SidecarRequest): Promise<SidecarResponse> => ({
        text: request.withMap
          ? JSON.stringify({
              ...JSON.parse(ANSWER),
              findings: [
                {
                  category: 'plan_deviation',
                  severity: 'high',
                  summary: 'Skipped the planned tie-out.',
                  evidence: [{ turn: 2 }],
                },
              ],
            })
          : 'Note.',
        turns: turnOf[request.throughMessageId ?? ''] ?? 2,
      }),
    );
    const result = await analyseRecordedRun(
      input(invoke, {
        snapshot: {
          messages: MESSAGES,
          adapter: 'anthropic',
          state: state({
            requestPrefixes: { 'fp-1': { ...PREFIX, sidecar: guidance } },
            sidecar: {
              v: 1,
              entries: [],
              dropped: 0,
              contexts: {
                texts: ['Was the tie-out planned?', 'Another run asked this.'],
                turns: [
                  { messageId: 'a2', texts: [0] },
                  { messageId: 'b1', texts: [1] },
                ],
              },
            },
          }),
        },
        assistantMessageIds: {
          anthropic: (messages) =>
            messages
              .map((line) => (JSON.parse(line) as { id: string }).id)
              .filter((id) => id.startsWith('a') || id.startsWith('b')),
        },
      }),
    );

    const [first, second, final] = invoke.mock.calls.map(([call]) => call);
    expect(first?.instruction).toBe(
      sidecarTurnInstruction({ turns: 1 }, guidance),
    );
    expect(second?.instruction).toBe(
      sidecarTurnInstruction(
        {
          turns: 1,
          previous: 'Note.',
          context: ['Was the tie-out planned?'],
        },
        guidance,
      ),
    );
    expect(final?.instruction).toBe(
      sidecarFinalInstruction({
        guidance,
        context: ['Was the tie-out planned?'],
        notes: [
          { fromTurn: 1, toTurn: 1, text: 'Note.', at: '' },
          { fromTurn: 2, toTurn: 2, text: 'Note.', at: '' },
        ],
      }),
    );
    expect(final?.categories).toContain('plan_deviation');
    if (!result.analysed) throw new Error(result.detail);
    expect(result.analysis.findings).toEqual([
      expect.objectContaining({ category: 'plan_deviation' }),
    ]);
  });

  it("adds the requester's instructions to the guidance the run kept, and records them", async () => {
    const guidance = { instructions: 'Hold the reconciliation to the plan.' };
    const invoke = scripted([ANSWER]);
    const result = await analyseRecordedRun(
      input(invoke, {
        snapshot: {
          messages: MESSAGES,
          adapter: 'anthropic',
          state: state({
            requestPrefixes: { 'fp-1': { ...PREFIX, sidecar: guidance } },
          }),
        },
        instructions: '  Did it tie out the totals?  ',
      }),
    );

    expect(invoke.mock.calls[0]?.[0].instruction).toBe(
      sidecarFinalInstruction({
        guidance: {
          instructions:
            'Hold the reconciliation to the plan.\n\nThe person who requested this analysis asks you to look at:\nDid it tie out the totals?',
        },
        context: [],
      }),
    );
    if (!result.analysed) throw new Error(result.detail);
    expect(result.analysis.requestedInstructions).toBe(
      'Did it tie out the totals?',
    );
  });

  it('sends the stored thread through the execution with the prompt and tools it kept', async () => {
    const invoke = scripted([ANSWER]);
    const result = await analyseRecordedRun(input(invoke));

    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0]?.[0]).toEqual({
      threadId: 't1',
      threadKey: 'messages',
      agentName: 'planner',
      observability: { sessionRelease: 'unknown' },
      instruction: sidecarFinalInstruction(),
      maxTokens: 12_288,
      throughMessageId: 'a2',
      withMap: true,
      numberTurns: true,
      state: PREFIX,
      messages: MESSAGES,
    });
    if (!result.analysed) throw new Error(result.detail);
    expect(result.analysis).toMatchObject({
      execution: writer.execution,
      workflowType: 'Planner',
      agentName: 'planner',
      threadMode: 'new',
      status: 'COMPLETED',
      exitReason: 'completed',
      turns: 2,
      analysisStatus: 'complete',
      origin: 'post_run',
      promptVersion: SIDECAR_PROMPT_VERSION,
      model: 'bedrock:cheap',
      map: { v: 1 },
      summary: { outcome: 'Reconciled, as asked.', model: 'bedrock:cheap' },
      usage: { inputTokens: 100, outputTokens: 10 },
    });
    expect(result.analysis.findings).toHaveLength(1);
    expect(result.analysis.entries.map((entry) => entry.text)).toEqual([
      'Read and reconciled.',
    ]);
  });

  it("cuts a fork to its own turns, as the session's sidecar does", async () => {
    const invoke = scripted([ANSWER]);
    await analyseRecordedRun(
      input(invoke, {
        snapshot: {
          messages: MESSAGES,
          adapter: 'anthropic',
          state: state({
            lineage: {
              v: 1,
              source: {
                threadKey: 'messages',
                threadId: 'source',
                forkedAt: '2026-10-01T00:00:00.000Z',
                byExecution: writer.execution,
              },
              writers: [{ ...writer, mode: 'fork' }],
              dropped: 0,
            },
          }),
        },
      }),
    );
    expect(invoke.mock.calls[0]?.[0].scope).toEqual({
      first: 'a1',
      last: 'a2',
    });
  });

  it('asks once more with the complaint, and keeps the text when the answer still does not parse', async () => {
    const repaired = scripted(['not json', ANSWER]);
    const ok = await analyseRecordedRun(input(repaired));
    expect(ok.analysed && ok.analysis.analysisStatus).toBe('complete');
    expect(repaired.mock.calls[1]?.[0].instruction).toContain(
      'could not be read as JSON',
    );
    expect(repaired.mock.calls[1]?.[0].withMap).toBeUndefined();
    expect(ok.analysed && ok.analysis.usage?.inputTokens).toBe(200);

    const unanswered = scripted(['nope', 'still nope', 'nope again']);
    const failed = await analyseRecordedRun(input(unanswered));
    if (!failed.analysed) throw new Error(failed.detail);
    expect(failed.analysis).toMatchObject({
      analysisStatus: 'no_final',
      finalText: 'still nope',
      finalIssues: 'not JSON: no JSON object in answer',
      findings: [],
    });
    expect(failed.analysis.summary).toBeUndefined();
    expect(
      unanswered.mock.calls.map(([request]) => request.requireTool),
    ).toEqual([undefined, undefined, 'sidecar_submit_analysis']);
  });

  it('asks a third time with the analysis tool required, and takes that answer', async () => {
    const forced = scripted(['nope', 'still nope', ANSWER]);

    const result = await analyseRecordedRun(input(forced));

    if (!result.analysed) throw new Error(result.detail);
    expect(result.analysis).toMatchObject({
      analysisStatus: 'complete',
      findings: [{ category: 'premature_termination' }],
    });
    expect(forced.mock.calls[2]?.[0].requireTool).toBe(
      'sidecar_submit_analysis',
    );
  });

  it('keeps the turn notes’ problems as findings when no final answer can be read, even when the provider refuses the required tool', async () => {
    const answers = scripted(['nope', 'still nope']);
    const refusing: typeof answers = vi.fn(async (request) => {
      if (request.requireTool) {
        throw ApplicationFailure.nonRetryable('tool_choice is not supported');
      }
      return answers(request);
    });
    const result = await analyseRecordedRun(
      input(refusing, {
        snapshot: {
          messages: MESSAGES,
          adapter: 'anthropic',
          state: state({
            sidecar: {
              v: 1,
              dropped: 0,
              entries: [
                {
                  fromTurn: 1,
                  toTurn: 2,
                  text: 'Read and reconciled.',
                  at: 'x',
                  problems: [
                    {
                      category: 'insufficient_verification',
                      severity: 'medium',
                      summary: 'Passed without tying the totals.',
                    },
                    {
                      category: 'wasted_effort',
                      severity: 'low',
                      summary: 'Read the file twice.',
                    },
                  ],
                },
              ],
            },
          }),
        },
      }),
    );

    if (!result.analysed) throw new Error(result.detail);
    expect(result.analysis).toMatchObject({
      analysisStatus: 'no_final',
      finalText: 'still nope',
      findings: [
        {
          category: 'insufficient_verification',
          severity: 'medium',
          summary: 'Passed without tying the totals.',
          evidence: [{ turn: 2 }],
        },
      ],
    });
    expect(result.analysis.findings).toHaveLength(1);
  });

  it('asks again when findings ran into one another, and keeps the first answer unless the next one is whole', async () => {
    const merged = JSON.parse(ANSWER);
    merged.findings.push({
      ...merged.findings[0],
      summary:
        'Not attached to the cell.», "subject": "sheet A"}, {"category": "wasted_effort", "summary": "Read it twice.',
    });
    const runOn = JSON.stringify(merged);
    const whole = JSON.parse(ANSWER);
    whole.findings.push({ ...whole.findings[0], summary: 'Not attached.' });

    const repaired = scripted([runOn, JSON.stringify(whole)]);
    const ok = await analyseRecordedRun(input(repaired));
    expect(ok.analysed && ok.analysis.findings).toHaveLength(2);
    expect(ok.analysed && ok.analysis.finalIssues).toBeUndefined();
    expect(repaired.mock.calls[1]?.[0].instruction).toContain('findings.1');

    for (const second of [runOn, 'not json']) {
      const kept = await analyseRecordedRun(input(scripted([runOn, second])));
      if (!kept.analysed) throw new Error(kept.detail);
      expect(kept.analysis.analysisStatus).toBe('complete');
      expect(kept.analysis.findings).toHaveLength(1);
      expect(kept.analysis.finalIssues).toContain('findings.1: dropped');
    }
  });

  it("takes the host's facts over the ledger's", async () => {
    const result = await analyseRecordedRun(
      input(scripted([ANSWER]), {
        facts: { status: 'FAILED', exitReason: 'failed', turns: 7 },
      }),
    );
    expect(result.analysed && result.analysis).toMatchObject({
      status: 'FAILED',
      exitReason: 'failed',
      turns: 7,
    });
  });

  it("tags the analysis calls with the run's group relation", async () => {
    const invoke = scripted([ANSWER]);
    await analyseRecordedRun(
      input(invoke, { facts: { groupRelation: 'fork' } }),
    );
    expect(invoke.mock.calls[0]?.[0].observability).toEqual({
      sessionRelease: 'unknown',
      relation: 'fork',
    });
  });

  it.each([
    ['thread_missing', { snapshot: null }],
    ['execution_unknown', { execution: { workflowId: 'other', runId: 'r' } }],
    [
      'run_open',
      {
        snapshot: {
          messages: MESSAGES,
          adapter: 'anthropic',
          state: state({
            lineage: {
              v: 1,
              writers: [{ ...writer, status: undefined }],
              dropped: 0,
            },
          }),
        },
      },
    ],
    [
      'prefix_missing',
      {
        snapshot: {
          messages: MESSAGES,
          adapter: 'anthropic',
          state: state({ requestPrefixes: undefined }),
        },
      },
    ],
    [
      'adapter_unsupported',
      {
        snapshot: { messages: MESSAGES, adapter: 'openai', state: state() },
      },
    ],
  ] as const)(
    'refuses with %s and asks no model',
    async (reason, overrides) => {
      const invoke = scripted([]);
      expect(
        await analyseRecordedRun(
          input(invoke, overrides as Partial<AnalyseRecordedRunInput>),
        ),
      ).toMatchObject({ analysed: false, reason });
      expect(invoke).not.toHaveBeenCalled();
    },
  );
});
