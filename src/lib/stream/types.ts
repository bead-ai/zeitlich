import type { ActionLogEntry } from '../action-log/types.ts';
import type { ModelOnly } from '../thread/model-only.ts';

import type { Duration } from '@temporalio/common';
import type { WorkflowStreamState } from '@temporalio/workflow-streams/workflow';

/**
 * Topics an agent workflow publishes to when its state manager is created with
 * `stream`. Subscribers filter by these names; the names are part of the wire
 * contract between a workflow and its readers, so they never change.
 */
export const AGENT_STREAM_TOPICS = {
  /** One {@link ActionLogEntry} per item, in the order the log recorded them. */
  actionLog: 'action-log',
  /** One {@link ThreadStreamItem} per item, in the order they were appended. */
  thread: 'thread',
} as const;

export type AgentStreamTopic =
  (typeof AGENT_STREAM_TOPICS)[keyof typeof AGENT_STREAM_TOPICS];

export interface AgentStreamTopicItems {
  [AGENT_STREAM_TOPICS.actionLog]: ActionLogEntry;
  [AGENT_STREAM_TOPICS.thread]: ThreadStreamItem;
}

/** A topic the host workflow publishes to with `AgentStream.publish`. */
export interface AgentStreamHostTopic {
  name: string;
  /** Largest item, in characters of JSON. */
  maxItemChars: number;
}

/** Who a streamed thread message is from, independent of the adapter. */
export type ThreadStreamRole = 'system' | 'human' | 'assistant' | 'tool';

/**
 * A message appended to the agent's thread.
 *
 * `content` is what the workflow handed the thread op, in the adapter's
 * native shape (a string, content blocks, the model's response, a tool
 * result) — not the stored envelope, which the adapter builds in its
 * activity. A reader that needs the stored form reads the thread itself.
 *
 * Readers upsert by `messageId`: a tool result rewritten in place by a
 * post-tool hook is published again under the same id.
 */
export interface ThreadStreamMessage {
  kind: 'message';
  threadId: string;
  messageId: string;
  role: ThreadStreamRole;
  /**
   * Absent when the message was too large to stream (see `truncated`), or
   * when a tool saved its result inside its own activity and the workflow
   * never held it. Either way the thread store has it.
   */
  content?: unknown;
  /** Text the model reads before `content` (a file-change notice). */
  prefix?: string;
  /** On a human message: set when the session or the run wrote all of it. */
  modelOnly?: ModelOnly;
  toolCallId?: string;
  toolName?: string;
  /**
   * Set when `content` exceeded the stream's per-item cap. `preview` holds the
   * start of its JSON; the full message is in the thread store.
   */
  truncated?: { bytes: number; preview: string };
  /** ISO-8601 UTC timestamp saved on the thread envelope, when carried. */
  createdAt?: string;
  /** Workflow time the append completed, ISO-8601. */
  at: string;
}

/**
 * The turn that started at `fromMessageId` is being retried: drop that
 * message and everything after it. The retry's messages follow.
 */
export interface ThreadStreamRewind {
  kind: 'rewind';
  threadId: string;
  fromMessageId: string;
  at: string;
}

export type ThreadStreamItem = ThreadStreamMessage | ThreadStreamRewind;

/** Options for `createAgentStateManager({ stream })`. */
export interface AgentStreamOptions {
  /**
   * Stream state carried across continue-as-new, from the previous run's
   * `stream.stateForContinueAsNew()`. Absent on a fresh start.
   */
  priorState?: WorkflowStreamState;
  /**
   * Largest thread item, in characters of JSON, published with its content.
   * Every subscriber's poll result is written to the workflow's history, so
   * this bounds what one large tool result costs. Default 32 000.
   */
  maxThreadItemChars?: number;
  /** Which topics to publish. Both default to on. */
  topics?: { actionLog?: boolean; thread?: boolean };
  /** Names are unique and never an agent topic's. */
  hostTopics?: readonly AgentStreamHostTopic[];
}

/** Options for {@link createAgentStreamClient}. */
export interface AgentStreamClientOptions {
  /**
   * Minimum pause between polls. Each poll is an update recorded in the
   * workflow's history, so a longer pause trades latency for history size.
   * Default 500 ms.
   */
  pollCooldown?: Duration;
}

/** An item read from a stream, with the offset to resume after it. */
export interface AgentStreamRecord<T> {
  /** Resume with `offset + 1` to continue after this item. */
  offset: number;
  item: T;
}

/**
 * Query name for reading the stream's log in one call, without subscribing.
 * Part of the wire contract between a workflow and its readers.
 */
export const AGENT_STREAM_QUERY = 'getAgentStream';

/**
 * One item of the stream's log on `Topic`, with its global offset. An item on
 * a host topic is `unknown`: anyone can publish through the stream's signal,
 * so its reader validates it.
 */
export type AgentStreamEntry<
  Topic extends string = AgentStreamTopic | (string & {}),
> = Topic extends AgentStreamTopic
  ? { offset: number; topic: Topic; item: AgentStreamTopicItems[Topic] }
  : { offset: number; topic: Topic; item: unknown };

export interface AgentStreamQueryArgs<
  Topics extends readonly string[] = readonly string[],
> {
  /** Topics to return; every agent and host topic when omitted. */
  topics?: Topics;
  /**
   * First offset to return, truncated to a whole number; the start of what
   * the log still holds when omitted or below it.
   */
  fromOffset?: number;
  /**
   * Most entries in one page. Default {@link DEFAULT_STREAM_PAGE_LIMIT},
   * capped at {@link MAX_STREAM_PAGE_LIMIT}. A page also ends at
   * {@link MAX_STREAM_PAGE_CHARS} of data, so large items take more pages.
   */
  limit?: number;
}

/** A page of the stream's log, as `getAgentStream` answers it. */
export interface AgentStreamPage<
  Topic extends string = AgentStreamTopic | (string & {}),
> {
  /** In offset order, with the same offsets and items a subscriber gets. */
  entries: AgentStreamEntry<Topic>[];
  /** Offset to pass as `fromOffset` for the next page. */
  nextOffset: number;
  /** Offset the next published item will get; the page is the last when `nextOffset` reaches it. */
  endOffset: number;
  /**
   * First offset the log still holds. Earlier items were dropped at a
   * continue-as-new; they are in the thread store and the persisted log.
   */
  baseOffset: number;
}

export const DEFAULT_STREAM_PAGE_LIMIT = 500;
export const MAX_STREAM_PAGE_LIMIT = 2_000;
/**
 * Most wire data, in characters of base64, one page carries, so a page of
 * large thread items stays well under Temporal's message size limit
 * (4 MB by default).
 */
export const MAX_STREAM_PAGE_CHARS = 1_000_000;
