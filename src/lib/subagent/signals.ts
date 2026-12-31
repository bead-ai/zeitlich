import type { ActionLogRelayPayload } from '../action-log/types.ts';
import type { AgentBrowserSessionEntry, WorkflowTask } from '../types.ts';
import type {
  ChildBrowserReadySignalPayload,
  ChildFirstModelResponseSignalPayload,
  ChildSandboxReadySignalPayload,
} from './types.ts';

import { defineSignal } from '@temporalio/workflow';

/** Sent by a child workflow as soon as its sandbox is created, before the agent loop starts. */
export const childSandboxReadySignal =
  defineSignal<[ChildSandboxReadySignalPayload]>('childSandboxReady');

/** Sent by a child workflow as soon as its browser session is created, before the agent loop starts. */
export const childBrowserReadySignal =
  defineSignal<[ChildBrowserReadySignalPayload]>('childBrowserReady');

/**
 * Sent by a child launched with `promptCacheLead` once its first model
 * response is back: the prompt cache now holds what subagents of its kind
 * open with, and those waiting to read it can start.
 */
export const childFirstModelResponseSignal = defineSignal<
  [ChildFirstModelResponseSignalPayload]
>('childFirstModelResponse');

/**
 * Sent by a child whose `actionLog.relay` is `live`: one batch of the
 * entries it appended to its own action log during one activation,
 * attribution untouched. Fire-and-forget, real-time — unlike the child's own
 * state (which the parent can't query while `executeChild` is blocking on
 * it), a signal reaches the parent immediately.
 */
export const actionLogAppendSignal =
  defineSignal<[ActionLogRelayPayload]>('actionLogAppend');

/**
 * Sent by a child (subagent) workflow to relay a browser-session update
 * (opened, current action, closed) to the parent's `browserSessions`.
 * Fire-and-forget, real-time — same rationale as `actionLogAppendSignal`:
 * the child owning the actual cloud browser session is otherwise invisible
 * to the parent while `executeChild` blocks on it.
 */
export const browserSessionUpdateSignal = defineSignal<
  [AgentBrowserSessionEntry]
>('browserSessionUpdate');

/**
 * Sent by a child (subagent) workflow to relay a task it created or updated
 * into the parent's `tasks`. A fork starts from the parent's task list, so
 * without this the parent's list stays frozen while the child works through
 * it. Fire-and-forget, real-time — same rationale as `actionLogAppendSignal`.
 */
export const taskUpdateSignal = defineSignal<[WorkflowTask]>('taskUpdate');
