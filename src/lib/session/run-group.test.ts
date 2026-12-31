import { emptyLineage, upsertLineageWriter } from '../thread/lineage.ts';
import { publishRunGroup } from './run-group.ts';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const temporal = vi.hoisted(() => ({
  searchAttributes: {},
  upserts: [] as Record<string, unknown>[],
}));

vi.mock('@temporalio/workflow', () => ({
  upsertSearchAttributes: (attributes: Record<string, unknown>) => {
    temporal.upserts.push(attributes);
  },
  workflowInfo: () => ({
    workflowId: 'review',
    runId: 'review-run',
    parent: { workflowId: 'coordinator', runId: 'coordinator-run' },
    root: { workflowId: 'coordinator', runId: 'coordinator-run' },
    searchAttributes: temporal.searchAttributes,
  }),
}));

const firstRound = upsertLineageWriter(emptyLineage(), {
  execution: { workflowId: 'review-1', runId: 'review-1-run' },
  workflowType: 'Review',
  agentName: 'Review',
  groupRunId: 'review-1-run',
  groupRelation: 'group-root',
  mode: 'new',
  startedAt: '2026-11-12T09:00:00.000Z',
  sessions: 1,
});

const threadOps = {
  hydrateThread: Object.assign(
    vi.fn(async () => undefined),
    { executeWithOptions: vi.fn() },
  ),
  loadThreadState: Object.assign(
    vi.fn(async () => ({
      state: { tasks: [], custom: {}, lineage: firstRound },
      adapter: 'anthropic',
    })),
    { executeWithOptions: vi.fn() },
  ),
};

const publish = (thread?: Parameters<typeof publishRunGroup>[0]['thread']) =>
  publishRunGroup({
    thread,
    lineage: { group: 'new' },
    groupSearchAttribute: 'runGroup',
    threadOps,
    threadKey: 'org',
  });

describe('publishRunGroup', () => {
  beforeEach(() => {
    temporal.searchAttributes = {};
    temporal.upserts = [];
    vi.clearAllMocks();
  });

  it('publishes its own run as the group of a new thread', async () => {
    expect(await publish({ mode: 'new', threadId: 't-1' })).toBe('review-run');
    expect(temporal.upserts).toEqual([{ runGroup: ['review-run'] }]);
    expect(threadOps.loadThreadState).not.toHaveBeenCalled();
  });

  it("publishes the group a continued thread's ledger records", async () => {
    expect(await publish({ mode: 'continue', threadId: 't-1' })).toBe(
      'review-1-run',
    );
    expect(threadOps.hydrateThread).toHaveBeenCalledWith('t-1', 'org');
    expect(temporal.upserts).toEqual([{ runGroup: ['review-1-run'] }]);
  });

  it('keeps a group it inherited', async () => {
    temporal.searchAttributes = { runGroup: ['plan-run'] };
    expect(await publish({ mode: 'new', threadId: 't-1' })).toBe('plan-run');
    expect(temporal.upserts).toEqual([]);
  });
});
