import type { ActionLogEntry } from '../action-log/types.ts';
import {
  AGENT_STREAM_QUERY,
  AGENT_STREAM_TOPICS,
  type AgentStreamClientOptions,
  type AgentStreamEntry,
  type AgentStreamPage,
  type AgentStreamQueryArgs,
  type AgentStreamRecord,
  type ThreadStreamItem,
} from './types.ts';

import type { Client } from '@temporalio/client';
import { WorkflowStreamClient } from '@temporalio/workflow-streams/client';

const DEFAULT_POLL_COOLDOWN = '500 milliseconds';

/**
 * `snapshot` lost items mid-read: the workflow continued as new between two
 * pages, and the new run no longer holds the offsets still to be read. Call
 * `snapshot` again for what the new run holds; the dropped items are in the
 * thread store and the persisted action log.
 */
export class AgentStreamSnapshotIncompleteError extends Error {
  override readonly name = 'AgentStreamSnapshotIncompleteError';

  readonly workflowId: string;
  readonly fromOffset: number;
  readonly baseOffset: number;

  constructor(workflowId: string, fromOffset: number, baseOffset: number) {
    super(
      `Stream of ${workflowId} dropped offsets ${fromOffset}–${baseOffset - 1} while a snapshot was reading them (continue-as-new)`,
    );
    this.workflowId = workflowId;
    this.fromOffset = fromOffset;
    this.baseOffset = baseOffset;
  }
}

export interface AgentStreamClient {
  /**
   * Action-log entries from `fromOffset` on (0 = everything the stream still
   * holds). Waits for new entries while the workflow runs; ends when it
   * closes. Follows continue-as-new.
   */
  actionLog(
    fromOffset?: number,
  ): AsyncGenerator<AgentStreamRecord<ActionLogEntry>, void, unknown>;
  /** Thread messages and rewinds, with the same semantics as `actionLog`. */
  thread(
    fromOffset?: number,
  ): AsyncGenerator<AgentStreamRecord<ThreadStreamItem>, void, unknown>;
  /**
   * Items on `topics` in log order from `fromOffset`, with the semantics of
   * `actionLog` and one poll per cooldown whatever the number of topics. Name
   * only topics you trust: anyone can publish to any topic through the
   * stream's signal.
   */
  subscribe<const Topics extends readonly [string, ...string[]]>(
    topics: Topics,
    fromOffset?: number,
  ): AsyncGenerator<AgentStreamEntry<Topics[number]>, void, unknown>;
  /** Offset the next item published to the workflow's stream will get. */
  offset(): Promise<number>;
  /**
   * One page of the stream's log through the `getAgentStream` query: the
   * items and offsets a subscriber gets, without subscribing. Writes nothing
   * to the workflow's history, and also answers for a closed run while
   * Temporal retains it. Entries are typed by the `topics` named, as for
   * `subscribe`.
   */
  page<
    const Topics extends readonly [string, ...string[]] = readonly [
      string,
      ...string[],
    ],
  >(
    args?: AgentStreamQueryArgs<Topics>,
  ): Promise<AgentStreamPage<Topics[number]>>;
  /**
   * Everything the stream held when the first page was read, paged through
   * `page` until that end offset. Items published while it reads are left
   * for the next call, so it always returns. Rejects with
   * {@link AgentStreamSnapshotIncompleteError} rather than return a partial
   * log when a continue-as-new drops items it had not read yet.
   */
  snapshot<
    const Topics extends readonly [string, ...string[]] = readonly [
      string,
      ...string[],
    ],
  >(
    args?: Omit<AgentStreamQueryArgs<Topics>, 'limit'>,
  ): Promise<AgentStreamEntry<Topics[number]>[]>;
}

/**
 * Reads the live stream of an agent workflow whose state manager was created
 * with `stream`. Subscriptions need a running workflow; `page` and
 * `snapshot` are queries, which Temporal also answers for a closed run.
 *
 * Every poll is an update written to the workflow's history together with
 * the items it returned, so share one subscription per workflow between
 * viewers rather than opening one each.
 */
export function createAgentStreamClient(
  client: Client,
  workflowId: string,
  options: AgentStreamClientOptions = {},
): AgentStreamClient {
  const streamClient = WorkflowStreamClient.create(client, workflowId);
  const pollCooldown = options.pollCooldown ?? DEFAULT_POLL_COOLDOWN;

  async function* read<T>(
    topic: string,
    fromOffset: number,
  ): AsyncGenerator<AgentStreamRecord<T>, void, unknown> {
    for await (const item of streamClient
      .topic<T>(topic)
      .subscribe(fromOffset, { pollCooldown })) {
      yield { offset: item.offset, item: item.data };
    }
  }

  const handle = client.workflow.getHandle(workflowId);
  // The query answers the topics asked for, so the entries are typed by the
  // caller's `Topics`; an empty list would read as every topic, typed as none.
  const page = <const Topics extends readonly [string, ...string[]]>(
    args: AgentStreamQueryArgs<Topics> = {},
  ): Promise<AgentStreamPage<Topics[number]>> =>
    handle.query<AgentStreamPage<Topics[number]>, [AgentStreamQueryArgs]>(
      AGENT_STREAM_QUERY,
      args,
    );

  return {
    page,
    async snapshot<const Topics extends readonly [string, ...string[]]>(
      args: Omit<AgentStreamQueryArgs<Topics>, 'limit'> = {},
    ) {
      const entries: AgentStreamEntry<Topics[number]>[] = [];
      let current = await page<Topics>(args);
      const end = current.endOffset;
      for (;;) {
        entries.push(...current.entries.filter((entry) => entry.offset < end));
        if (current.nextOffset >= end) return entries;
        const fromOffset = current.nextOffset;
        current = await page({ ...args, fromOffset });
        // A continue-as-new between pages drops the log the run held, and
        // the handle follows the new run: what was not read yet is gone.
        if (current.baseOffset > fromOffset) {
          throw new AgentStreamSnapshotIncompleteError(
            workflowId,
            fromOffset,
            current.baseOffset,
          );
        }
      }
    },
    actionLog: (fromOffset = 0) =>
      read<ActionLogEntry>(AGENT_STREAM_TOPICS.actionLog, fromOffset),
    thread: (fromOffset = 0) =>
      read<ThreadStreamItem>(AGENT_STREAM_TOPICS.thread, fromOffset),
    async *subscribe<const Topics extends readonly [string, ...string[]]>(
      topics: Topics,
      fromOffset = 0,
    ): AsyncGenerator<AgentStreamEntry<Topics[number]>, void, unknown> {
      // Workflow Streams reads an empty list as every topic.
      if (topics.length === 0) {
        throw new Error('subscribe needs at least one topic');
      }
      for await (const {
        offset,
        topic,
        data,
      } of streamClient.subscribe<unknown>([...topics], fromOffset, {
        pollCooldown,
        resultType: true,
      })) {
        yield { offset, topic, item: data } as AgentStreamEntry<Topics[number]>;
      }
    },
    offset: () => streamClient.getOffset(),
  };
}
