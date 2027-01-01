import type { TextModel } from '../model/text-model.ts';
import { compileRunMap } from '../run-map/compile.ts';
import type { RunTimeline, RunTimelineCounts } from '../run-timeline/types.ts';
import type { SidecarRecord } from '../sidecar/record.ts';
import type { RunAnalysis, RunIndex } from '../sidecar/types.ts';
import type { RequestPrefixes } from '../thread/request-prefix.ts';
import {
  createRunInspectTools,
  type RunInspectTool,
  runInspectToolDefinitions,
} from './tools.ts';
import type {
  MemberTimelineReader,
  RunGroup,
  RunGroupLocator,
  RunGroupMember,
  RunInspectDeps,
} from './types.ts';

import type { Client } from '@temporalio/client';
import { describe, expect, it, vi } from 'vitest';

const member = (
  threadId: string,
  role: RunGroupMember['role'],
): RunGroupMember => ({
  threadKey: 'messages',
  threadId,
  role,
  threadKeyAssumed: false,
  writers: [
    {
      execution: { workflowId: `wf-${threadId}`, runId: `run-${threadId}` },
      workflowType: 'Agent',
      agentName: 'agent',
      mode: 'new',
      startedAt: 's',
      sessions: 1,
    },
  ],
});
const group: RunGroup = {
  v: 1,
  root: { threadKey: 'messages', threadId: 'root' },
  members: [member('root', 'root'), member('child', 'subagent')],
  nodes: [],
  coverage: { temporal: 'unavailable', unresolvedExecutions: [], notes: [] },
  discoveredAt: 'now',
};
const timelineOf = (threadId: string, text: string): RunTimeline => {
  const entries: RunTimeline['entries'] = [
    { ref: 'e0', threadId, kind: 'human', text: `Please ${text}` },
    {
      ref: 'e1',
      threadId,
      kind: 'assistant',
      turn: 1,
      text: `I ${text} the ledger.xlsx file`,
    },
    {
      ref: 'e2',
      threadId,
      kind: 'tool.call',
      turn: 1,
      toolCallId: 'c1',
      tool: 'Read',
      args: '{"path":"ledger.xlsx"}',
      fingerprint: 'Read:1',
    },
    {
      ref: 'e3',
      threadId,
      kind: 'tool.result',
      turn: 1,
      toolCallId: 'c1',
      tool: 'Read',
      status: 'ok',
      preview: 'x'.repeat(2_000),
    },
  ];
  return {
    v: 1,
    entries,
    counts: {
      turns: 1,
      messages: 4,
      toolCalls: 1,
      toolErrorHints: 0,
      toolCallsByTool: { Read: 1 },
      toolErrorHintsByTool: {},
      repeatedCalls: [],
      unknownToolCalls: 0,
      assistantTurnsWithoutTools: 0,
    },
    stats: {
      threads: [],
      scope: 'thread',
      entriesTotal: 4,
      chars: 100,
    },
  };
};
const timelines: Record<string, RunTimeline> = {
  root: timelineOf('root', 'read'),
  child: timelineOf('child', 'checked'),
};

const analysisOf = (
  workflowId: string,
  runId: string,
  threadId: string,
): RunAnalysis => ({
  v: 2,
  execution: { workflowId, runId },
  thread: { threadKey: 'messages', threadId },
  agentName: 'agent',
  workflowType: 'Agent',
  threadMode: 'new',
  status: 'COMPLETED',
  exitReason: 'completed',
  turns: 1,
  findings: [],
  entries: [],
  entriesDropped: 0,
  ...(timelines[threadId] && { counts: timelines[threadId].counts }),
  analysisStatus: 'complete',
  promptVersion: '1',
  analysedAt: 'then',
});

/** A sidecar record for the root thread, as a session would leave it. */
const sidecarOf = (extra: Partial<RunAnalysis> = {}): SidecarRecord => {
  const entries = [
    {
      fromTurn: 1,
      toTurn: 1,
      text: 'Opened ledger.xlsx and read the balances.',
      at: 'then',
    },
  ];
  return {
    v: 1,
    entries,
    dropped: 0,
    analysis: {
      ...analysisOf('wf-root', 'run-root', 'root'),
      summary: {
        v: 1,
        abstract: 'from the sidecar',
        outcome: 'done',
        phases: [{ kind: 'explore', fromTurn: 1, toTurn: 1, text: 'looked' }],
        promptVersion: '1',
      },
      findings: [
        {
          category: 'wasted_effort',
          severity: 'low',
          summary: 'Re-read the balances sheet twice.',
          evidence: [{ turn: 1 }],
        },
      ],
      entries,
      map: { ...compileRunMap(timelines.root), turnsTotal: 7 },
      ...extra,
    },
  };
};

function fakeDeps(
  extra: Partial<RunInspectDeps> = {},
  sidecars: Record<string, SidecarRecord> = {},
  stored: Record<string, RunTimeline> = timelines,
  prefixes: Record<string, RequestPrefixes> = {},
  located: RunGroup = group,
) {
  const locator: RunGroupLocator & { queries: unknown[] } = {
    queries: [],
    async locate(query) {
      locator.queries.push(query);
      if (query.threadId === 'missing') {
        return { found: false, reason: 'thread_missing', detail: 'gone' };
      }
      return { found: true, group: located };
    },
  };
  const reads: string[] = [];
  const reader: MemberTimelineReader = {
    async read(m) {
      reads.push(m.threadId);
      const sidecar = sidecars[m.threadId];
      const requestPrefixes = prefixes[m.threadId];
      return {
        member: m,
        timeline: stored[m.threadId] ?? timelines[m.threadId],
        ...(sidecar && { sidecar }),
        ...(requestPrefixes && { requestPrefixes }),
      };
    },
  };
  const deps: RunInspectDeps = { locator, timelines: reader, ...extra };
  const tools = Object.fromEntries(
    createRunInspectTools(deps).map((tool) => [tool.name, tool]),
  ) as Record<string, RunInspectTool>;
  const call = (name: string, args: Record<string, unknown>) =>
    tools[name].handler(args);
  return { tools, call, locator, reads };
}

describe('createRunInspectTools', () => {
  it('registers the thirteen tools', () => {
    expect(Object.keys(fakeDeps().tools)).toEqual([
      'describe_run_group',
      'map_run_group',
      'summarise_run_group',
      'ask_run_group',
      'search_run_group',
      'read_run_group',
      'expand_run_group_entries',
      'find_runs',
      'get_run_analysis',
      'search_run_analyses',
      'aggregate_run_thinking',
      'trace_run_item',
      'get_run_prompt',
    ]);
  });

  it('describes every tool without its handler', () => {
    const outline = (tool: Omit<RunInspectTool, 'handler'>) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputs: Object.keys(tool.inputSchema),
    });
    const definitions = runInspectToolDefinitions();
    expect(definitions.map(outline)).toEqual(
      Object.values(fakeDeps().tools).map(outline),
    );
    expect(definitions.every((tool) => !('handler' in tool))).toBe(true);
  });

  it('refuses a group call without an id and passes a located failure through', async () => {
    const { call } = fakeDeps();
    expect(await call('describe_run_group', {})).toEqual({
      ok: false,
      refusal: 'Name a threadId, a workflowId or a groupRunId.',
    });
    expect(await call('describe_run_group', { threadId: 'missing' })).toEqual({
      ok: false,
      refusal: 'thread_missing: gone',
    });
  });

  it('describes the group and resolves an execution handle', async () => {
    const { call, locator } = fakeDeps();
    const result = await call('describe_run_group', {
      workflowId: 'wf',
      runId: 'r',
    });
    expect(result).toMatchObject({ ok: true, data: group });
    expect(result.ok && result.text).toContain('=== RUN GROUP thread root');
    expect(locator.queries[0]).toEqual({
      execution: { workflowId: 'wf', runId: 'r' },
    });
  });

  it('locates a group by the run id of the execution that opened it', async () => {
    const { call, locator } = fakeDeps();
    expect(
      await call('describe_run_group', { groupRunId: 'opener' }),
    ).toMatchObject({ ok: true, data: group });
    expect(locator.queries[0]).toEqual({ groupRunId: 'opener' });
  });

  describe('on a thread two executions wrote', () => {
    const writer = (
      runId: string,
      mode: 'new' | 'continue',
      first: string,
      last: string,
    ) => ({
      execution: { workflowId: 'wf-root', runId },
      workflowType: 'Agent',
      agentName: 'agent',
      mode,
      startedAt: 's',
      sessions: 1,
      assistantMessageIds: { first, last },
      requestPrefix: 'p1',
    });
    const continued: RunGroup = {
      ...group,
      members: [
        {
          ...member('root', 'root'),
          writers: [
            {
              ...writer('run-1', 'new', 'm1', 'm1'),
              exitReason: 'waiting_for_input',
            },
            writer('run-2', 'continue', 'm2', 'm3'),
          ],
        },
      ],
    };
    const entries: RunTimeline['entries'] = [
      { ref: 'e0', threadId: 'root', kind: 'human', text: 'Plan the test.' },
      {
        ref: 'e1',
        threadId: 'root',
        kind: 'assistant',
        turn: 1,
        messageId: 'm1',
        text: 'The plan.',
      },
      {
        ref: 'e2',
        threadId: 'root',
        kind: 'human',
        text: 'I accept the plan.',
      },
      {
        ref: 'e3',
        threadId: 'root',
        kind: 'assistant',
        turn: 2,
        messageId: 'm2',
        text: 'Testing.',
      },
      {
        ref: 'e4',
        threadId: 'root',
        kind: 'assistant',
        turn: 3,
        messageId: 'm3',
        text: 'Done.',
      },
    ];
    const timeline: RunTimeline = {
      ...timelines.root,
      entries,
      counts: { ...timelines.root.counts, turns: 3, messages: 5 },
    };
    const prefixes: Record<string, RequestPrefixes> = {
      root: {
        p1: {
          systemPrompt: [
            { type: 'text', text: 'You are a reviewer.\nCheck the report.' },
          ],
          tools: [
            {
              name: 'WriteCells',
              description: 'Writes cells.\nEach cell cites a value.',
              schema: { type: 'object' },
            },
            { name: 'Cite', description: 'Records a place.', schema: {} },
          ],
          sidecar: { instructions: 'Check the citations.' },
        },
      },
    };
    const deps = () =>
      fakeDeps({}, {}, { root: timeline }, prefixes, continued);

    it('maps each execution’s turns and the message that opened them', async () => {
      const mapped = await deps().call('map_run_group', { threadId: 'root' });
      expect(mapped).toMatchObject({
        ok: true,
        data: {
          executions: [
            {
              execution: { runId: 'run-1' },
              fromTurn: 1,
              toTurn: 1,
              openedBy: 'e0',
            },
            {
              execution: { runId: 'run-2' },
              fromTurn: 2,
              toTurn: 3,
              fromRef: 'e3',
              toRef: 'e4',
              openedBy: 'e2',
            },
          ],
        },
      });
      expect(mapped.ok && mapped.text).toContain(
        '- wf-root / run-2 | continue | t2-t3 [e3-e4] | opened by e2',
      );
    });

    it('shows the prompt once with every execution that sent it', async () => {
      const { call } = deps();
      const all = await call('get_run_prompt', { threadId: 'root' });
      const text = all.ok ? all.text : '';
      expect(text).toContain('sent by: run-1 (t1-t1), run-2 (t2-t3)');
      expect(text).toContain('You are a reviewer.\nCheck the report.');
      expect(text).toContain(
        '- WriteCells: <<<UNTRUSTED:Writes cells.:UNTRUSTED>>>',
      );
      expect(text).toContain('Check the citations.');

      const one = await call('get_run_prompt', {
        threadId: 'root',
        tool: 'WriteCells',
      });
      expect(one.ok && one.text).toContain(
        'input: <<<UNTRUSTED:{"type":"object"}',
      );
      expect(one.ok && one.text).not.toContain('SYSTEM PROMPT');

      const paged = await call('get_run_prompt', {
        threadId: 'root',
        part: 'system',
        fromChar: 20,
        maxChars: 1000,
      });
      expect(paged.ok && paged.text).toContain('(chars 20-37 of 37)');
      expect(paged.ok && paged.text).not.toContain('TOOLS');

      expect(
        await call('get_run_prompt', { threadId: 'root', tool: 'Nope' }),
      ).toEqual({
        ok: false,
        refusal: 'no tool Nope was sent; the tools are WriteCells, Cite',
      });
      expect(
        await call('get_run_prompt', { threadId: 'root', runId: 'run-9' }),
      ).toMatchObject({ ok: false });
    });

    it('refuses a thread that kept no prompt', async () => {
      expect(
        await fakeDeps().call('get_run_prompt', { threadId: 'root' }),
      ).toEqual({
        ok: false,
        refusal:
          'thread root keeps no system prompt or tools: it was written before threads kept them, or by a session that records none',
      });
    });
  });

  it('searches every member with the thread on each result, or one member', async () => {
    const { call, reads } = fakeDeps();
    const all = await call('search_run_group', {
      threadId: 'root',
      pattern: 'ledger',
    });
    expect(all).toMatchObject({
      ok: true,
      data: {
        matchCount: 4,
        members: [
          { member: { threadId: 'root' }, matchCount: 2 },
          { member: { threadId: 'child' }, matchCount: 2 },
        ],
      },
    });
    expect(all.ok && all.text).toContain(
      '=== thread child: 2 matching entries ===',
    );
    expect(reads).toEqual(['root', 'child']);

    const one = await call('search_run_group', {
      threadId: 'root',
      memberThreadId: 'child',
      pattern: 'checked',
      kinds: ['assistant'],
    });
    expect(one).toMatchObject({ ok: true, data: { matchCount: 1 } });
    expect(
      await call('search_run_group', {
        threadId: 'root',
        memberThreadId: 'nope',
        pattern: 'x',
      }),
    ).toMatchObject({
      ok: false,
      refusal: expect.stringContaining('not in this group'),
    });
  });

  it('reads, expands and maps the root member by default', async () => {
    const { call } = fakeDeps();
    const read = await call('read_run_group', {
      threadId: 'root',
      fromRef: 'e1',
      count: 2,
    });
    expect(read).toMatchObject({
      ok: true,
      data: { member: { threadId: 'root' }, entriesTotal: 4, nextRef: 'e3' },
    });
    expect(read.ok && read.text).toContain('[e1] turn 1 assistant');

    const expanded = await call('expand_run_group_entries', {
      threadId: 'root',
      refs: ['e3', 'e9'],
    });
    expect(expanded).toMatchObject({ ok: true, data: { missing: ['e9'] } });

    const mapped = await call('map_run_group', {
      threadId: 'root',
      section: 'tools',
    });
    expect(mapped).toMatchObject({
      ok: true,
      data: {
        member: { threadId: 'root' },
        source: 'compiled',
        map: { turnsTotal: 1 },
      },
    });
    expect(mapped.ok && mapped.text).toContain('tools: Read×1 e2');
    expect(mapped.ok && mapped.text).not.toContain('t1 [');
  });

  it('prefers a recorded map and summary that match the timeline', async () => {
    const recorded: RunAnalysis = {
      ...analysisOf('wf-root', 'run-root', 'root'),
      map: { ...compileRunMap(timelines.root), turnsTotal: 99 },
      summary: {
        v: 1,
        abstract: 'recorded',
        outcome: 'o',
        phases: [],
        promptVersion: '1',
      },
    };
    const index: RunIndex = {
      read: vi.fn(async (execution) =>
        'runId' in execution && execution.runId === 'run-root'
          ? recorded
          : null,
      ),
      search: vi.fn(async () => []),
    };
    const { call } = fakeDeps({ index });
    expect(await call('map_run_group', { threadId: 'root' })).toMatchObject({
      ok: true,
      data: { source: 'recorded', map: { turnsTotal: 99 } },
    });
    expect(
      await call('summarise_run_group', { threadId: 'root' }),
    ).toMatchObject({
      ok: true,
      data: { source: 'recorded', summary: { abstract: 'recorded' } },
    });
    // The child's writer has no analysis, so its map is compiled.
    expect(
      await call('map_run_group', {
        threadId: 'root',
        memberThreadId: 'child',
      }),
    ).toMatchObject({ ok: true, data: { source: 'compiled' } });
  });

  it('summarises with the text model once and keeps the answer', async () => {
    const complete = vi.fn(async () => ({
      text: JSON.stringify({
        abstract: 'from the model',
        outcome: 'fine',
        phases: [{ kind: 'explore', fromTurn: 1, toTurn: 1, text: 'looked' }],
      }),
      model: 'm',
    }));
    const textModel: TextModel = { complete };
    const { call } = fakeDeps({ textModel });
    const first = await call('summarise_run_group', { threadId: 'root' });
    expect(first).toMatchObject({
      ok: true,
      data: {
        source: 'model',
        summary: { abstract: 'from the model', model: 'm' },
      },
    });
    expect(first.ok && first.text).toContain(
      'abstract: <<<UNTRUSTED:from the model:UNTRUSTED>>>',
    );
    await call('summarise_run_group', { threadId: 'root' });
    expect(complete).toHaveBeenCalledTimes(1);

    expect(
      await fakeDeps().call('summarise_run_group', { threadId: 'root' }),
    ).toMatchObject({
      ok: false,
      refusal: expect.stringContaining('without a text model'),
    });
  });

  it('answers a question per member from the model’s refs and terms', async () => {
    const complete = vi.fn(async () => ({
      text: JSON.stringify({
        refs: ['e1'],
        literalTerms: ['ledger.xlsx'],
        rationale: 'The read is in turn 1.',
      }),
    }));
    const { call } = fakeDeps({ textModel: { complete } });
    const result = await call('ask_run_group', {
      threadId: 'root',
      question: 'Did it read the ledger?',
      maxEntries: 2,
    });
    expect(result).toMatchObject({
      ok: true,
      data: {
        question: 'Did it read the ledger?',
        answers: [
          {
            member: { threadId: 'root' },
            rationale: 'The read is in turn 1.',
            terms: ['ledger.xlsx'],
            entries: [{ ref: 'e1' }, { ref: 'e2' }],
          },
          { member: { threadId: 'child' } },
        ],
      },
    });
    expect(result.ok && result.text).toContain('=== thread child ===');
    expect(complete).toHaveBeenCalledTimes(2);
    expect(
      await fakeDeps().call('ask_run_group', {
        threadId: 'root',
        question: 'q',
      }),
    ).toMatchObject({
      ok: false,
      refusal: expect.stringContaining('needs a text model'),
    });
  });

  it('finds runs through the client and refuses without one', async () => {
    const list = vi.fn(() =>
      (async function* () {
        yield {
          type: 'Agent',
          workflowId: 'w',
          runId: 'r',
          status: { code: 1, name: 'RUNNING' },
          startTime: new Date('2026-01-01T00:00:00.000Z'),
          searchAttributes: {},
        };
      })(),
    );
    const client = { workflow: { list } } as unknown as Client;
    const { call } = fakeDeps({ client });
    const found = await call('find_runs', {
      workflowType: 'Agent',
      agentStatus: 'FAILED',
      limit: 5,
    });
    expect(found).toMatchObject({
      ok: true,
      data: {
        query: 'WorkflowType = "Agent" AND agentStatus = "FAILED"',
        executions: [{ execution: { workflowId: 'w', runId: 'r' } }],
      },
    });
    expect(await call('find_runs', { parentWorkflowId: 'p' })).toMatchObject({
      ok: false,
      refusal: expect.stringContaining('go together'),
    });
    expect(await fakeDeps().call('find_runs', {})).toMatchObject({
      ok: false,
      refusal: expect.stringContaining('needs a Temporal client'),
    });
  });

  it('reads and searches recorded analyses through the index and refuses without one', async () => {
    const analysis: RunAnalysis = {
      ...analysisOf('w', 'r', 'root'),
      findings: [
        {
          category: 'wasted_effort',
          severity: 'low',
          summary: 's',
          evidence: [{ turn: 1 }],
        },
      ],
      map: compileRunMap(timelines.root),
    };
    const index: RunIndex = {
      read: vi.fn(async () => analysis),
      search: vi.fn(async () => [
        {
          execution: analysis.execution,
          workflowType: 'Agent',
          thread: analysis.thread,
          agentName: 'agent',
          threadMode: 'new' as const,
          status: 'COMPLETED' as const,
          startedAt: 'earlier',
          analysis: {
            analysisStatus: 'complete' as const,
            analysedAt: 'then',
            findings: 1,
            topSeverity: 'low' as const,
            abstract: 'abs',
          },
        },
      ]),
    };
    const { call, locator } = fakeDeps({ index });
    const got = await call('get_run_analysis', { workflowId: 'w' });
    expect(got).toMatchObject({ ok: true, data: { source: 'index' } });
    expect(got.ok && got.data).not.toHaveProperty('analysis.map');
    expect(got.ok && got.text).toContain(
      '- low wasted_effort: <<<UNTRUSTED:s:UNTRUSTED>>> [t1 e1-e3]',
    );
    expect(got.ok && got.data).toHaveProperty(
      'analysis.findings.0.evidence.0.turnSpan',
      { fromRef: 'e1', toRef: 'e3' },
    );
    expect(locator.queries).toEqual([{ ...analysis.thread }]);
    const withMap = await call('get_run_analysis', {
      workflowId: 'w',
      includeMap: true,
    });
    expect(withMap.ok && withMap.data).toHaveProperty('analysis.map');
    expect(withMap.ok && withMap.text).toContain('=== MAP thread root ===');

    const searched = await call('search_run_analyses', {
      workflowId: 'w',
      category: 'wasted_effort',
      limit: 3,
    });
    expect(index.search).toHaveBeenCalledWith({
      analysed: true,
      execution: { workflowId: 'w' },
      category: 'wasted_effort',
      limit: 3,
    });
    expect(searched.ok && searched.text).toContain(
      'w / r | agent | thread root | complete, 1 findings (top low) | then',
    );

    expect(
      await call('search_run_analyses', { parentWorkflowId: 'p' }),
    ).toMatchObject({
      ok: false,
      refusal: expect.stringContaining('go together'),
    });

    const none = fakeDeps();
    expect(
      await none.call('get_run_analysis', { workflowId: 'w' }),
    ).toMatchObject({
      ok: false,
      refusal: expect.stringContaining('no session ran the sidecar'),
    });
    expect(await none.call('get_run_analysis', {})).toMatchObject({
      ok: false,
      refusal: 'Name a threadId, a workflowId or a groupRunId.',
    });
    expect(await none.call('search_run_analyses', {})).toMatchObject({
      ok: false,
    });
  });

  it("sums the matched runs' reasoning by topic, and refuses without an index that can", async () => {
    const thinking = vi.fn(async () => ({
      runs: 3,
      runsWithThinking: 2,
      topics: [
        {
          topic: 'conclusions',
          chars: 3_000,
          share: 0.6,
          meanRunShare: 0.375,
          runs: 1,
        },
      ],
      unlabelledChars: 200,
    }));
    const { call } = fakeDeps({
      index: { read: async () => null, search: async () => [], thinking },
    });

    const got = await call('aggregate_run_thinking', {
      agentName: 'reporter',
      workflowId: 'report-1',
      analysedAfter: '2026-01-01T00:00:00.000Z',
    });

    expect(thinking).toHaveBeenCalledWith({
      analysed: true,
      agentName: 'reporter',
      execution: { workflowId: 'report-1' },
      analysedAfter: '2026-01-01T00:00:00.000Z',
    });
    expect(got.ok && got.text).toContain(
      '- conclusions: pooled 60%, per run 38% | 3000 chars in 1 run(s)',
    );
    expect(
      await fakeDeps({
        index: { read: async () => null, search: async () => [] },
      }).call('aggregate_run_thinking', {}),
    ).toMatchObject({ ok: false });
  });

  it("traces an item through the group's threads, and lists the items without one", async () => {
    const { call, reads } = fakeDeps(
      {},
      {
        root: {
          v: 1,
          dropped: 0,
          entries: [
            {
              fromTurn: 1,
              toTurn: 1,
              text: 'Read the approvals.',
              items: ['criterion A'],
              at: '2026-12-18T10:00:00Z',
            },
          ],
          analysis: {
            ...analysisOf('w', 'r', 'root'),
            summary: {
              v: 1,
              abstract: '',
              outcome: '',
              phases: [],
              results: [
                { item: 'criterion A', result: 'Passed', agreement: 'agree' },
              ],
              promptVersion: '13',
            },
          },
        },
        child: {
          v: 1,
          dropped: 0,
          entries: [
            {
              fromTurn: 2,
              toTurn: 2,
              text: 'Tested sample 1.',
              items: ['criterion A'],
              at: '2026-12-18T10:01:00Z',
            },
          ],
        },
      },
    );

    const listed = await call('trace_run_item', { threadId: 'root' });
    expect(listed.ok && listed.text).toContain(
      '- <<<UNTRUSTED:criterion A:UNTRUSTED>>>: <<<UNTRUSTED:Passed:UNTRUSTED>>> | 2 step(s), 0 finding(s)',
    );
    expect(reads).toEqual(['root', 'child']);

    const traced = await call('trace_run_item', {
      threadId: 'root',
      item: 'Criterion a',
    });
    expect(traced.ok && traced.text).toContain(
      '- turns 2-2 [subagent child]: <<<UNTRUSTED:Tested sample 1.:UNTRUSTED>>>',
    );
    expect(
      await call('trace_run_item', { threadId: 'root', item: 'criterion Z' }),
    ).toMatchObject({ ok: false });
    expect(await call('trace_run_item', {})).toMatchObject({ ok: false });
  });

  it('rebuilds the map a recorded analysis leaves out, while the thread still matches it', async () => {
    const recorded = analysisOf('w', 'r', 'root');
    const indexOf = (analysis: RunAnalysis): RunIndex => ({
      read: async () => analysis,
      search: async () => [],
    });

    const current = await fakeDeps({ index: indexOf(recorded) }).call(
      'get_run_analysis',
      { workflowId: 'w', includeMap: true },
    );
    expect(current).toMatchObject({ ok: true, data: { source: 'index' } });
    expect(current.ok && current.data).toHaveProperty('analysis.map');

    const moved = await fakeDeps({
      index: indexOf({
        ...recorded,
        counts: { ...(recorded.counts as RunTimelineCounts), messages: -1 },
      }),
    }).call('get_run_analysis', { workflowId: 'w', includeMap: true });
    expect(moved.ok && moved.data).not.toHaveProperty('analysis.map');

    const unreadable = fakeDeps({ index: indexOf(recorded) });
    vi.spyOn(unreadable.locator, 'locate').mockRejectedValue(
      new Error('archive down'),
    );
    const kept = await unreadable.call('get_run_analysis', {
      workflowId: 'w',
      includeMap: true,
    });
    expect(kept).toMatchObject({ ok: true, data: { source: 'index' } });
    expect(kept.ok && kept.data).not.toHaveProperty('analysis.map');
    expect(kept.ok && kept.data).not.toHaveProperty('executions');
  });

  describe('with the sidecar’s record on the thread', () => {
    it('answers get_run_analysis from the thread without an index, and from it when the index has nothing', async () => {
      const { call } = fakeDeps({}, { root: sidecarOf() });
      const got = await call('get_run_analysis', {
        threadId: 'root',
        includeMap: true,
      });
      expect(got).toMatchObject({
        ok: true,
        data: {
          source: 'thread',
          analysis: {
            execution: { workflowId: 'wf-root', runId: 'run-root' },
            map: { turnsTotal: 7 },
          },
        },
      });
      expect(got.ok && got.text).toContain(
        'abstract: <<<UNTRUSTED:from the sidecar:UNTRUSTED>>>',
      );
      expect(got.ok && got.text).toContain(
        't1 [e1-e3]: <<<UNTRUSTED:Opened ledger.xlsx and read the balances.:UNTRUSTED>>>',
      );

      const findings = await call('get_run_analysis', {
        threadId: 'root',
        part: 'findings',
      });
      const findingsText = findings.ok ? findings.text : '';
      expect(findingsText).toContain('=== FINDINGS ===');
      expect(findingsText).not.toContain('=== SUMMARY ===');
      expect(findingsText).not.toContain('=== TURNS ===');
      const later = await call('get_run_analysis', {
        threadId: 'root',
        part: 'turns',
        fromTurn: 2,
      });
      expect(later.ok && later.text).not.toContain('Opened ledger.xlsx');

      const index: RunIndex = {
        read: vi.fn(async () => null),
        search: vi.fn(async () => []),
      };
      const indexed = fakeDeps({ index }, { root: sidecarOf() });
      expect(
        await indexed.call('get_run_analysis', { workflowId: 'wf-root' }),
      ).toMatchObject({ ok: true, data: { source: 'thread' } });
      expect(index.read).toHaveBeenCalledWith({ workflowId: 'wf-root' });
      // The child thread has no record and no index entry.
      expect(
        await indexed.call('get_run_analysis', {
          threadId: 'root',
          memberThreadId: 'child',
        }),
      ).toMatchObject({
        ok: false,
        refusal: 'no analysis is recorded for thread child',
      });
      // Asked for an earlier run of a continued thread, the thread's latest
      // analysis is not the answer.
      expect(
        await indexed.call('get_run_analysis', {
          workflowId: 'wf-root',
          runId: 'run-earlier',
        }),
      ).toMatchObject({
        ok: false,
        refusal:
          "no analysis is recorded for wf-root / run-earlier; the thread's latest analysis is of wf-root / run-root",
      });
      expect(index.read).toHaveBeenCalledWith({
        workflowId: 'wf-root',
        runId: 'run-earlier',
      });
    });

    const recordedIndex = (): RunIndex => ({
      read: vi.fn(
        async (): Promise<RunAnalysis | null> => ({
          ...analysisOf('wf-root', 'run-root', 'root'),
          summary: {
            v: 1,
            abstract: 'recorded',
            outcome: 'o',
            phases: [],
            promptVersion: '1',
          },
        }),
      ),
      search: vi.fn(async () => []),
    });

    it('serves the sidecar’s map and summary ahead of the index and the model, with the turn notes', async () => {
      const complete = vi.fn<TextModel['complete']>();
      const { call } = fakeDeps(
        { index: recordedIndex(), textModel: { complete } },
        { root: sidecarOf() },
      );
      const mapped = await call('map_run_group', { threadId: 'root' });
      expect(mapped).toMatchObject({
        ok: true,
        data: {
          source: 'sidecar',
          map: { turnsTotal: 7 },
          entries: [{ fromTurn: 1, toTurn: 1 }],
        },
      });
      expect(mapped.ok && mapped.text).toContain(
        'summaries:\nt1 [e1-e3]: <<<UNTRUSTED:Opened ledger.xlsx and read the balances.:UNTRUSTED>>>',
      );
      const section = await call('map_run_group', {
        threadId: 'root',
        section: 'tools',
      });
      expect(section.ok && section.text).not.toContain('summaries:');

      const summarised = await call('summarise_run_group', {
        threadId: 'root',
      });
      expect(summarised).toMatchObject({
        ok: true,
        data: {
          source: 'sidecar',
          summary: { abstract: 'from the sidecar' },
          entries: [{ text: 'Opened ledger.xlsx and read the balances.' }],
        },
      });
      expect(summarised.ok && summarised.text).toContain('turns:\nt1 [e1-e3]:');
      expect(complete).not.toHaveBeenCalled();
    });

    it('falls back to the index, then the model, when the thread’s analysis describes an older state', async () => {
      const stale = sidecarOf({
        counts: { ...timelines.root.counts, messages: 2 },
      });
      const { call } = fakeDeps({ index: recordedIndex() }, { root: stale });
      expect(await call('map_run_group', { threadId: 'root' })).toMatchObject({
        ok: true,
        data: { source: 'compiled' },
      });
      expect(
        await call('summarise_run_group', { threadId: 'root' }),
      ).toMatchObject({ ok: true, data: { source: 'recorded' } });
    });

    it('searches the turn notes and the findings beside the entries', async () => {
      const { call } = fakeDeps({}, { root: sidecarOf() });
      const result = await call('search_run_group', {
        threadId: 'root',
        pattern: 'balances',
      });
      expect(result).toMatchObject({
        ok: true,
        data: {
          matchCount: 0,
          members: [
            {
              member: { threadId: 'root' },
              matchCount: 0,
              sidecarMatchCount: 2,
              sidecarHits: [
                { kind: 'summary', fromTurn: 1, toTurn: 1 },
                { kind: 'finding', fromTurn: 1, toTurn: 1 },
              ],
            },
            { member: { threadId: 'child' }, matchCount: 0 },
          ],
        },
      });
      expect(result.ok && result.text).toContain(
        'sidecar: 2 matching notes\n[summary t1] <<<UNTRUSTED:Opened ledger.xlsx and read the balances.:UNTRUSTED>>>\n[finding t1] <<<UNTRUSTED:wasted_effort: Re-read the balances sheet twice.:UNTRUSTED>>>',
      );
      const child = result.ok ? (result.data as { members: unknown[] }) : null;
      expect(child?.members[1]).not.toHaveProperty('sidecarHits');
    });

    it('searches what a note found, the problems it recorded and the words a finding quotes', async () => {
      const record = sidecarOf();
      const noted: SidecarRecord = {
        ...record,
        entries: [
          {
            fromTurn: 1,
            toTurn: 1,
            text: 'Opened the ledger.',
            found: 'The March total is 4,210.',
            problems: [
              {
                category: 'wrong_conclusion',
                subject: 'criterion C',
                severity: 'high',
                summary: 'Passed a failing sample.',
              },
            ],
            at: 'then',
          },
        ],
        analysis: {
          ...(record.analysis as RunAnalysis),
          findings: [
            {
              category: 'wasted_effort',
              subject: 'sheet Summary',
              severity: 'low',
              summary: 'Read it twice.',
              evidence: [{ turn: 1, quote: 'Reading the tab again' }],
            },
          ],
        },
      };
      const { call } = fakeDeps({}, { root: noted });
      const hitsFor = async (pattern: string) => {
        const result = await call('search_run_group', {
          threadId: 'root',
          memberThreadId: 'root',
          pattern,
        });
        return result.ok ? result.text : result.refusal;
      };

      expect(await hitsFor('march total')).toContain(
        '[summary t1] <<<UNTRUSTED:The March total is 4,210.:UNTRUSTED>>>',
      );
      expect(await hitsFor('failing sample')).toContain(
        '[summary t1] <<<UNTRUSTED:wrong_conclusion [criterion C]: Passed a failing sample.:UNTRUSTED>>>',
      );
      expect(await hitsFor('sheet summary')).toContain(
        '[finding t1] <<<UNTRUSTED:wasted_effort [sheet Summary]: Read it twice.:UNTRUSTED>>>',
      );
      expect(await hitsFor('tab again')).toContain(
        '[finding t1] <<<UNTRUSTED:Reading the tab again:UNTRUSTED>>>',
      );
    });

    it('maps a range of turns in full, with the notes that cover it, and reads from a turn', async () => {
      const base = timelines.root;
      const long: RunTimeline = {
        ...base,
        entries: [
          ...base.entries,
          {
            ref: 'e4',
            threadId: 'root',
            kind: 'assistant',
            turn: 2,
            text: 'Checking the totals.',
          },
          {
            ref: 'e5',
            threadId: 'root',
            kind: 'tool.call',
            turn: 2,
            toolCallId: 'c2',
            tool: 'Check',
            args: '{"path":"totals.xlsx"}',
            fingerprint: 'Check:1',
          },
          {
            ref: 'e6',
            threadId: 'root',
            kind: 'tool.result',
            turn: 2,
            toolCallId: 'c2',
            tool: 'Check',
            status: 'ok',
            preview: 'ok',
          },
          {
            ref: 'e7',
            threadId: 'root',
            kind: 'assistant',
            turn: 3,
            text: 'Done.',
          },
        ],
      };
      const note = (fromTurn: number, toTurn: number) => ({
        fromTurn,
        toTurn,
        text: `Turns ${fromTurn} to ${toTurn}.`,
        at: 'then',
      });
      const { call } = fakeDeps(
        {},
        { root: { v: 1, entries: [note(1, 1), note(2, 3)], dropped: 0 } },
        { root: long },
      );

      const ranged = await call('map_run_group', {
        threadId: 'root',
        fromTurn: 2,
        toTurn: 2,
      });
      expect(ranged).toMatchObject({
        ok: true,
        data: {
          source: 'compiled',
          map: { turns: [{ turn: 2, fromRef: 'e4', toRef: 'e6' }] },
          entries: [{ fromTurn: 2, toTurn: 3 }],
        },
      });
      const text = ranged.ok ? ranged.text : '';
      expect(text).toMatch(/^turns t2-t2 of 3\n/);
      expect(text).toContain('t2 [e4-e6] verify');
      expect(text).not.toContain('t3 [e7]');
      expect(text).toContain('summaries:\nt2-t3 [e4-e7]: ');
      expect(text).not.toContain('Turns 1 to 1.');

      expect(
        await call('map_run_group', { threadId: 'root', fromTurn: 4 }),
      ).toMatchObject({
        ok: false,
        refusal: 'thread root has turns t1-t3; none is in t4-t3',
      });

      expect(
        await call('read_run_group', { threadId: 'root', fromTurn: 2 }),
      ).toMatchObject({
        ok: true,
        data: {
          entries: [{ ref: 'e4' }, { ref: 'e5' }, { ref: 'e6' }, { ref: 'e7' }],
        },
      });
      expect(
        await call('read_run_group', { threadId: 'root', fromTurn: 9 }),
      ).toMatchObject({
        ok: false,
        refusal: 'thread root has turns t1-t3; t9 is not one of them',
      });
      const fromStart = await call('read_run_group', { threadId: 'root' });
      expect(fromStart.ok && fromStart.data).toMatchObject({
        entries: expect.arrayContaining([
          expect.objectContaining({ ref: 'e0' }),
        ]),
      });
      expect(
        await call('read_run_group', {
          threadId: 'root',
          fromRef: 'e1',
          fromTurn: 2,
        }),
      ).toMatchObject({
        ok: false,
        refusal: 'Name a fromRef or a fromTurn, not both.',
      });
    });

    it('labels a review note as a review when the match is past the start of the note', async () => {
      const summary = `${'The invoices are dated outside the stated period. '.repeat(4)}Check the sample dates.`;
      const { call } = fakeDeps(
        {},
        {
          root: sidecarOf({
            reviewNotes: [
              {
                severity: 'medium',
                summary,
                evidence: [{ turn: 1 }, { turn: 3 }],
              },
            ],
          }),
        },
      );
      const result = await call('search_run_group', {
        threadId: 'root',
        memberThreadId: 'root',
        pattern: 'sample dates',
      });
      expect(result).toMatchObject({
        ok: true,
        data: {
          members: [
            {
              sidecarHits: [
                {
                  kind: 'review',
                  fromTurn: 1,
                  toTurn: 3,
                  preview: expect.stringContaining('sample dates'),
                },
              ],
            },
          ],
        },
      });
      expect(result.ok && result.text).toContain('[review t1-t3]');
      expect(result.ok && result.text).not.toContain('[finding');
      const hit = result.ok
        ? (
            result.data as {
              members: { sidecarHits: { preview: string }[] }[];
            }
          ).members[0]?.sidecarHits[0]
        : undefined;
      expect(hit?.preview.startsWith('…')).toBe(true);
    });

    it('hands the turn notes to the model with the question', async () => {
      const complete = vi.fn<TextModel['complete']>(async () => ({
        text: JSON.stringify({ refs: [], literalTerms: [], rationale: 'r' }),
      }));
      const { call } = fakeDeps(
        { textModel: { complete } },
        { root: sidecarOf() },
      );
      await call('ask_run_group', {
        threadId: 'root',
        memberThreadId: 'root',
        question: 'What did it read?',
      });
      expect(complete).toHaveBeenCalledTimes(1);
      const prompt = complete.mock.calls[0]?.[0].prompt ?? '';
      expect(prompt).toContain('=== TURN NOTES ===\nt1: <<<UNTRUSTED:Opened');
      expect(prompt).toContain('from the sidecar');
    });
  });
});
