import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

/** Query/update handlers by name, as the latest manager registered them. */
const { HANDLERS } = vi.hoisted(() => ({
  HANDLERS: new Map<string, (...args: never[]) => unknown>(),
}));

vi.mock('@temporalio/workflow', () => {
  return {
    condition: async (fn: () => boolean) => fn(),
    defineUpdate: (name: string) => ({ __type: 'update', name }),
    defineQuery: (name: string) => ({ __type: 'query', name }),
    setHandler: (
      def: { name: string },
      handler: (...args: never[]) => unknown,
    ) => {
      HANDLERS.set(def.name, handler);
    },
    log: {
      trace: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  };
});

/** Entries the fake stream was asked to publish, in order. */
const { STREAMED } = vi.hoisted(() => ({ STREAMED: [] as unknown[] }));

vi.mock('../stream/agent-stream.ts', () => ({
  createAgentStream: () => ({
    publishActionLog: (entry: unknown) => STREAMED.push(entry),
    publishThreadMessage: () => undefined,
    publishThreadRewind: () => undefined,
    stateForContinueAsNew: () => ({ log: [], base_offset: 0 }),
  }),
}));

import type { ActionLogEntry } from '../action-log/types.ts';
import type { WorkflowTask } from '../types.ts';
import {
  createAgentStateManager,
  registerNotStartedAgentState,
} from './manager.ts';

describe('createAgentStateManager', () => {
  // --- Default initial state ---

  it('initializes with default values when no initialState given', () => {
    const sm = createAgentStateManager({});

    expect(sm.getStatus()).toBe('RUNNING');
    expect(sm.getTurns()).toBe(0);
    expect(sm.getVersion()).toBe(0);
    expect(sm.isRunning()).toBe(true);
    expect(sm.isTerminal()).toBe(false);
    expect(sm.getSystemPrompt()).toBeUndefined();
    expect(sm.getTasks()).toEqual([]);
    expect(sm.getTotalUsage()).toEqual({
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCachedWriteTokens: 0,
      totalCachedWrite1hTokens: 0,
      totalCachedReadTokens: 0,
      totalReasonTokens: 0,
      turns: 0,
      byModel: {},
      ownByModel: {},
    });
  });

  // --- Status transitions ---

  it('transitions through all status states and increments version', () => {
    const sm = createAgentStateManager({});

    expect(sm.getStatus()).toBe('RUNNING');
    expect(sm.getVersion()).toBe(0);

    sm.waitForInput();
    expect(sm.getStatus()).toBe('WAITING_FOR_INPUT');
    expect(sm.getVersion()).toBe(1);
    expect(sm.isRunning()).toBe(false);
    expect(sm.isTerminal()).toBe(false);

    sm.run();
    expect(sm.getStatus()).toBe('RUNNING');
    expect(sm.getVersion()).toBe(2);
    expect(sm.isRunning()).toBe(true);

    sm.complete();
    expect(sm.getStatus()).toBe('COMPLETED');
    expect(sm.isTerminal()).toBe(true);

    sm.fail();
    expect(sm.getStatus()).toBe('FAILED');
    expect(sm.isTerminal()).toBe(true);

    sm.cancel();
    expect(sm.getStatus()).toBe('CANCELLED');
    expect(sm.isTerminal()).toBe(true);
  });

  // --- Turns ---

  it('increments turns independently of version', () => {
    const sm = createAgentStateManager({});

    sm.incrementTurns();
    sm.incrementTurns();
    sm.incrementTurns();
    expect(sm.getTurns()).toBe(3);
    expect(sm.getTotalUsage().turns).toBe(3);
    expect(sm.getVersion()).toBe(0);
  });

  // --- Custom state ---

  it('manages custom state via get/set with version increments', () => {
    const sm = createAgentStateManager<{ score: number; label: string }>({
      initialState: { score: 0, label: 'init' },
    });

    expect(sm.get('score')).toBe(0);
    expect(sm.get('label')).toBe('init');

    sm.set('score', 42);
    expect(sm.get('score')).toBe(42);
    expect(sm.getVersion()).toBe(1);

    sm.set('label', 'updated');
    expect(sm.get('label')).toBe('updated');
    expect(sm.getVersion()).toBe(2);
  });

  it('mergeUpdate with partial fields only updates provided keys', () => {
    const sm = createAgentStateManager<{ x: string; y: string }>({
      initialState: { x: 'orig-x', y: 'orig-y' },
    });

    sm.mergeUpdate({ x: 'changed' });
    expect(sm.get('x')).toBe('changed');
    expect(sm.get('y')).toBe('orig-y');
  });

  it('mergeCustomUpdate shallow-merges custom fields', () => {
    const sm = createAgentStateManager<{
      queue: string | null;
      details: { old?: boolean; current?: boolean };
    }>({
      initialState: {
        queue: null,
        details: { old: true },
      },
    });

    sm.mergeCustomUpdate({
      queue: 'worker-1',
      details: { current: true },
    });

    expect(sm.get('queue')).toBe('worker-1');
    expect(sm.get('details')).toEqual({ current: true });
    expect(sm.getVersion()).toBe(1);
  });

  // --- State update resolvers ---

  it('mergeCustomUpdate folds resolved keys instead of replacing them', () => {
    const sm = createAgentStateManager<{
      findings: string[];
      label: string;
    }>({
      initialState: { findings: ['a'], label: 'init' },
      stateUpdateResolvers: {
        findings: (current, incoming) => [...current, ...incoming],
      },
    });

    sm.mergeCustomUpdate({ findings: ['b'], label: 'first' });
    sm.mergeCustomUpdate({ findings: ['c'] });

    expect(sm.get('findings')).toEqual(['a', 'b', 'c']);
    // Keys without a resolver keep last-write-wins.
    expect(sm.get('label')).toBe('first');
    expect(sm.getVersion()).toBe(2);
  });

  it('resolvers see the incoming value even when it is nullish', () => {
    const sm = createAgentStateManager<{ queue: string | null }>({
      initialState: { queue: 'worker-1' },
      stateUpdateResolvers: {
        queue: (current, incoming) => incoming ?? current,
      },
    });

    sm.mergeCustomUpdate({ queue: null });
    expect(sm.get('queue')).toBe('worker-1');

    sm.mergeCustomUpdate({ queue: 'worker-2' });
    expect(sm.get('queue')).toBe('worker-2');
  });

  it('resolvers do not run for keys absent from the update', () => {
    const resolver = vi.fn((_current: number, incoming: number) => incoming);
    const sm = createAgentStateManager<{ count: number; other: string }>({
      initialState: { count: 1, other: 'x' },
      stateUpdateResolvers: { count: resolver },
    });

    sm.mergeCustomUpdate({ other: 'y' });

    expect(resolver).not.toHaveBeenCalled();
    expect(sm.get('count')).toBe(1);
  });

  it('set and mergeUpdate bypass resolvers so rehydration stays authoritative', () => {
    const sm = createAgentStateManager<{ findings: string[] }>({
      initialState: { findings: ['a'] },
      stateUpdateResolvers: {
        findings: (current, incoming) => [...current, ...incoming],
      },
    });

    sm.set('findings', ['only']);
    expect(sm.get('findings')).toEqual(['only']);

    sm.mergeUpdate({ findings: ['restored'] });
    expect(sm.get('findings')).toEqual(['restored']);
  });

  // --- System prompt ---

  it('manages system prompt lifecycle', () => {
    const sm = createAgentStateManager({});

    sm.setSystemPrompt('initial prompt');
    expect(sm.getSystemPrompt()).toBe('initial prompt');

    sm.setSystemPrompt('updated prompt');
    expect(sm.getSystemPrompt()).toBe('updated prompt');
  });

  it('clears the output format for a session that sets none', () => {
    const sm = createAgentStateManager({});

    sm.setOutputFormat(z.object({ passed: z.boolean() }));
    expect(sm.getCurrentState().outputFormat).toMatchObject({
      required: ['passed'],
    });

    sm.setOutputFormat(undefined);
    expect(sm.getCurrentState()).not.toHaveProperty('outputFormat');
  });

  // --- Token usage accumulation ---

  it('accumulates token usage across multiple updates', () => {
    const sm = createAgentStateManager({});

    sm.updateUsage({ inputTokens: 100, outputTokens: 50 });
    sm.updateUsage({
      inputTokens: 200,
      outputTokens: 100,
      cachedWriteTokens: 30,
    });
    sm.updateUsage({ cachedReadTokens: 20, reasonTokens: 10 });

    expect(sm.getTotalUsage()).toEqual({
      totalInputTokens: 300,
      totalOutputTokens: 150,
      totalCachedWriteTokens: 30,
      totalCachedWrite1hTokens: 0,
      totalCachedReadTokens: 20,
      totalReasonTokens: 10,
      turns: 0,
      // No model was named, so all of it is filed as unknown.
      byModel: {
        unknown: {
          inputTokens: 300,
          outputTokens: 150,
          cachedWriteTokens: 30,
          cachedReadTokens: 20,
          reasonTokens: 10,
        },
      },
      ownByModel: {
        unknown: {
          inputTokens: 300,
          outputTokens: 150,
          cachedWriteTokens: 30,
          cachedReadTokens: 20,
          reasonTokens: 10,
        },
      },
    });
  });

  it('splits usage per model, and keeps subagent usage out of its own', () => {
    const sm = createAgentStateManager({});

    sm.updateUsage({ inputTokens: 10, outputTokens: 4 }, 'bedrock:claude');
    sm.updateUsage(
      { inputTokens: 5, cachedWriteTokens: 8, cachedWrite1hTokens: 8 },
      'bedrock:claude',
    );
    sm.updateUsage({ inputTokens: 2, outputTokens: 1 }, 'vertex:gemini');
    // A subagent's usage arrives split already, and is not this agent's own.
    sm.updateSubagentUsage({
      inputTokens: 7,
      outputTokens: 3,
      byModel: {
        'vertex:gemini': { inputTokens: 6, outputTokens: 2 },
        'bedrock:claude': { inputTokens: 1, outputTokens: 1 },
      },
    });

    expect(sm.getTotalUsage()).toEqual({
      totalInputTokens: 24,
      totalOutputTokens: 8,
      totalCachedWriteTokens: 8,
      totalCachedWrite1hTokens: 8,
      totalCachedReadTokens: 0,
      totalReasonTokens: 0,
      turns: 0,
      byModel: {
        'bedrock:claude': {
          inputTokens: 16,
          outputTokens: 5,
          cachedWriteTokens: 8,
          cachedWrite1hTokens: 8,
        },
        'vertex:gemini': { inputTokens: 8, outputTokens: 3 },
      },
      ownByModel: {
        'bedrock:claude': {
          inputTokens: 15,
          outputTokens: 4,
          cachedWriteTokens: 8,
          cachedWrite1hTokens: 8,
        },
        'vertex:gemini': { inputTokens: 2, outputTokens: 1 },
      },
    });
  });

  it('handles updateUsage with undefined fields gracefully', () => {
    const sm = createAgentStateManager({});

    sm.updateUsage({});
    sm.updateUsage({ inputTokens: undefined, outputTokens: undefined });

    expect(sm.getTotalUsage().totalInputTokens).toBe(0);
    expect(sm.getTotalUsage().totalOutputTokens).toBe(0);
  });

  // --- Task management ---

  it('CRUD operations on tasks', () => {
    const sm = createAgentStateManager({});

    const task: WorkflowTask = {
      id: 'task-1',
      subject: 'Test task',
      description: 'A test task',
      activeForm: 'Testing',
      status: 'pending',
      metadata: {},
      blockedBy: [],
      blocks: [],
    };

    sm.setTask(task);
    expect(sm.getTasks()).toHaveLength(1);
    expect(sm.getTask('task-1')).toEqual(task);
    expect(sm.getVersion()).toBe(1);

    sm.setTask({ ...task, status: 'in_progress' });
    expect(sm.getTask('task-1')?.status).toBe('in_progress');
    expect(sm.getVersion()).toBe(2);

    expect(sm.deleteTask('task-1')).toBe(true);
    expect(sm.getTasks()).toHaveLength(0);
    expect(sm.getTask('task-1')).toBeUndefined();
    expect(sm.getVersion()).toBe(3);
  });

  it('deleteTask returns false for nonexistent task and does not increment version', () => {
    const sm = createAgentStateManager({});

    expect(sm.deleteTask('nonexistent')).toBe(false);
    expect(sm.getVersion()).toBe(0);
  });

  it('manages multiple tasks simultaneously', () => {
    const sm = createAgentStateManager({});

    const makeTask = (id: string, subject: string): WorkflowTask => ({
      id,
      subject,
      description: '',
      activeForm: '',
      status: 'pending',
      metadata: {},
      blockedBy: [],
      blocks: [],
    });

    sm.setTask(makeTask('t1', 'Task 1'));
    sm.setTask(makeTask('t2', 'Task 2'));
    sm.setTask(makeTask('t3', 'Task 3'));

    expect(sm.getTasks()).toHaveLength(3);
    sm.deleteTask('t2');
    expect(sm.getTasks()).toHaveLength(2);
    expect(sm.getTask('t2')).toBeUndefined();
    expect(sm.getTask('t1')).toBeDefined();
    expect(sm.getTask('t3')).toBeDefined();
  });

  // --- getCurrentState ---

  it('getCurrentState returns a snapshot including custom state', () => {
    const sm = createAgentStateManager<{ mood: string }>({
      initialState: { mood: 'happy', status: 'RUNNING' },
    });

    sm.setSystemPrompt('test');
    sm.incrementTurns();
    sm.incrementTurns();

    const state = sm.getCurrentState();
    expect(state.status).toBe('RUNNING');
    expect(state.turns).toBe(2);
    expect(state.mood).toBe('happy');
    expect(state.systemPrompt).toBe('test');
  });

  it('getCurrentState keeps the dedicated system prompt over a stale custom copy', () => {
    const sm = createAgentStateManager<{ mood: string }>({
      initialState: { mood: 'happy' },
    });

    sm.setSystemPrompt('initial prompt');
    sm.mergeUpdate({
      systemPrompt: 'stale from a stateUpdate',
    });

    expect(sm.getSystemPrompt()).toBe('initial prompt');
    expect(sm.getCurrentState().systemPrompt).toBe('initial prompt');
  });

  // --- shouldReturnFromWait ---

  it('shouldReturnFromWait returns true when version advanced', () => {
    const sm = createAgentStateManager({});

    expect(sm.shouldReturnFromWait(0)).toBe(false);
    sm.incrementVersion();
    expect(sm.shouldReturnFromWait(0)).toBe(true);
    expect(sm.shouldReturnFromWait(1)).toBe(false);
  });

  it('shouldReturnFromWait returns true in terminal state regardless of version', () => {
    const sm = createAgentStateManager({});

    sm.complete();
    expect(sm.shouldReturnFromWait(999)).toBe(true);
  });

  // --- Initial state with pre-set tasks ---

  it('initializes with provided tasks map', () => {
    const tasks = new Map<string, WorkflowTask>([
      [
        'preloaded',
        {
          id: 'preloaded',
          subject: 'Preloaded task',
          description: '',
          activeForm: '',
          status: 'completed',
          metadata: {},
          blockedBy: [],
          blocks: [],
        },
      ],
    ]);

    const sm = createAgentStateManager({
      initialState: { tasks },
    });

    expect(sm.getTasks()).toHaveLength(1);
    expect(sm.getTask('preloaded')?.status).toBe('completed');
  });

  // --- Persisted slice round-trip ---

  it('getPersistedSlice snapshots tasks + custom state, omits runtime bookkeeping', () => {
    const sm = createAgentStateManager<{ label: string; count: number }>({
      initialState: {
        label: 'original',
        count: 1,
      },
    });

    const task: WorkflowTask = {
      id: 'task-1',
      subject: 'subject',
      description: 'description',
      activeForm: 'doing',
      status: 'pending',
      metadata: {},
      blockedBy: [],
      blocks: [],
    };
    sm.setTask(task);
    sm.incrementTurns();
    sm.updateUsage({ inputTokens: 42 });

    const slice = sm.getPersistedSlice();
    expect(slice.tasks).toEqual([['task-1', task]]);
    expect(slice.custom).toEqual({ label: 'original', count: 1 });
    expect('status' in slice.custom).toBe(false);
    expect('version' in slice.custom).toBe(false);
    expect('turns' in slice.custom).toBe(false);
    expect('tools' in slice.custom).toBe(false);
  });

  it('getPersistedSlice keeps only the request prefixes a ledger writer names', () => {
    const sm = createAgentStateManager({});
    const prefix = (systemPrompt: string) => ({ systemPrompt, tools: [] });
    // As a fork inherits them: its source's, then its own.
    sm.setRequestPrefixes({ source: prefix('source'), own: prefix('own') });
    expect(sm.getPersistedSlice().requestPrefixes).toBeUndefined();

    sm.setLineage({
      v: 1,
      dropped: 0,
      writers: [
        {
          execution: { workflowId: 'wf', runId: 'r' },
          workflowType: 'Agent',
          agentName: 'agent',
          mode: 'fork',
          startedAt: '2026-01-01T00:00:00.000Z',
          sessions: 1,
          requestPrefix: 'own',
        },
      ],
    });
    expect(sm.getPersistedSlice().requestPrefixes).toEqual({
      own: prefix('own'),
    });
  });

  it('getPersistedSlice strips runtime fields injected via mergeUpdate', () => {
    const sm = createAgentStateManager<{ label: string }>({
      initialState: { label: 'original' },
    });

    sm.mergeUpdate({
      label: 'updated',
      fileTree: [
        {
          id: 'f1',
          path: '/a.txt',
          size: 1,
          mtime: '2026-01-01T00:00:00Z',
          metadata: {},
        },
      ],
      virtualFsCtx: { workspaceBase: '/tmp' },
    } as Parameters<typeof sm.mergeUpdate>[0]);

    const slice = sm.getPersistedSlice();
    expect(slice.custom).toEqual({ label: 'updated' });
    expect('fileTree' in slice.custom).toBe(false);
    expect('virtualFsCtx' in slice.custom).toBe(false);
  });

  it('holds the virtual-fs tree apart from custom state', () => {
    const fileTree = [
      {
        id: 'f1',
        path: '/a.txt',
        size: 1,
        mtime: '2026-01-01T00:00:00Z',
        metadata: {},
      },
    ];
    const sm = createAgentStateManager<{ label: string }>({
      initialState: { label: 'original' },
    });

    expect(sm.getFileTree()).toEqual([]);
    expect('fileTree' in sm.getCurrentState()).toBe(false);

    sm.setVirtualFs({ fileTree, ctx: { projectId: 'p' } });

    expect(sm.getFileTree()).toEqual(fileTree);
    expect(sm.getCurrentState()).toMatchObject({
      fileTree,
      virtualFsCtx: { projectId: 'p' },
    });
    expect(sm.getPersistedSlice().custom).toEqual({ label: 'original' });
  });

  it('mergeUpdate replaces the task map when given a tasks field', () => {
    const sm = createAgentStateManager<{ label: string; extra?: string }>({
      initialState: {
        label: 'original',
      },
    });

    const existing: WorkflowTask = {
      id: 'task-pre',
      subject: 'pre',
      description: 'pre',
      activeForm: 'pre',
      status: 'pending',
      metadata: {},
      blockedBy: [],
      blocks: [],
    };
    sm.setTask(existing);
    const versionBefore = sm.getVersion();

    const incoming: WorkflowTask = {
      id: 'task-new',
      subject: 'new',
      description: 'new',
      activeForm: 'new',
      status: 'in_progress',
      metadata: { foo: 'bar' },
      blockedBy: [],
      blocks: [],
    };

    sm.mergeUpdate({
      tasks: new Map([['task-new', incoming]]),
      label: 'restored',
      extra: 'extra-value',
    });

    expect(sm.getTasks()).toEqual([incoming]);
    expect(sm.getTask('task-pre')).toBeUndefined();
    expect(sm.get('label')).toBe('restored');
    expect(sm.get('extra')).toBe('extra-value');
    expect(sm.getVersion()).toBe(versionBefore + 1);
  });

  it('getPersistedSlice + mergeUpdate round-trips tasks + custom state', () => {
    const original = createAgentStateManager<{ answer: number }>({
      initialState: { answer: 42 },
    });
    const task: WorkflowTask = {
      id: 't',
      subject: 's',
      description: 'd',
      activeForm: 'doing',
      status: 'completed',
      metadata: { a: 'b' },
      blockedBy: ['x'],
      blocks: ['y'],
    };
    original.setTask(task);

    const slice = original.getPersistedSlice();

    const restored = createAgentStateManager<{ answer: number }>({
      initialState: { answer: 0 },
    });
    restored.mergeUpdate({
      tasks: new Map(slice.tasks),
      ...slice.custom,
    });

    expect(restored.getTasks()).toEqual([task]);
    expect(restored.get('answer')).toBe(42);
  });

  it('getPersistedSlice carries the model route once one is fixed', () => {
    const sm = createAgentStateManager<{ label: string }>({
      initialState: { label: 'l' },
    });
    expect(sm.getPersistedSlice()).toEqual({
      tasks: [],
      custom: { label: 'l' },
    });

    sm.setModelRoute('fallback');

    expect(sm.getPersistedSlice()).toEqual({
      tasks: [],
      custom: { label: 'l' },
      modelRoute: 'fallback',
    });
  });

  // --- Local vs. inherited state ---

  it('seeds the baseline at construction, so getLocal answers before any markInherited call', () => {
    const sm = createAgentStateManager<{ findings: string[] }>({
      initialState: { findings: ['a', 'b'] },
      localState: {
        findings: (inherited, current) => current.slice(inherited.length),
      },
    });

    // Nothing has changed since construction, so nothing is local yet — the
    // whole initial value counts as inherited, exactly as if a session had
    // just rehydrated it and called `markInherited()`.
    expect(sm.getInherited('findings')).toEqual(['a', 'b']);
    expect(sm.getLocal('findings')).toEqual([]);

    sm.set('findings', ['a', 'b', 'c']);
    expect(sm.getLocal('findings')).toEqual(['c']);
  });

  it('markInherited snapshots the baseline for getLocal/getInherited', () => {
    const sm = createAgentStateManager<{ findings: string[] }>({
      initialState: { findings: ['a'] },
      stateUpdateResolvers: {
        findings: (current, incoming) => [...current, ...incoming],
      },
      localState: {
        findings: (inherited, current) => current.slice(inherited.length),
      },
    });

    sm.markInherited();
    sm.mergeCustomUpdate({ findings: ['b', 'c'] });

    expect(sm.getInherited('findings')).toEqual(['a']);
    expect(sm.getLocal('findings')).toEqual(['b', 'c']);
    // The global value is untouched by the local/inherited split.
    expect(sm.get('findings')).toEqual(['a', 'b', 'c']);
  });

  it('a later markInherited call moves the baseline forward', () => {
    const sm = createAgentStateManager<{ findings: string[] }>({
      initialState: { findings: ['a'] },
      localState: {
        findings: (inherited, current) => current.slice(inherited.length),
      },
    });

    sm.markInherited();
    sm.set('findings', ['a', 'b']);
    expect(sm.getLocal('findings')).toEqual(['b']);

    sm.markInherited();
    sm.set('findings', ['a', 'b', 'c']);
    expect(sm.getInherited('findings')).toEqual(['a', 'b']);
    expect(sm.getLocal('findings')).toEqual(['c']);
  });

  it('getLocal throws for a key with no localState selector', () => {
    const sm = createAgentStateManager<{ findings: string[] }>({
      initialState: { findings: [] },
    });

    expect(() => sm.getLocal('findings')).toThrow(/localState selector/);
  });

  it('the baseline is a deep clone, immune to later in-place mutation of current', () => {
    const seed = { findings: ['a'] };
    const sm = createAgentStateManager<{ findings: string[] }>({
      initialState: seed,
      localState: {
        findings: (inherited, current) => current.slice(inherited.length),
      },
    });

    sm.markInherited();
    // Mutate the array backing the *initial* value in place — the baseline
    // must not have aliased it.
    seed.findings.push('mutated');

    expect(sm.getInherited('findings')).toEqual(['a']);
  });
});

describe('createAgentStateManager action log', () => {
  const query = () =>
    HANDLERS.get('getActionLog') as (args?: { afterId?: string }) => {
      entries: { id: string }[];
      dropped: number;
    };

  it('is off by default, answers an empty page, and stays off getAgentState', () => {
    const sm = createAgentStateManager({});

    expect(sm.actionLog.isEnabled()).toBe(false);
    expect(sm.actionLog.note('nothing')).toBeUndefined();
    expect(sm.getVersion()).toBe(0);
    expect(sm.getCurrentState()).not.toHaveProperty('actionLog');
    expect(query()(undefined)).toEqual({ entries: [], dropped: 0 });
  });

  it('serves getActionLog incrementally and whole for an evicted cursor', () => {
    const sm = createAgentStateManager({});
    sm.actionLog.enable({
      agent: { name: 'A', workflowId: 'wf-1', path: ['wf-1'] },
      maxEntries: 2,
    });
    sm.actionLog.note('one');
    const second = sm.actionLog.note('two');
    sm.actionLog.note('three');

    expect(query()({ afterId: second?.id }).entries.map((e) => e.id)).toEqual([
      'wf-1#3',
    ]);
    expect(query()({ afterId: 'wf-1#1' })).toEqual({
      entries: [
        expect.objectContaining({ id: 'wf-1#2' }),
        expect.objectContaining({ id: 'wf-1#3' }),
      ],
      dropped: 1,
    });
  });

  it('adds the log to the persisted slice only once something was recorded', () => {
    const sm = createAgentStateManager<{ label: string }>({
      initialState: { label: 'l' },
    });
    sm.actionLog.enable({
      agent: { name: 'A', workflowId: 'wf-1', path: ['wf-1'] },
    });
    expect(sm.getPersistedSlice()).toEqual({
      tasks: [],
      custom: { label: 'l' },
    });

    const note = sm.actionLog.note('first');

    expect(sm.getPersistedSlice()).toEqual({
      tasks: [],
      custom: { label: 'l' },
      actionLog: { entries: [note], dropped: 0 },
    });
  });

  it('getPersistedSlice carries the lineage ledger once the session sets it', () => {
    const sm = createAgentStateManager<{ label: string }>({
      initialState: { label: 'l' },
    });
    expect(sm.getLineage()).toBeUndefined();
    const ledger = { v: 1 as const, writers: [], dropped: 0 };

    sm.setLineage(ledger);

    expect(sm.getLineage()).toBe(ledger);
    expect(sm.getPersistedSlice()).toEqual({
      tasks: [],
      custom: { label: 'l' },
      lineage: ledger,
    });
  });

  it('getPersistedSlice carries the sidecar record once the session sets it', () => {
    const sm = createAgentStateManager<{ label: string }>({
      initialState: { label: 'l' },
    });
    expect(sm.getSidecar()).toBeUndefined();
    const record = { v: 1 as const, entries: [], dropped: 0 };

    sm.setSidecar(record);

    expect(sm.getSidecar()).toBe(record);
    expect(sm.getPersistedSlice()).toEqual({
      tasks: [],
      custom: { label: 'l' },
      sidecar: record,
    });
  });

  it('treats a custom key named actionLog as ordinary custom state', () => {
    const sm = createAgentStateManager<{ actionLog: string }>({
      initialState: { actionLog: 'mine' },
    });

    expect(sm.get('actionLog')).toBe('mine');
    expect(sm.getPersistedSlice()).toEqual({
      tasks: [],
      custom: { actionLog: 'mine' },
    });
    expect(sm.actionLog.list()).toEqual([]);
  });
});

describe('createAgentStateManager stream', () => {
  const agent = { name: 'Agent', workflowId: 'wf-1', path: ['wf-1'] };
  const restoredEntry = {
    kind: 'note',
    id: 'wf-0#1',
    seq: 1,
    at: '2026-01-01T00:00:00.000Z',
    agent: { name: 'Agent', workflowId: 'wf-0', path: ['wf-0'] },
  } as ActionLogEntry;

  it('has no stream unless asked', () => {
    expect(createAgentStateManager({}).stream).toBeUndefined();
  });

  it('publishes restored and recorded entries in log order', () => {
    STREAMED.length = 0;
    const sm = createAgentStateManager({ stream: true });

    sm.actionLog.restore({ entries: [restoredEntry], dropped: 0 });
    sm.actionLog.enable({ agent });
    const noted = sm.actionLog.note('one');

    expect(sm.stream).toBeDefined();
    expect(STREAMED).toEqual([restoredEntry, noted]);
    expect(sm.actionLog.list()).toEqual(STREAMED);
  });
});

describe('registerNotStartedAgentState', () => {
  it('answers the state query with null until the manager takes it over', () => {
    registerNotStartedAgentState();
    const notStarted = HANDLERS.get('getAgentState') as () => unknown;
    expect(notStarted()).toBeNull();

    createAgentStateManager({});
    const state = HANDLERS.get('getAgentState') as () => { status: string };
    expect(state().status).toBe('RUNNING');
  });
});
