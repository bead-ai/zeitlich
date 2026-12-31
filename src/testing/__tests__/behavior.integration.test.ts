import { THREAD_STATE_PAGE_CHARS } from '../../lib/thread/paged-state.ts';
import type { BaseAgentState } from '../../lib/types.ts';
import {
  queryActionLog,
  queryAgentState,
  type ScriptedTurn,
  waitForAgentState,
} from '../index.ts';
import {
  child,
  item,
  required,
  task,
  update,
  updateResult,
  useBehaviorFixture,
} from './behavior-fixture.ts';
import type { BehaviorState } from './fixtures/behavior-workflows.ts';

import { ApplicationFailure } from '@temporalio/common';
import { describe, expect, it, vi } from 'vitest';

const {
  threads,
  sandboxes,
  model,
  childModel,
  leafModel,
  virtualFs,
  updateItem,
  gate,
  start,
  run,
  toolResults,
  replay,
  setChildResponder,
} = useBehaviorFixture();

describe('state updates through a real session', () => {
  it('merges handler and registration updates once, before both success hooks and the next model turn', async () => {
    model.enqueue({ toolCalls: [update('a')] }, { text: 'done' });
    const { handle, result } = await run();
    const state = await queryAgentState<BehaviorState>(handle);
    expect(state).toMatchObject({
      items: [item('a')],
      notes: ['a'],
      decisions: ['a'],
      marker: 'registration:a',
    });
    expect(model.calls[1]?.state).toMatchObject({
      items: [item('a')],
      marker: 'registration:a',
    });
    expect(result.events).toEqual([
      'local-success:registration:a',
      'success:Update:registration:a',
    ]);
    expect(threads.persistedState(result.threadId)?.custom).toMatchObject({
      items: [item('a')],
      notes: ['a'],
      decisions: ['a'],
    });
  });

  it('keeps independent parallel updates and applies conflicting values in completion order', async () => {
    const slow = gate();
    updateItem.mockImplementation(async (args) => {
      if (args.id === 'slow') await slow.promise;
      return updateResult(args);
    });
    model.enqueue(
      { toolCalls: [update('slow'), update('fast')] },
      { text: 'done' },
    );
    const handle = await start();
    const intermediate = await waitForAgentState<BehaviorState>(
      handle,
      (state) => state.items.some((entry) => entry.id === 'fast'),
    );
    expect(intermediate.items).toEqual([item('fast')]);
    expect(intermediate.marker).toBe('registration:fast');
    slow.release();
    await handle.result();
    expect(await queryAgentState<BehaviorState>(handle)).toMatchObject({
      items: [item('fast'), item('slow')],
      notes: ['fast', 'slow'],
      decisions: ['fast', 'slow'],
      marker: 'registration:slow',
    });
  });

  it('does not execute skipped, unknown, invalid or incomplete calls or derive their state updates', async () => {
    model.enqueue(
      {
        toolCalls: [
          update('skip'),
          { name: 'Missing', args: {} },
          { name: 'Update', args: { id: 12, value: 'bad' } },
          { ...update('partial'), incomplete: true },
        ],
      },
      { text: 'recovered' },
    );
    const { handle, result } = await run();
    expect(updateItem).not.toHaveBeenCalled();
    expect(await queryAgentState<BehaviorState>(handle)).toMatchObject({
      items: [],
      notes: [],
      decisions: [],
      marker: null,
    });
    expect(result.events).not.toContain('local-success:null');
    expect(toolResults(result.threadId)).toHaveLength(4);
  });

  it('recovers from a thrown activity without committing its derivation or dropping a successful sibling', async () => {
    updateItem.mockImplementation(async (args) => {
      if (args.id === 'bad')
        throw ApplicationFailure.nonRetryable(
          'fixture refusal',
          'testing.refused',
        );
      return updateResult(args);
    });
    model.enqueue(
      { toolCalls: [update('bad'), update('good')] },
      { text: 'recovered' },
    );
    const { handle, result } = await run();
    expect(await queryAgentState<BehaviorState>(handle)).toMatchObject({
      items: [item('good')],
      notes: ['good'],
      decisions: ['good'],
    });
    expect(result.events).toContain('failure:Update');
    expect(toolResults(result.threadId).map((entry) => entry.content)).toEqual(
      expect.arrayContaining(['failed Update', 'updated good']),
    );
    expect(updateItem).toHaveBeenCalledTimes(2);
  });

  it('ignores handler and derived updates on rewind and retries with the same assistant id', async () => {
    model.enqueue(
      { toolCalls: [{ name: 'Rewind', args: {} }] },
      { toolCalls: [update('committed')] },
      { text: 'done' },
    );
    const { handle, result } = await run();
    expect(model.calls[0]?.config.assistantMessageId).toBe(
      model.calls[1]?.config.assistantMessageId,
    );
    expect(await queryAgentState<BehaviorState>(handle)).toMatchObject({
      items: [item('committed')],
      notes: ['committed'],
      decisions: ['committed'],
    });
    expect(
      JSON.stringify(threads.transcript(result.threadId).entries),
    ).not.toContain('Rewind');
    expect(result.events.some((event) => event.includes('Rewind'))).toBe(false);
  });

  it('wakes a state-change update when an in-flight tool commits a newer version', async () => {
    const blocked = gate();
    const finish = gate();
    updateItem.mockImplementation(async (args) => {
      await blocked.promise;
      return updateResult(args);
    });
    model.enqueue({ toolCalls: [update('wake')] }, async () => {
      await finish.promise;
      return { text: 'done' };
    });
    const handle = await start();
    await vi.waitFor(() => expect(updateItem).toHaveBeenCalledTimes(1), {
      timeout: 20_000,
    });
    const before = await queryAgentState<BehaviorState>(handle);
    const waiting = handle.executeUpdate('waitForAgentStateChange', {
      args: [before.version],
    });
    blocked.release();
    const changed = (await waiting) as BaseAgentState & BehaviorState;
    expect(changed.version).toBeGreaterThan(before.version);
    await waitForAgentState<BehaviorState>(
      handle,
      (state) => state.marker === 'registration:wake',
    );
    finish.release();
    await handle.result();
  });
});

describe('state across workflow runs', () => {
  it.each(['waiting_for_input', 'max_turns'] as const)(
    'continues a %s thread with its custom state, tasks and model route, but fresh runtime counters',
    async (exitReason) => {
      model.enqueue(
        {
          toolCalls: [update('inherited'), task('parent task')],
          modelRoute: 'fallback',
        },
        {
          toolCalls:
            exitReason === 'waiting_for_input'
              ? [{ name: 'Pause', args: {} }]
              : [{ name: 'Rewind', args: {} }],
        },
      );
      const first = await run({ maxTurns: 2 });
      expect(first.result.exitReason).toBe(exitReason);
      expect(first.result.status).toBe(
        exitReason === 'waiting_for_input' ? 'WAITING_FOR_INPUT' : 'FAILED',
      );
      model.enqueue(
        {
          toolCalls: [update('local')],
          usage: { inputTokens: 7, outputTokens: 2 },
        },
        { text: 'continued' },
      );
      const second = await run(
        {},
        { thread: { mode: 'continue', threadId: first.result.threadId } },
      );
      expect(second.result.threadId).toBe(first.result.threadId);
      expect(model.calls[2]?.state).toMatchObject({
        items: [item('inherited')],
        notes: ['inherited'],
        status: 'RUNNING',
      });
      expect(model.calls[2]?.config.modelRoute).toBe('fallback');
      expect(second.result).toMatchObject({
        inheritedItems: [item('inherited')],
        localItems: [item('local')],
        inheritedNotes: ['inherited'],
        localNotes: ['local'],
        usage: { turns: 2, totalInputTokens: 7, totalOutputTokens: 2 },
      });
      const state = await queryAgentState<BehaviorState>(second.handle);
      expect(state.items).toEqual([item('inherited'), item('local')]);
      expect(state.tasks.map((entry) => entry.subject)).toEqual([
        'parent task',
      ]);
      expect(
        threads
          .transcript(second.result.threadId)
          .entries.filter((entry) => entry.kind === 'system'),
      ).toHaveLength(1);
    },
  );

  it('forks state and tasks without folding restored data twice or modifying the source thread', async () => {
    model.enqueue(
      { toolCalls: [update('source'), task('source task')] },
      { text: 'source done' },
    );
    const first = await run();
    const source = threads.transcript(first.result.threadId);
    model.enqueue({ toolCalls: [update('fork')] }, { text: 'fork done' });
    const second = await run(
      {},
      { thread: { mode: 'fork', threadId: first.result.threadId } },
    );
    expect(second.result.threadId).not.toBe(first.result.threadId);
    expect(second.result).toMatchObject({
      inheritedItems: [item('source')],
      localItems: [item('fork')],
      inheritedNotes: ['source'],
      localNotes: ['fork'],
    });
    expect(await queryAgentState<BehaviorState>(second.handle)).toMatchObject({
      items: [item('source'), item('fork')],
      notes: ['source', 'fork'],
    });
    expect(threads.transcript(first.result.threadId)).toEqual(source);
    expect(threads.transcript(second.result.threadId).forkedFrom).toBe(
      first.result.threadId,
    );
  });

  it('forks a state larger than one payload page in full', async () => {
    const large = 'x'.repeat(THREAD_STATE_PAGE_CHARS * 2);
    model.enqueue(
      { toolCalls: [update('source', large)] },
      { text: 'source done' },
    );
    const first = await run();
    model.enqueue({ toolCalls: [update('fork')] }, { text: 'fork done' });
    const second = await run(
      {},
      { thread: { mode: 'fork', threadId: first.result.threadId } },
    );
    expect(second.result).toMatchObject({
      inheritedItems: [item('source', large)],
      localItems: [item('fork')],
    });
    await replay(second.handle);
  });

  it('keeps an inherited item out of the local slice even when this run replaces it', async () => {
    model.enqueue({ toolCalls: [update('same', 'old')] }, { text: 'done' });
    const first = await run();
    model.enqueue(
      { toolCalls: [update('same', 'new'), update('new')] },
      { text: 'done' },
    );
    const second = await run(
      {},
      { thread: { mode: 'fork', threadId: first.result.threadId } },
    );
    expect(second.result.inheritedItems).toEqual([item('same', 'old')]);
    expect(second.result.localItems).toEqual([item('new')]);
    expect((await queryAgentState<BehaviorState>(second.handle)).items).toEqual(
      [item('same', 'new'), item('new')],
    );
  });

  it('starts unrelated new sessions with empty custom state and tasks', async () => {
    model.enqueue(
      { toolCalls: [update('private'), task('private task')] },
      { text: 'done' },
      { text: 'new session' },
    );
    await run();
    const second = await run();
    expect(await queryAgentState<BehaviorState>(second.handle)).toMatchObject({
      items: [],
      notes: [],
      decisions: [],
      marker: null,
      tasks: [],
    });
    expect(second.result).toMatchObject({ inheritedItems: [], localItems: [] });
  });
});

describe('foreground and nested subagents', () => {
  it('forks the latest parent state, strips the unpaired assistant call, and merges only child-local findings', async () => {
    model.enqueue(
      { toolCalls: [update('parent'), task('parent task')] },
      { toolCalls: [child('research')] },
      { text: 'done' },
    );
    childModel.enqueue(
      { toolCalls: [{ name: 'Add', args: item('child') }, task('child task')] },
      { text: 'child done' },
    );
    const { handle, result } = await run();
    expect(childModel.calls[0]?.state).toMatchObject({
      items: [item('parent')],
      notes: ['parent'],
    });
    const childThread = threads.transcript(
      required(childModel.calls[0]).config.threadId,
    );
    const parentAssistantId = required(model.calls[1]).config
      .assistantMessageId;
    expect(
      childThread.entries.some((entry) => entry.id === parentAssistantId),
    ).toBe(false);
    expect(result.childResults).toEqual([
      expect.objectContaining({
        items: [item('child')],
        inheritedItems: [item('parent')],
        notes: ['child'],
        inheritedNotes: ['parent'],
        taskSubjects: ['parent task', 'child task'],
      }),
    ]);
    expect(await queryAgentState<BehaviorState>(handle)).toMatchObject({
      items: [item('parent'), item('child')],
      notes: ['parent', 'child'],
      decisions: ['parent', 'child:research'],
      marker: 'derived-child:research',
    });
    expect(
      (await queryAgentState<BehaviorState>(handle)).tasks.map(
        (entry) => entry.subject,
      ),
    ).toEqual(['parent task', 'child task']);
    expect(sandboxes.live()).toEqual([]);
  });

  it('carries state through two child levels and returns each new finding exactly once', async () => {
    model.enqueue(
      { toolCalls: [update('root')] },
      { toolCalls: [child('middle')] },
      { text: 'done' },
    );
    childModel.enqueue(
      { toolCalls: [{ name: 'Add', args: item('middle') }] },
      {
        toolCalls: [
          {
            name: 'BehaviorLeaf',
            args: { description: 'leaf', prompt: 'leaf' },
          },
        ],
      },
      { text: 'done' },
    );
    leafModel.enqueue(
      { toolCalls: [{ name: 'Add', args: item('leaf') }] },
      { text: 'done' },
    );
    const { handle, result } = await run();
    expect(await queryAgentState<BehaviorState>(handle)).toMatchObject({
      items: [item('root'), item('middle'), item('leaf')],
      notes: ['root', 'middle', 'leaf'],
    });
    expect(result.childResults[0]?.items).toEqual([
      item('middle'),
      item('leaf'),
    ]);
    expect(threads.threadIds()).toHaveLength(3);
    expect(sandboxes.live()).toEqual([]);
    await replay(handle);
  });

  it('recovers from a terminal child failure, skips success derivation, and completes the parent', async () => {
    model.enqueue(
      { toolCalls: [child('failing')] },
      { toolCalls: [update('recovery')] },
      { text: 'done' },
    );
    // An exhausted child model fails non-retryably through the real activity boundary.
    const { handle, result } = await run();
    expect(result.events).toContain('child:failure:1');
    expect(result.childResults).toEqual([]);
    expect(await queryAgentState<BehaviorState>(handle)).toMatchObject({
      items: [item('recovery')],
      decisions: ['recovery'],
      status: 'COMPLETED',
    });
    expect(toolResults(result.threadId, 'BehaviorChild')[0]?.content).toContain(
      'failed BehaviorChild',
    );
    expect(sandboxes.live()).toEqual([]);
  });

  it('relays child action-log entries with their own path and preserves them in the parent persisted slice', async () => {
    model.enqueue({ toolCalls: [child('logged')] }, { text: 'done' });
    childModel.enqueue(
      { toolCalls: [{ name: 'Add', args: item('logged') }] },
      { text: 'done' },
    );
    const { handle, result } = await run();
    const log = await queryActionLog(handle);
    const relayed = log.entries.filter(
      (entry) => entry.agent.name === 'BehaviorChild',
    );
    expect(relayed.map((entry) => entry.kind)).toEqual([
      'session.start',
      'tool.start',
      'tool.end',
      'session.end',
    ]);
    expect(
      relayed.every(
        (entry) =>
          entry.agent.path.length === 2 &&
          entry.agent.path[0] === handle.workflowId,
      ),
    ).toBe(true);
    expect(threads.persistedState(result.threadId)?.actionLog?.entries).toEqual(
      log.entries,
    );
  });
});

describe('file tree refresh after a background child', () => {
  // The child writes behind the resolver before it settles; the parent's
  // tree only learns of it through the refresh.
  const writeThen = (path: string, settle: () => ScriptedTurn) => {
    setChildResponder(async () => {
      await virtualFs.resolver.createFile(path, 'child output', {});
      return settle();
    });
  };

  it('refreshes when the child completes, not at launch, before the success hook', async () => {
    writeThen('/out/child.md', () => ({ text: 'written' }));
    model.enqueue(
      { toolCalls: [child('writer', true)] },
      { toolCalls: [{ name: 'SubagentWait', args: {} }] },
      { text: 'done' },
    );

    const { result } = await run({ background: true, refreshFileTree: true });

    expect(result.events).toContain('child:success-tree:/out/child.md');
    // Once at session start and once when the child completed.
    expect(virtualFs.resolveCalls).toHaveLength(2);
  });

  it('refreshes after a child that failed part-way, before the failure hook', async () => {
    writeThen('/out/partial.md', () => {
      throw ApplicationFailure.nonRetryable(
        'child failed after writing',
        'testing.child_failed',
      );
    });
    model.enqueue(
      { toolCalls: [child('writer', true)] },
      { toolCalls: [{ name: 'SubagentWait', args: {} }] },
      { text: 'done' },
    );

    const { result } = await run({ background: true, refreshFileTree: true });

    expect(result.events).toContain('child:failure-tree:/out/partial.md');
    expect(virtualFs.resolveCalls).toHaveLength(2);
  });
});
