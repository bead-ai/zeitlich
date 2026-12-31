import type { RunIndex, RunIndexHit } from '../sidecar/types.ts';
import type { ThreadSnapshot } from '../thread/cold-store.ts';
import type { ThreadLineage, ThreadLineageWriter } from '../thread/lineage.ts';
import { createMemoryColdStore } from '../thread/test-utils.ts';
import {
  createMemoryRunGroupCache,
  createRunGroupLocator,
  memberAssistantMessageIds,
} from './locator.ts';
import { renderGroup } from './render.ts';

import type { Client, WorkflowExecutionInfo } from '@temporalio/client';
import { WorkflowNotFoundError } from '@temporalio/common';
import {
  encodeToPayloads,
  loadDataConverter,
} from '@temporalio/common/internal/internal-non-workflow';
import { describe, expect, it } from 'vitest';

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
const ledger = (
  writers: ThreadLineageWriter[],
  source?: ThreadLineage['source'],
): ThreadLineage => ({ v: 1, ...(source && { source }), writers, dropped: 0 });
const snapshot = (lineage?: ThreadLineage, messages = 2): ThreadSnapshot => ({
  v: 1,
  messages: Array.from({ length: messages }, (_, i) => `{"id":"m${i}"}`),
  state: {
    tasks: [],
    custom: {},
    ...(lineage && { lineage }),
  },
  dedupIds: [],
  adapter: 'anthropic',
});

interface FakeTemporal {
  /** parent workflowId → children */
  children: Record<string, { workflowId: string; type?: string }[]>;
  /** workflowId → threads its history names */
  threads: Record<string, { threadId: string; threadKey?: string }[]>;
  /** workflowIds Temporal no longer has */
  gone?: string[];
  /** `grp` search criterion value → executions that carry it */
  groups?: Record<string, { workflowId: string; parent?: string }[]>;
}

function fakeClient(temporal: FakeTemporal): Client {
  const converter = loadDataConverter(undefined);
  return {
    options: { loadedDataConverter: converter },
    workflow: {
      list: ({ query }: { query: string }) => {
        const byRunId = /^\(RunId = "([^"]+)-run"\)$/.exec(query);
        if (byRunId) {
          return (async function* () {
            yield {
              type: 'Agent',
              workflowId: byRunId[1],
              runId: `${byRunId[1]}-run`,
              status: { code: 2, name: 'COMPLETED' },
              startTime: new Date('2026-01-01T00:00:00.000Z'),
              searchAttributes: {},
            };
          })();
        }
        const grouped = /^\(grp = "([^"]+)"\)$/.exec(query);
        if (grouped) {
          const members = temporal.groups?.[grouped[1]] ?? [];
          return (async function* () {
            for (const member of members) {
              yield {
                type: 'Agent',
                workflowId: member.workflowId,
                runId: `${member.workflowId}-run`,
                status: { code: 1, name: 'RUNNING' },
                startTime: new Date('2026-01-01T00:03:00.000Z'),
                searchAttributes: { agentStatus: ['RUNNING'] },
                ...(member.parent && {
                  parentExecution: {
                    workflowId: member.parent,
                    runId: `${member.parent}-run`,
                  },
                }),
              };
            }
          })();
        }
        const match =
          /ParentWorkflowId = "([^"]+)" AND ParentRunId = "([^"]+)"/.exec(
            query,
          );
        // Only the first run of a workflow has children in this fake.
        const children =
          match && match[2] === `${match[1]}-run`
            ? (temporal.children[match[1]] ?? [])
            : [];
        return (async function* () {
          for (const child of children) {
            yield {
              type: child.type ?? 'Subagent',
              workflowId: child.workflowId,
              runId: `${child.workflowId}-run`,
              status: { code: 2, name: 'COMPLETED' },
              startTime: new Date('2026-01-01T00:01:00.000Z'),
              closeTime: new Date('2026-01-01T00:02:00.000Z'),
              searchAttributes: { agentStatus: ['COMPLETED'] },
              parentExecution: {
                workflowId: match?.[1],
                runId: `${match?.[1]}-run`,
              },
            };
          }
        })();
      },
      getHandle: (workflowId: string) => ({
        describe: async () => {
          if (temporal.gone?.includes(workflowId)) {
            throw new WorkflowNotFoundError('gone', workflowId, undefined);
          }
          return { workflowId };
        },
        fetchHistory: async () => {
          if (temporal.gone?.includes(workflowId)) {
            throw new WorkflowNotFoundError('gone', workflowId, undefined);
          }
          const events: {
            activityTaskScheduledEventAttributes: {
              activityType: { name: string };
              input: { payloads: Awaited<ReturnType<typeof encodeToPayloads>> };
            };
          }[] = [];
          for (const thread of temporal.threads[workflowId] ?? []) {
            events.push({
              activityTaskScheduledEventAttributes: {
                activityType: { name: 'anthropicMainLoadThreadState' },
                input: {
                  payloads: await encodeToPayloads(
                    converter,
                    thread.threadId,
                    thread.threadKey,
                  ),
                },
              },
            });
          }
          return { events };
        },
      }),
    },
  } as unknown as Client;
}

function fakeIndex(hits: RunIndexHit[]): RunIndex & { queries: unknown[] } {
  const queries: unknown[] = [];
  return {
    queries,
    read: async () => null,
    search: async (query) => {
      queries.push(query);
      return hits.filter((hit) => {
        if (query.execution) {
          return hit.execution.workflowId === query.execution.workflowId;
        }
        if (query.runId && hit.execution.runId !== query.runId) return false;
        if (query.parent) {
          return hit.parent?.workflowId === query.parent.workflowId;
        }
        if (query.threadId) return hit.thread.threadId === query.threadId;
        if (query.groupRunId) return hit.groupRunId === query.groupRunId;
        return true;
      });
    },
  };
}

const rootWriters = [
  writer('conv', { assistantMessageIds: { first: 'm1', last: 'm3' } }),
  writer('conv', {
    execution: { workflowId: 'conv', runId: 'conv-run-2' },
    mode: 'continue',
  }),
];

describe('createRunGroupLocator', () => {
  it('groups a thread from its ledger alone and says what it did not look for', async () => {
    const coldStore = createMemoryColdStore();
    await coldStore.write('messages', 't-root', snapshot(ledger(rootWriters)));
    const locator = createRunGroupLocator({ coldStore });

    const located = await locator.locate({ threadId: 't-root' });

    expect(located.found).toBe(true);
    if (!located.found) return;
    const { group } = located;
    expect(group.root).toEqual({ threadKey: 'messages', threadId: 't-root' });
    expect(group.members).toHaveLength(1);
    expect(group.members[0]).toMatchObject({
      role: 'root',
      threadKeyAssumed: true,
      writers: rootWriters,
      snapshot: { source: 'cold', adapter: 'anthropic', messages: 2 },
    });
    expect(group.nodes.map((node) => node.execution.runId)).toEqual([
      'conv-run',
      'conv-run-2',
    ]);
    expect(group.coverage).toEqual({
      temporal: 'unavailable',
      unresolvedExecutions: [
        { workflowId: 'conv', runId: 'conv-run' },
        { workflowId: 'conv', runId: 'conv-run-2' },
      ],
      notes: [
        expect.stringContaining('subagent executions were not looked for'),
      ],
    });
  });

  it('carries what the sidecar left on a thread and marks the analysed execution', async () => {
    const coldStore = createMemoryColdStore();
    const base = snapshot(ledger(rootWriters));
    const analysis = {
      v: 2 as const,
      execution: { workflowId: 'conv', runId: 'conv-run-2' },
      thread: { threadKey: 'messages', threadId: 't-root' },
      agentName: 'agent',
      workflowType: 'Agent',
      threadMode: 'continue' as const,
      status: 'COMPLETED' as const,
      exitReason: 'completed' as const,
      turns: 1,
      findings: (['low', 'high'] as const).map((severity) => ({
        category: 'tool_error',
        severity,
        summary: 'failed',
        evidence: [],
      })),
      entries: [],
      entriesDropped: 0,
      analysisStatus: 'complete' as const,
      promptVersion: '1',
      analysedAt: '2026-01-01T00:05:00.000Z',
    };
    await coldStore.write('messages', 't-root', {
      ...base,
      state: {
        ...base.state,
        tasks: [],
        custom: {},
        sidecar: {
          v: 1,
          entries: [{ fromTurn: 1, toTurn: 1, text: 'did', at: 'now' }],
          dropped: 0,
          analysis,
        },
      },
    });
    const located = await createRunGroupLocator({ coldStore }).locate({
      threadId: 't-root',
    });
    expect(located.found).toBe(true);
    if (!located.found) return;
    const summary = {
      analysisStatus: 'complete',
      analysedAt: '2026-01-01T00:05:00.000Z',
      findings: 2,
      topSeverity: 'high',
    };
    expect(located.group.members[0]?.sidecar).toEqual({
      entries: 1,
      analysis: {
        execution: { workflowId: 'conv', runId: 'conv-run-2' },
        ...summary,
      },
    });
    expect(located.group.nodes.map((node) => node.analysis)).toEqual([
      undefined,
      summary,
    ]);
    const text = renderGroup(located.group);
    expect(text).toContain(
      'sidecar: 1 entries, analysis complete by conv / conv-run-2',
    );
    expect(text).toContain('conv / conv-run-2 | agent | ');
    expect(text).toMatch(
      /conv-run-2 \| .*analysed complete, 2 findings \(top high\) \| \[ledger\]/,
    );
  });

  it('refuses a thread that is in neither tier', async () => {
    const locator = createRunGroupLocator({
      coldStore: createMemoryColdStore(),
    });
    expect(await locator.locate({ threadId: 'nope', threadKey: 'k' })).toEqual({
      found: false,
      reason: 'thread_missing',
      detail: expect.stringContaining('nope'),
    });
    expect(await locator.locate({})).toMatchObject({
      found: false,
      reason: 'execution_unknown',
    });
  });

  it('walks the subagent tree through Temporal, reading each child thread', async () => {
    const coldStore = createMemoryColdStore();
    await coldStore.write('messages', 't-root', snapshot(ledger(rootWriters)));
    const forkSource = {
      threadKey: 'messages',
      threadId: 't-root',
      forkedAt: 'f',
      byExecution: { workflowId: 'researcher-1', runId: 'researcher-1-run' },
    };
    await coldStore.write(
      'messages',
      't-fork',
      snapshot(
        ledger(
          [
            writer('researcher-1', {
              mode: 'fork',
              parent: { workflowId: 'conv', runId: 'conv-run' },
              assistantMessageIds: { first: 'm7', last: 'm9' },
            }),
          ],
          forkSource,
        ),
        5,
      ),
    );
    await coldStore.write(
      'messages',
      't-grandchild',
      snapshot(
        ledger([
          writer('checker-1', {
            parent: { workflowId: 'researcher-1', runId: 'researcher-1-run' },
          }),
        ]),
      ),
    );
    const client = fakeClient({
      children: {
        conv: [{ workflowId: 'researcher-1' }, { workflowId: 'inline-1' }],
        'researcher-1': [{ workflowId: 'checker-1', type: 'Checker' }],
      },
      threads: {
        'researcher-1': [{ threadId: 't-fork', threadKey: 'messages' }],
        // A continue-mode child writes its parent's own thread.
        'inline-1': [{ threadId: 't-root', threadKey: 'messages' }],
        'checker-1': [{ threadId: 't-grandchild' }],
      },
    });
    const locator = createRunGroupLocator({ coldStore, client });

    const located = await locator.locate({ threadId: 't-root' });
    expect(located.found).toBe(true);
    if (!located.found) return;
    const { group } = located;

    expect(group.members.map((m) => [m.threadId, m.role])).toEqual([
      ['t-root', 'root'],
      ['t-fork', 'subagent'],
      ['t-grandchild', 'subagent'],
    ]);
    expect(group.members[1]?.source).toEqual(forkSource);
    const byId = Object.fromEntries(
      group.nodes.map((node) => [node.execution.workflowId, node]),
    );
    expect(byId['researcher-1']).toMatchObject({
      parent: { workflowId: 'conv', runId: 'conv-run' },
      member: { threadKey: 'messages', threadId: 't-fork' },
      threadMode: 'fork',
      workflowType: 'Subagent',
      executionStatus: 'COMPLETED',
      status: 'COMPLETED',
      evidence: ['visibility', 'history', 'ledger'],
    });
    expect(byId['inline-1']).toMatchObject({
      member: { threadKey: 'messages', threadId: 't-root' },
      evidence: ['visibility', 'history'],
    });
    expect(byId['checker-1']).toMatchObject({
      parent: { workflowId: 'researcher-1', runId: 'researcher-1-run' },
      member: { threadKey: 'messages', threadId: 't-grandchild' },
      workflowType: 'Checker',
    });
    expect(group.coverage).toEqual({
      temporal: 'used',
      unresolvedExecutions: [],
      notes: [],
    });
    expect(group.nodes).toHaveLength(5);
  });

  it('finds an execution’s thread by history and climbs from a subagent to the root', async () => {
    const coldStore = createMemoryColdStore();
    await coldStore.write('messages', 't-root', snapshot(ledger(rootWriters)));
    await coldStore.write(
      'messages',
      't-child',
      snapshot(
        ledger([
          writer('worker-1', {
            parent: { workflowId: 'conv', runId: 'conv-run' },
          }),
        ]),
      ),
    );
    const client = fakeClient({
      children: { conv: [{ workflowId: 'worker-1' }] },
      threads: {
        conv: [{ threadId: 't-root', threadKey: 'messages' }],
        'worker-1': [{ threadId: 't-child', threadKey: 'messages' }],
      },
    });
    const locator = createRunGroupLocator({ coldStore, client });

    const located = await locator.locate({
      execution: { workflowId: 'worker-1', runId: 'worker-1-run' },
    });
    expect(located.found).toBe(true);
    if (!located.found) return;
    expect(located.group.root.threadId).toBe('t-root');
    expect(located.group.members.map((m) => m.threadId)).toEqual([
      't-root',
      't-child',
    ]);
    expect(located.group.coverage.temporal).toBe('used');
  });

  it('keeps a top-level fork as its own group and says where it came from', async () => {
    const coldStore = createMemoryColdStore();
    const source = {
      threadKey: 'messages',
      threadId: 't-orig',
      forkedAt: 'f',
      byExecution: { workflowId: 'branch', runId: 'branch-run' },
    };
    await coldStore.write(
      'messages',
      't-branch',
      snapshot(ledger([writer('branch', { mode: 'fork' })], source)),
    );
    const locator = createRunGroupLocator({ coldStore });
    const located = await locator.locate({ threadId: 't-branch' });
    expect(located.found && located.group.root.threadId).toBe('t-branch');
    expect(located.found && located.group.forkedFrom).toEqual(source);
  });

  it('folds a top-level fork into the group its writers recorded, found through the index', async () => {
    const coldStore = createMemoryColdStore();
    const opener = writer('test', {
      groupRunId: 'test-run',
      groupRelation: 'group-root',
    });
    const retest = writer('retest', {
      mode: 'fork',
      groupRunId: 'test-run',
      groupRelation: 'fork',
    });
    await coldStore.write('messages', 't-test', snapshot(ledger([opener])));
    await coldStore.write(
      'messages',
      't-retest',
      snapshot(
        ledger([retest], {
          threadKey: 'messages',
          threadId: 't-test',
          forkedAt: 'f',
          byExecution: retest.execution,
        }),
      ),
    );
    const hit = (
      execution: ThreadLineageWriter,
      threadId: string,
    ): RunIndexHit => ({
      execution: execution.execution,
      workflowType: 'Agent',
      agentName: 'agent',
      groupRunId: 'test-run',
      thread: { threadKey: 'messages', threadId },
      threadMode: execution.mode,
      status: 'COMPLETED',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const index = fakeIndex([hit(opener, 't-test'), hit(retest, 't-retest')]);
    const locator = createRunGroupLocator({ coldStore, index });

    for (const threadId of ['t-retest', 't-test']) {
      const located = await locator.locate({ threadId });
      if (!located.found) throw new Error(`${threadId} not located`);
      expect(located.group.root.threadId).toBe('t-test');
      expect(located.group.groupRunId).toBe('test-run');
      expect(
        located.group.members.map(({ threadId: memberThreadId, role }) => ({
          threadId: memberThreadId,
          role,
        })),
      ).toEqual([
        { threadId: 't-test', role: 'root' },
        { threadId: 't-retest', role: 'fork' },
      ]);
    }
  });

  it('finds the opener of a group by its run id, not among the members it gathers', async () => {
    const coldStore = createMemoryColdStore();
    const retest = writer('retest', {
      mode: 'fork',
      groupRunId: 'test-run',
      groupRelation: 'fork',
    });
    await coldStore.write(
      'messages',
      't-test',
      snapshot(ledger([writer('test', { groupRunId: 'test-run' })])),
    );
    await coldStore.write('messages', 't-retest', snapshot(ledger([retest])));
    const index = fakeIndex([
      {
        execution: { workflowId: 'test', runId: 'test-run' },
        workflowType: 'Agent',
        agentName: 'agent',
        groupRunId: 'test-run',
        thread: { threadKey: 'messages', threadId: 't-test' },
        threadMode: 'new',
        status: 'COMPLETED',
        startedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    const located = await createRunGroupLocator({
      coldStore,
      index,
      maxNodes: 1,
    }).locate({ threadId: 't-retest' });
    expect(located.found && located.group.root.threadId).toBe('t-test');
    expect(index.queries).toContainEqual({
      groupRunId: 'test-run',
      runId: 'test-run',
      limit: 1,
    });
  });

  it('locates a group by its run id, starting from the thread of the execution that opened it', async () => {
    const coldStore = createMemoryColdStore();
    const opener = writer('test', {
      groupRunId: 'test-run',
      groupRelation: 'group-root',
    });
    const retest = writer('retest', {
      mode: 'fork',
      groupRunId: 'test-run',
      groupRelation: 'fork',
    });
    await coldStore.write('messages', 't-test', snapshot(ledger([opener])));
    await coldStore.write('messages', 't-retest', snapshot(ledger([retest])));
    const hit = (
      execution: ThreadLineageWriter,
      threadId: string,
    ): RunIndexHit => ({
      execution: execution.execution,
      workflowType: 'Agent',
      agentName: 'agent',
      groupRunId: 'test-run',
      thread: { threadKey: 'messages', threadId },
      threadMode: execution.mode,
      status: 'COMPLETED',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const locator = createRunGroupLocator({
      coldStore,
      index: fakeIndex([hit(opener, 't-test'), hit(retest, 't-retest')]),
    });

    const located = await locator.locate({ groupRunId: 'test-run' });
    if (!located.found) throw new Error('not located');
    expect(located.group.root.threadId).toBe('t-test');
    expect(located.group.groupRunId).toBe('test-run');
    expect(located.group.members.map(({ threadId }) => threadId)).toEqual([
      't-test',
      't-retest',
    ]);

    expect(await locator.locate({ groupRunId: 'unknown-run' })).toMatchObject({
      found: false,
      reason: 'execution_unknown',
    });
  });

  it('finds a running member of the group through its search criterion', async () => {
    const coldStore = createMemoryColdStore();
    const opener = writer('test', {
      groupRunId: 'test-run',
      groupRelation: 'group-root',
    });
    await coldStore.write('messages', 't-test', snapshot(ledger([opener])));
    await coldStore.write(
      'messages',
      't-follow-up',
      snapshot(
        ledger([
          writer('follow-up', {
            mode: 'fork',
            groupRunId: 'test-run',
            groupRelation: 'fork',
          }),
        ]),
      ),
    );
    const client = fakeClient({
      children: {},
      threads: {
        test: [{ threadId: 't-test' }],
        'follow-up': [{ threadId: 't-follow-up' }],
      },
      groups: {
        'test-run': [{ workflowId: 'test' }, { workflowId: 'follow-up' }],
      },
    });
    const locator = createRunGroupLocator({
      coldStore,
      client,
      groupSearchAttribute: 'grp',
    });

    const located = await locator.locate({ threadId: 't-follow-up' });
    if (!located.found) throw new Error('not located');
    expect(located.group.root.threadId).toBe('t-test');
    const followUp = located.group.nodes.find(
      (node) => node.execution.workflowId === 'follow-up',
    );
    expect(followUp).toMatchObject({
      executionStatus: 'RUNNING',
      member: { threadId: 't-follow-up' },
    });
    expect(followUp?.evidence).toContain('visibility');
  });

  it('uses the run index for an execution’s thread and its children without Temporal, and reports retention', async () => {
    const coldStore = createMemoryColdStore();
    await coldStore.write('messages', 't-root', snapshot(ledger(rootWriters)));
    await coldStore.write(
      'messages',
      't-child',
      snapshot(
        ledger([
          writer('worker-1', {
            parent: { workflowId: 'conv', runId: 'conv-run' },
          }),
        ]),
      ),
    );
    const hit = (
      workflowId: string,
      threadId: string,
      parentWorkflowId?: string,
    ): RunIndexHit => ({
      execution: { workflowId, runId: `${workflowId}-run` },
      workflowType: 'Agent',
      thread: { threadKey: 'messages', threadId },
      agentName: 'agent',
      ...(parentWorkflowId && {
        parent: {
          workflowId: parentWorkflowId,
          runId: `${parentWorkflowId}-run`,
        },
      }),
      threadMode: 'new',
      status: 'COMPLETED',
      startedAt: '2026-01-01T00:00:00.000Z',
      analysis: { analysisStatus: 'complete', analysedAt: 'now', findings: 0 },
    });
    const index = fakeIndex([
      hit('conv', 't-root'),
      hit('worker-1', 't-child', 'conv'),
    ]);
    const locator = createRunGroupLocator({ coldStore, index });

    const located = await locator.locate({ execution: { workflowId: 'conv' } });
    expect(located.found).toBe(true);
    if (!located.found) return;
    expect(located.group.members.map((m) => m.threadId)).toEqual([
      't-root',
      't-child',
    ]);
    expect(
      located.group.nodes.find((n) => n.execution.workflowId === 'worker-1'),
    ).toMatchObject({
      evidence: ['index', 'ledger'],
      parent: { workflowId: 'conv' },
    });
    // The root thread's earlier run keeps its recorded analysis.
    expect(located.group.nodes[0]).toMatchObject({
      execution: { workflowId: 'conv', runId: 'conv-run' },
      evidence: ['ledger', 'index'],
      analysis: { analysisStatus: 'complete' },
    });

    const gone = createRunGroupLocator({
      coldStore,
      client: fakeClient({ children: {}, threads: {}, gone: ['conv'] }),
    });
    const aged = await gone.locate({ threadId: 't-root' });
    expect(aged.found && aged.group.coverage.temporal).toBe('past_retention');
    expect(aged.found && aged.group.coverage.unresolvedExecutions).toEqual([
      { workflowId: 'conv', runId: 'conv-run' },
      { workflowId: 'conv', runId: 'conv-run-2' },
    ]);

    // Past retention, the index stands in for visibility.
    const recorded = createRunGroupLocator({
      coldStore,
      index,
      client: fakeClient({ children: {}, threads: {}, gone: ['conv'] }),
    });
    const recovered = await recorded.locate({ threadId: 't-root' });
    expect(recovered.found).toBe(true);
    if (!recovered.found) return;
    expect(recovered.group.coverage).toMatchObject({
      temporal: 'past_retention',
      unresolvedExecutions: [],
    });
    expect(
      recovered.group.nodes.find((n) => n.execution.workflowId === 'worker-1'),
    ).toMatchObject({
      evidence: ['index', 'ledger'],
      workflowType: 'Agent',
      status: 'COMPLETED',
      analysis: { analysisStatus: 'complete', analysedAt: 'now', findings: 0 },
      member: { threadKey: 'messages', threadId: 't-child' },
    });

    // A later execution's live children still come from visibility.
    const resumed = createRunGroupLocator({
      coldStore,
      index,
      client: fakeClient({
        children: { conv: [{ workflowId: 'live-1' }] },
        threads: {},
        gone: ['conv'],
      }),
    });
    const both = await resumed.locate({ threadId: 't-root' });
    expect(
      both.found && both.group.nodes.map((n) => n.execution.workflowId),
    ).toEqual(expect.arrayContaining(['live-1', 'worker-1']));

    // A child can expire before its retained parent; the index still has it.
    const retained = await createRunGroupLocator({
      coldStore,
      index,
      client: fakeClient({ children: {}, threads: {} }),
    }).locate({ threadId: 't-root' });
    expect(retained.found && retained.group.coverage.temporal).toBe('used');
    expect(
      retained.found &&
        retained.group.nodes.find((n) => n.execution.workflowId === 'worker-1'),
    ).toMatchObject({ evidence: ['index', 'ledger'] });
  });

  it('leaves an execution unresolved when neither visibility nor the index answered', async () => {
    const coldStore = createMemoryColdStore();
    await coldStore.write('messages', 't-root', snapshot(ledger(rootWriters)));
    const base = fakeClient({ children: {}, threads: {} });
    const client = {
      ...base,
      workflow: {
        ...base.workflow,
        list: () => {
          throw new Error('visibility down');
        },
      },
    } as unknown as Client;
    const index: RunIndex = {
      read: async () => null,
      search: async () => {
        throw new Error('database down');
      },
    };

    const located = await createRunGroupLocator({
      coldStore,
      client,
      index,
    }).locate({ threadId: 't-root' });

    expect(located.found).toBe(true);
    if (!located.found) return;
    expect(located.group.coverage.unresolvedExecutions).toEqual([
      { workflowId: 'conv', runId: 'conv-run' },
      { workflowId: 'conv', runId: 'conv-run-2' },
    ]);
    expect(located.group.coverage.notes).toEqual(
      expect.arrayContaining([
        expect.stringContaining('visibility down'),
        expect.stringContaining('run index not searched: database down'),
      ]),
    );
  });

  it('stops at the node budget and says which executions were not walked', async () => {
    const coldStore = createMemoryColdStore();
    await coldStore.write(
      'messages',
      't-root',
      snapshot(ledger([writer('conv')])),
    );
    const children = Array.from({ length: 6 }, (_, index) => ({
      workflowId: `child-${index}`,
    }));
    const client = fakeClient({ children: { conv: children }, threads: {} });
    const located = await createRunGroupLocator({
      coldStore,
      client,
      maxNodes: 4,
    }).locate({ threadId: 't-root' });
    expect(located.found).toBe(true);
    if (!located.found) return;
    expect(located.group.nodes).toHaveLength(4);
    expect(located.group.coverage.notes).toEqual(
      expect.arrayContaining([
        'children of conv cut at 5',
        'tree cut at 4 executions',
      ]),
    );
    expect(located.group.coverage.unresolvedExecutions).toContainEqual({
      workflowId: 'conv',
      runId: 'conv-run',
    });
  });

  it('does not spend the node budget on children a ledger already named', async () => {
    const coldStore = createMemoryColdStore();
    await coldStore.write(
      'messages',
      't-root',
      snapshot(ledger([writer('conv')])),
    );
    // Two children continued the root thread and are on its ledger already.
    for (const known of ['known-1', 'known-2']) {
      await coldStore.write(
        'messages',
        `t-${known}`,
        snapshot(
          ledger([
            writer(known, {
              parent: { workflowId: 'conv', runId: 'conv-run' },
            }),
          ]),
        ),
      );
    }
    const client = fakeClient({
      children: {
        conv: [
          { workflowId: 'known-1' },
          { workflowId: 'known-2' },
          { workflowId: 'unseen' },
        ],
      },
      threads: {
        'known-1': [{ threadId: 't-known-1' }],
        'known-2': [{ threadId: 't-known-2' }],
        unseen: [],
      },
    });
    const located = await createRunGroupLocator({
      coldStore,
      client,
      maxNodes: 4,
    }).locate({ threadId: 't-root' });
    expect(located.found).toBe(true);
    if (!located.found) return;
    expect(
      located.group.nodes.map((node) => node.execution.workflowId),
    ).toEqual(['conv', 'known-1', 'known-2', 'unseen']);
    expect(located.group.coverage.notes).not.toContainEqual(
      expect.stringContaining('tree cut'),
    );
    expect(located.group.coverage.notes).toContainEqual(
      expect.stringContaining('node budget of 4 spent'),
    );
  });

  it('refuses an execution it has no way to look up', async () => {
    const locator = createRunGroupLocator({
      coldStore: createMemoryColdStore(),
    });
    expect(
      await locator.locate({ execution: { workflowId: 'x', runId: 'y' } }),
    ).toMatchObject({ found: false, reason: 'needs_temporal' });
  });

  /**
   * A root with twelve workers, each with one checker, where every Temporal and
   * thread read takes 5 ms and the reads in flight at once are counted.
   */
  async function slowWideTree() {
    const coldStore = createMemoryColdStore();
    await coldStore.write(
      'messages',
      't-root',
      snapshot(ledger([writer('conv')])),
    );
    const workers = Array.from({ length: 12 }, (_, index) => `worker-${index}`);
    const checkers = workers.map((worker) => `${worker}-checker`);
    for (const id of [...workers, ...checkers]) {
      await coldStore.write('messages', `t-${id}`, snapshot());
    }
    const fast = fakeClient({
      children: {
        conv: workers.map((workflowId) => ({ workflowId })),
        ...Object.fromEntries(
          workers.map((worker) => [
            worker,
            [{ workflowId: `${worker}-checker` }],
          ]),
        ),
      },
      threads: Object.fromEntries(
        [...workers, ...checkers].map((id) => [id, [{ threadId: `t-${id}` }]]),
      ),
    });
    const reads = { started: 0, inFlight: 0, peak: 0 };
    const slow = async <T>(read: () => Promise<T>): Promise<T> => {
      reads.started++;
      reads.inFlight++;
      reads.peak = Math.max(reads.peak, reads.inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      try {
        return await read();
      } finally {
        reads.inFlight--;
      }
    };
    const client = {
      ...fast,
      workflow: {
        list: (options: { query: string }) =>
          (async function* () {
            const listed = await slow(async () => {
              const children: WorkflowExecutionInfo[] = [];
              for await (const child of fast.workflow.list(options)) {
                children.push(child);
              }
              return children;
            });
            yield* listed;
          })(),
        getHandle: (workflowId: string, runId?: string) => {
          const handle = fast.workflow.getHandle(workflowId, runId);
          return {
            describe: () => slow(() => handle.describe()),
            fetchHistory: () => slow(() => handle.fetchHistory()),
          };
        },
      },
    } as unknown as Client;
    const slowStore = {
      read: (threadKey: string, threadId: string) =>
        slow(() => coldStore.read(threadKey, threadId)),
    };
    return { workers, checkers, client, coldStore: slowStore, reads };
  }

  it('reads a wide tree concurrently and walks it in breadth-first order', async () => {
    const { workers, checkers, client, coldStore, reads } =
      await slowWideTree();

    const located = await createRunGroupLocator({ coldStore, client }).locate({
      threadId: 't-root',
    });

    expect(located.found).toBe(true);
    if (!located.found) return;
    const { group } = located;
    expect(group.nodes.map((node) => node.execution.workflowId)).toEqual([
      'conv',
      ...workers,
      ...checkers,
    ]);
    expect(group.members.map((member) => member.threadId)).toEqual([
      't-root',
      ...workers.map((id) => `t-${id}`),
      ...checkers.map((id) => `t-${id}`),
    ]);
    expect(
      group.nodes
        .filter((node) => node.parent)
        .map((node) => [node.execution.workflowId, node.parent?.workflowId]),
    ).toEqual([
      ...workers.map((worker) => [worker, 'conv']),
      ...checkers.map((checker, index) => [checker, workers[index]]),
    ]);
    expect(group.coverage).toMatchObject({
      temporal: 'used',
      unresolvedExecutions: [],
    });
    expect(reads.peak).toBeGreaterThan(1);
  });

  it('spends the node budget in walk order when reads overlap', async () => {
    const { workers, client, coldStore } = await slowWideTree();

    const located = await createRunGroupLocator({
      coldStore,
      client,
      maxNodes: 8,
    }).locate({ threadId: 't-root' });

    expect(located.found).toBe(true);
    if (!located.found) return;
    const { group } = located;
    expect(group.nodes.map((node) => node.execution.workflowId)).toEqual([
      'conv',
      ...workers.slice(0, 7),
    ]);
    expect(group.coverage.notes).toEqual([
      'children of conv cut at 9',
      ...workers
        .slice(0, 7)
        .map(
          (worker) =>
            `thread t-${worker} carries no lineage ledger (written before ledgers): its writers are not on record`,
        ),
      'tree cut at 8 executions',
      'node budget of 8 spent; children of 7 execution(s) not looked for',
    ]);
    expect(group.coverage.unresolvedExecutions).toEqual([
      { workflowId: 'conv', runId: 'conv-run' },
      { workflowId: 'conv', runId: 'conv-run' },
      ...workers
        .slice(0, 7)
        .map((worker) => ({ workflowId: worker, runId: `${worker}-run` })),
    ]);
  });

  it('starts none of the reads still waiting once the walk has failed', async () => {
    const { client, coldStore, reads } = await slowWideTree();
    const failing = {
      read: async (threadKey: string, threadId: string) => {
        const read = await coldStore.read(threadKey, threadId);
        if (threadId === 't-worker-0') throw new Error('archive down');
        return read;
      },
    };

    await expect(
      createRunGroupLocator({ coldStore: failing, client }).locate({
        threadId: 't-root',
      }),
    ).rejects.toThrow('archive down');
    const startedByTheEnd = reads.started;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(reads.started).toBe(startedByTheEnd);
  });

  it('serves a cached group until it ages out', async () => {
    const coldStore = createMemoryColdStore();
    await coldStore.write('messages', 't-root', snapshot(ledger(rootWriters)));
    let now = 0;
    const cache = createMemoryRunGroupCache({ maxAgeMs: 10, now: () => now });
    const locator = createRunGroupLocator({ coldStore, cache });
    const first = await locator.locate({ threadId: 't-root' });
    const again = await locator.locate({ threadId: 't-root' });
    expect(first.found && again.found && again.group).toBe(
      first.found && first.group,
    );
    now = 11;
    const later = await locator.locate({ threadId: 't-root' });
    expect(later.found && later.group).not.toBe(first.found && first.group);
  });
});

describe('memberAssistantMessageIds', () => {
  it('spans the first and last recorded ids', () => {
    expect(
      memberAssistantMessageIds([
        writer('a', { assistantMessageIds: { first: 'm1', last: 'm2' } }),
        writer('b'),
        writer('c', { assistantMessageIds: { first: 'm5', last: 'm6' } }),
      ]),
    ).toEqual({ first: 'm1', last: 'm6' });
    expect(memberAssistantMessageIds([writer('b')])).toBeUndefined();
  });
});
