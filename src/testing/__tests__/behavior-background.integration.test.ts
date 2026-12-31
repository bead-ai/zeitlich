import {
  queryActionLog,
  queryAgentState,
  waitForAgentState,
} from '../index.ts';
import {
  child,
  item,
  launchId,
  required,
  task,
  update,
  useBehaviorFixture,
} from './behavior-fixture.ts';
import type {
  BehaviorResult,
  BehaviorState,
} from './fixtures/behavior-workflows.ts';

import { ApplicationFailure } from '@temporalio/common';
import { describe, expect, it, vi } from 'vitest';

const {
  threads,
  sandboxes,
  model,
  childModel,
  gate,
  start,
  run,
  toolResults,
  notifications,
  replay,
  workflowClient,
  setChildResponder,
} = useBehaviorFixture();

describe('background subagent coordination', () => {
  it('merges concurrent child findings in settlement order without duplicating their inherited state', async () => {
    const fast = gate();
    const slow = gate();
    setChildResponder(async ({ transcript, state }) => {
      const id = JSON.stringify(transcript).includes('"text":"slow"')
        ? 'slow'
        : 'fast';
      if (state?.items.some((entry) => entry.id === id))
        return { text: 'done' };
      await (id === 'slow' ? slow : fast).promise;
      return { toolCalls: [{ name: 'Add', args: item(id) }] };
    });
    model.enqueue(
      { toolCalls: [update('root')] },
      { toolCalls: [child('slow', true), child('fast', true)] },
      { toolCalls: [{ name: 'SubagentWait', args: {} }] },
      { text: 'done' },
    );
    const handle = await start({ background: true });
    await vi.waitFor(() => expect(model.calls).toHaveLength(3), {
      timeout: 20_000,
    });
    fast.release();
    const intermediate = await waitForAgentState<BehaviorState>(
      handle,
      (state) => state.items.some((entry) => entry.id === 'fast'),
    );
    expect(intermediate.items).toEqual([item('root'), item('fast')]);
    expect(intermediate.notes).toEqual(['root', 'fast']);
    slow.release();
    const result = (await handle.result()) as BehaviorResult;
    expect(await queryAgentState<BehaviorState>(handle)).toMatchObject({
      items: [item('root'), item('fast'), item('slow')],
      notes: ['root', 'fast', 'slow'],
      decisions: ['root', 'child:fast', 'child:slow'],
      marker: 'derived-child:slow',
    });
    expect(result.childResults.map((data) => data.inheritedItems)).toEqual([
      [item('root')],
      [item('root')],
    ]);
  });

  it('keeps a launched child alive across rewind and defers its notification until a fresh committed turn', async () => {
    const blockedChild = gate();
    const rewindAllowed = gate();
    let secondCallEntered = false;
    const delivered: number[] = [];
    childModel.enqueue(
      async () => {
        await blockedChild.promise;
        return { toolCalls: [{ name: 'Add', args: item('survived') }] };
      },
      { text: 'done' },
    );
    model.enqueue(
      { toolCalls: [child('survived', true)] },
      async () => {
        secondCallEntered = true;
        await rewindAllowed.promise;
        return { toolCalls: [{ name: 'Rewind', args: {} }] };
      },
      ({ transcript }) => {
        delivered.push(
          transcript.filter(
            (entry) =>
              entry.kind === 'human' &&
              JSON.stringify(entry.content).includes('<subagent-notification'),
          ).length,
        );
        return { toolCalls: [update('committed')] };
      },
      ({ transcript }) => {
        delivered.push(
          transcript.filter(
            (entry) =>
              entry.kind === 'human' &&
              JSON.stringify(entry.content).includes('<subagent-notification'),
          ).length,
        );
        return { text: 'done' };
      },
    );
    const handle = await start({ background: true });
    await vi.waitFor(() => expect(secondCallEntered).toBe(true), {
      timeout: 20_000,
    });
    blockedChild.release();
    await waitForAgentState<BehaviorState>(
      handle,
      (state) => state.marker === 'derived-child:survived',
    );
    rewindAllowed.release();
    const result = (await handle.result()) as BehaviorResult;
    expect(delivered).toEqual([0, 1]);
    expect(model.calls[1]?.config.assistantMessageId).toBe(
      model.calls[2]?.config.assistantMessageId,
    );
    expect(result.childResults).toHaveLength(1);
    expect((await queryAgentState<BehaviorState>(handle)).items).toEqual([
      item('survived'),
      item('committed'),
    ]);
    expect(notifications(result.threadId)).toHaveLength(1);
    expect(sandboxes.live()).toEqual([]);
    await replay(handle);
  });

  it('cancels outstanding children on parent failure while preserving previously committed state', async () => {
    const blockedChild = gate();
    const failAllowed = gate();
    let childEntered = false;
    childModel.enqueue(async () => {
      childEntered = true;
      await blockedChild.promise;
      return { text: 'done' };
    });
    model.enqueue(
      { toolCalls: [update('saved')] },
      { toolCalls: [child('interrupted', true)] },
      async () => {
        await failAllowed.promise;
        throw ApplicationFailure.nonRetryable(
          'parent model failed',
          'testing.parent_failed',
        );
      },
    );
    const handle = await start({ background: true });
    await vi.waitFor(() => expect(childEntered).toBe(true), {
      timeout: 20_000,
    });
    const threadId = required(model.calls[0]).config.threadId;
    const taskId = required(launchId(threads.transcript(threadId).entries));
    failAllowed.release();
    await expect(handle.result()).rejects.toThrow();
    blockedChild.release();
    expect((await handle.describe()).status.name).toBe('FAILED');
    expect(await queryAgentState<BehaviorState>(handle)).toMatchObject({
      status: 'FAILED',
      items: [item('saved')],
      decisions: ['saved'],
    });
    expect(threads.persistedState(threadId)?.custom).toMatchObject({
      items: [item('saved')],
      decisions: ['saved'],
    });
    await vi.waitFor(
      async () =>
        expect(
          (await workflowClient().getHandle(taskId).describe()).status.name,
        ).toBe('CANCELLED'),
      { timeout: 20_000 },
    );
    await vi.waitFor(() => expect(sandboxes.live()).toEqual([]), {
      timeout: 20_000,
    });
  });

  it('returns a task id while the child runs, then applies its state and usage once on settlement', async () => {
    const blocked = gate();
    childModel.enqueue(
      async () => {
        await blocked.promise;
        return {
          toolCalls: [{ name: 'Add', args: item('background') }],
          usage: {
            inputTokens: 3,
            outputTokens: 4,
            cachedWriteTokens: 5,
            cachedReadTokens: 6,
            reasonTokens: 7,
          },
        };
      },
      { text: 'done' },
    );
    model.enqueue(
      {
        toolCalls: [child('work', true)],
        usage: { inputTokens: 1, outputTokens: 2 },
      },
      { toolCalls: [{ name: 'SubagentWait', args: {} }] },
      { text: 'done' },
    );
    const handle = await start({ background: true });
    await vi.waitFor(() => expect(model.calls).toHaveLength(2), {
      timeout: 20_000,
    });
    const state = await queryAgentState<BehaviorState>(handle);
    const taskId = launchId(
      threads.transcript(required(model.calls[0]).config.threadId).entries,
    );
    expect(taskId).toBeDefined();
    expect(
      (await workflowClient().getHandle(required(taskId)).describe()).status
        .name,
    ).toBe('RUNNING');
    expect(state.items).toEqual([]);
    blocked.release();
    const result = (await handle.result()) as BehaviorResult;
    expect(result.events).toContain('child:success:1:true');
    expect(await queryAgentState<BehaviorState>(handle)).toMatchObject({
      items: [item('background')],
      notes: ['background'],
      decisions: ['child:work'],
    });
    expect(result.usage).toMatchObject({
      totalInputTokens: 4,
      totalOutputTokens: 6,
      totalCachedWriteTokens: 5,
      totalCachedReadTokens: 6,
      totalReasonTokens: 7,
      turns: 3,
    });
    expect(notifications(result.threadId)).toEqual([]);
    expect(sandboxes.live()).toEqual([]);
  });

  it('waits after a no-tool response, delivers a notification, and gives the model another turn', async () => {
    const blocked = gate();
    childModel.enqueue(
      async () => {
        await blocked.promise;
        return { toolCalls: [{ name: 'Add', args: item('late') }] };
      },
      { text: 'done' },
    );
    model.enqueue(
      { toolCalls: [child('late', true)] },
      { text: 'I am waiting.' },
      { text: 'I used the result.' },
    );
    const handle = await start({ background: true });
    await vi.waitFor(() => expect(model.calls).toHaveLength(2), {
      timeout: 20_000,
    });
    expect((await handle.describe()).status.name).toBe('RUNNING');
    blocked.release();
    const result = (await handle.result()) as BehaviorResult;
    expect(model.calls).toHaveLength(3);
    expect(result.finalMessage?.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: 'I used the result.' }),
      ]),
    );
    expect(notifications(result.threadId)).toHaveLength(1);
    expect(model.calls[2]?.state?.items).toEqual([item('late')]);
  });

  it('returns an already-notified result for an explicit id and skips it for an id-less wait', async () => {
    const blocked = gate();
    childModel.enqueue(async () => {
      await blocked.promise;
      return { text: 'child done' };
    });
    model.enqueue(
      { toolCalls: [child('reported', true)] },
      { text: 'waiting' },
      ({ transcript }) => ({
        toolCalls: [
          { name: 'SubagentWait', args: { taskIds: [launchId(transcript)] } },
        ],
      }),
      { toolCalls: [{ name: 'SubagentWait', args: {} }] },
      { text: 'done' },
    );
    const handle = await start({ background: true });
    await vi.waitFor(() => expect(model.calls).toHaveLength(2), {
      timeout: 20_000,
    });
    blocked.release();
    const result = (await handle.result()) as BehaviorResult;
    const waits = toolResults(result.threadId, 'SubagentWait');
    expect(String(waits[0]?.content)).toContain('child reported');
    expect(String(waits[0]?.content)).toMatch(/already|previously/i);
    expect(waits[1]?.content).toBe('No background subagents are pending.');
    expect(notifications(result.threadId)).toHaveLength(1);
    expect((await queryAgentState<BehaviorState>(handle)).decisions).toEqual([
      'child:reported',
    ]);
  });

  it('reports unknown wait ids alongside completed sibling results', async () => {
    const blocked = gate();
    childModel.enqueue(async () => {
      await blocked.promise;
      return { text: 'done' };
    });
    model.enqueue(
      { toolCalls: [child('known', true)] },
      ({ transcript }) => ({
        toolCalls: [
          {
            name: 'SubagentWait',
            args: { taskIds: [launchId(transcript), 'unknown-task'] },
          },
        ],
      }),
      { text: 'done' },
    );
    const handle = await start({ background: true });
    await vi.waitFor(() => expect(model.calls).toHaveLength(2), {
      timeout: 20_000,
    });
    blocked.release();
    const result = (await handle.result()) as BehaviorResult;
    const response = String(
      toolResults(result.threadId, 'SubagentWait')[0]?.content,
    );
    expect(response).toContain('unknown-task');
    expect(response).toContain('child known');
    expect(result.status).toBe('COMPLETED');
  });

  it('waits for all siblings and preserves successful state when another child fails', async () => {
    const blocked = gate();
    setChildResponder(async ({ transcript }) => {
      if (JSON.stringify(transcript).includes('"text":"bad"'))
        throw ApplicationFailure.nonRetryable(
          'bad child',
          'testing.child_failed',
        );
      await blocked.promise;
      return { text: 'good child' };
    });
    model.enqueue(
      { toolCalls: [child('good', true), child('bad', true)] },
      { toolCalls: [{ name: 'SubagentWait', args: {} }] },
      { text: 'done' },
    );
    const handle = await start({ background: true });
    await vi.waitFor(() => expect(model.calls).toHaveLength(2), {
      timeout: 20_000,
    });
    blocked.release();
    const result = (await handle.result()) as BehaviorResult;
    const response = String(
      toolResults(result.threadId, 'SubagentWait')[0]?.content,
    );
    // A failure may already have arrived as a notification before the wait.
    const deliveries =
      response + JSON.stringify(notifications(result.threadId));
    expect(deliveries).toContain('failed');
    expect(deliveries).toContain('child good');
    expect((await queryAgentState<BehaviorState>(handle)).decisions).toEqual([
      'child:good',
    ]);
    expect(result.childResults).toHaveLength(1);
    expect(sandboxes.live()).toEqual([]);
  });

  it.each([false, true])(
    'delivers partial results and a failed turn-limit outcome alongside a healthy sibling (background: %s)',
    async (background) => {
      setChildResponder(({ transcript, state }) =>
        JSON.stringify(transcript).includes('"text":"exhaust"')
          ? {
              toolCalls: [
                { name: 'Add', args: item('partial') },
                ...(state?.turns === 1 ? [task('partial child task')] : []),
              ],
              usage: { inputTokens: 2, outputTokens: 1 },
            }
          : { text: 'healthy sibling finished' },
      );
      model.enqueue(
        {
          toolCalls: [
            child('exhaust', background),
            child('healthy', background),
          ],
        },
        ...(background
          ? [{ toolCalls: [{ name: 'SubagentWait', args: {} }] }]
          : []),
        { text: 'I used the partial findings.' },
      );

      const { handle, result } = await run({
        background,
        childThread: 'fork',
      });
      expect(result.status).toBe('COMPLETED');
      expect(result.childResults).toHaveLength(2);
      expect((await queryAgentState<BehaviorState>(handle)).items).toEqual([
        item('partial'),
      ]);
      expect(result.usage).toMatchObject({
        // Both paths count the children's usage, but neither as the parent's
        // own: the scripted parent spent nothing itself.
        totalInputTokens: 20,
        totalOutputTokens: 10,
        ownByModel: { unknown: { inputTokens: 0, outputTokens: 0 } },
      });
      expect((await queryAgentState<BehaviorState>(handle)).tasks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ subject: 'partial child task' }),
        ]),
      );
      const deliveries = JSON.stringify(
        threads.transcript(result.threadId).entries,
      );
      expect(deliveries).toContain('max_turns');
      expect(deliveries).toContain('FAILED');
      expect(deliveries).toContain('Thread ID:');
      const log = await queryActionLog(handle);
      expect(log.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'subagent.end',
            status: 'failed',
            childStatus: 'FAILED',
            exitReason: 'max_turns',
          }),
          expect.objectContaining({
            kind: 'subagent.end',
            status: 'completed',
            childStatus: 'COMPLETED',
          }),
        ]),
      );
      expect(sandboxes.live()).toEqual([]);
    },
  );

  it.each(['max_turns', 'waiting_for_input'] as const)(
    'drains child state before persisting a %s exit',
    async (exitReason) => {
      const blocked = gate();
      childModel.enqueue(
        async () => {
          await blocked.promise;
          return { toolCalls: [{ name: 'Add', args: item('drained') }] };
        },
        { text: 'done' },
      );
      model.enqueue({
        toolCalls: [
          child('drained', true),
          ...(exitReason === 'waiting_for_input'
            ? [{ name: 'Pause', args: {} }]
            : []),
        ],
      });
      const handle = await start({
        background: true,
        maxTurns: exitReason === 'max_turns' ? 1 : 10,
      });
      await vi.waitFor(
        () =>
          expect(
            toolResults(
              required(model.calls[0]).config.threadId,
              'BehaviorChild',
            ),
          ).toHaveLength(1),
        { timeout: 20_000 },
      );
      expect((await handle.describe()).status.name).toBe('RUNNING');
      blocked.release();
      const result = (await handle.result()) as BehaviorResult;
      expect(result.exitReason).toBe(exitReason);
      expect(result.status).toBe(
        exitReason === 'max_turns' ? 'FAILED' : 'WAITING_FOR_INPUT',
      );
      expect(threads.persistedState(result.threadId)?.custom).toMatchObject({
        items: [item('drained')],
        notes: ['drained'],
        decisions: ['child:drained'],
      });
      expect(sandboxes.live()).toEqual([]);
      expect(model.calls).toHaveLength(1);
    },
  );

  it('rejects a background continuation of the parent thread without launching a child', async () => {
    model.enqueue(
      { toolCalls: [child('unsafe', true)] },
      { text: 'recovered' },
    );
    const { handle, result } = await run({
      background: true,
      childThread: 'continue',
    });
    expect(childModel.calls).toEqual([]);
    expect(result.childResults).toEqual([]);
    expect((await queryAgentState<BehaviorState>(handle)).decisions).toEqual(
      [],
    );
    expect(toolResults(result.threadId, 'BehaviorChild')[0]?.content).toContain(
      'failed BehaviorChild',
    );
  });

  it('cancels outstanding children and destroys parent and child sandboxes', async () => {
    const blocked = gate();
    let entered = false;
    childModel.enqueue(async () => {
      entered = true;
      await blocked.promise;
      return { text: 'done' };
    });
    model.enqueue(
      { toolCalls: [child('cancelled', true)] },
      { toolCalls: [{ name: 'SubagentWait', args: {} }] },
    );
    const handle = await start({ background: true });
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 20_000 });
    await vi.waitFor(() => expect(model.calls).toHaveLength(2), {
      timeout: 20_000,
    });
    const taskId = required(
      launchId(
        threads.transcript(required(model.calls[0]).config.threadId).entries,
      ),
    );
    await handle.cancel();
    await expect(handle.result()).rejects.toThrow();
    blocked.release();
    await vi.waitFor(
      async () =>
        expect(
          (await workflowClient().getHandle(taskId).describe()).status.name,
        ).toBe('CANCELLED'),
      { timeout: 20_000 },
    );
    expect((await handle.describe()).status.name).toBe('CANCELLED');
    expect(await queryAgentState<BehaviorState>(handle)).toMatchObject({
      status: 'CANCELLED',
      decisions: [],
    });
    expect(
      threads.persistedState(required(model.calls[0]).config.threadId)?.custom,
    ).toMatchObject({ decisions: [] });
    await vi.waitFor(() => expect(sandboxes.live()).toEqual([]), {
      timeout: 20_000,
    });
  });

  it('replays background settlement and relayed state without rerunning any activities', async () => {
    model.enqueue(
      { toolCalls: [child('replay', true)] },
      { toolCalls: [{ name: 'SubagentWait', args: {} }] },
      { text: 'done' },
    );
    childModel.enqueue(
      { toolCalls: [{ name: 'Add', args: item('replayed') }] },
      { text: 'done' },
    );
    const { handle } = await run({ background: true });
    const counts = [
      model.calls.length,
      childModel.calls.length,
      threads.log.length,
    ];
    await replay(handle);
    expect([
      model.calls.length,
      childModel.calls.length,
      threads.log.length,
    ]).toEqual(counts);
    expect((await queryAgentState<BehaviorState>(handle)).items).toEqual([
      item('replayed'),
    ]);
  });
});
