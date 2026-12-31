import { toApplicationDefect } from '../../errors-temporal/index.ts';

import type { ActionLogEntry } from '../action-log/types.ts';
import { pageStreamLog } from './page.ts';
import {
  AGENT_STREAM_QUERY,
  AGENT_STREAM_TOPICS,
  type AgentStreamHostTopic,
  type AgentStreamOptions,
  type AgentStreamPage,
  type AgentStreamQueryArgs,
  type ThreadStreamItem,
  type ThreadStreamMessage,
} from './types.ts';

import {
  defaultPayloadConverter,
  defineQuery,
  setHandler,
} from '@temporalio/workflow';
import {
  decodePayloadWire,
  WorkflowStream,
  type WorkflowStreamState,
} from '@temporalio/workflow-streams/workflow';

/** Reads a stream's log in pages: the same items a subscriber gets. */
export const agentStreamQuery = defineQuery<
  AgentStreamPage,
  [AgentStreamQueryArgs | undefined]
>(AGENT_STREAM_QUERY);

export const DEFAULT_MAX_THREAD_ITEM_CHARS = 32_000;
const TRUNCATED_PREVIEW_CHARS = 2_000;
const AGENT_TOPIC_NAMES: ReadonlySet<string> = new Set(
  Object.values(AGENT_STREAM_TOPICS),
);

/** A thread message before the stream stamps `kind` and `at`. */
export type ThreadStreamMessageDraft = Omit<
  ThreadStreamMessage,
  'kind' | 'at' | 'truncated'
>;

/**
 * The live feed of one agent workflow, built on Temporal Workflow Streams.
 *
 * Publishing is workflow code: it appends to an in-memory log and writes
 * nothing to history (replay rebuilds the log), so turning a stream on adds
 * no commands and cannot break determinism. Readers subscribe with
 * `createAgentStreamClient`; each poll they make is an update, recorded in
 * history with its result.
 */
export interface AgentStream {
  publishActionLog(entry: ActionLogEntry): void;
  publishThreadMessage(draft: ThreadStreamMessageDraft): void;
  publishThreadRewind(threadId: string, fromMessageId: string): void;
  /**
   * Publishes `item` whole on a declared host topic. An unknown topic, or an
   * item over the topic's `maxItemChars` of JSON, is a defect that fails the
   * workflow, so check the size before publishing.
   */
  publish(topic: string, item: unknown): void;
  /**
   * State to hand the next run on continue-as-new. Releases waiting
   * subscribers first (they retry against the new run) and drops the log —
   * everything in it is also in the thread store and the persisted action
   * log — so only offsets cross the boundary. Call
   * `condition(allHandlersFinished)` after this and before `continueAsNew`.
   */
  stateForContinueAsNew(): WorkflowStreamState;
}

/**
 * Creates the stream. Registers the Workflow Streams signal, update and query
 * handlers and the `getAgentStream` query, so call it at most once per
 * workflow — `createAgentStateManager` does, when given `stream`.
 *
 * `getAgentStream` answers from the same log the poll update serves, so a
 * reader gets a subscriber's items without subscribing. A query writes
 * nothing to history, and Temporal answers it for a closed run by replaying
 * that run, while it still retains the run.
 */
export function createAgentStream(
  options: AgentStreamOptions = {},
): AgentStream {
  const maxThreadItemChars =
    options.maxThreadItemChars ?? DEFAULT_MAX_THREAD_ITEM_CHARS;
  if (!Number.isInteger(maxThreadItemChars) || maxThreadItemChars < 1) {
    throw toApplicationDefect(
      new Error(
        `stream.maxThreadItemChars must be a positive integer, got ${String(options.maxThreadItemChars)}`,
      ),
    );
  }
  const actionLogOn = options.topics?.actionLog ?? true;
  const threadOn = options.topics?.thread ?? true;
  const hostItemCaps = hostTopicCaps(options.hostTopics ?? []);
  const streamTopics: ReadonlySet<string> = new Set([
    ...AGENT_TOPIC_NAMES,
    ...hostItemCaps.keys(),
  ]);

  const stream = new WorkflowStream(options.priorState);
  const actionLogTopic = stream.topic<ActionLogEntry>(
    AGENT_STREAM_TOPICS.actionLog,
  );
  const threadTopic = stream.topic<ThreadStreamItem>(
    AGENT_STREAM_TOPICS.thread,
  );
  const publishThread = (item: ThreadStreamItem): void => {
    threadTopic.publish(item);
  };

  // `getState` encodes the whole log; only the page's items are decoded.
  setHandler(agentStreamQuery, (args) =>
    pageStreamLog(stream.getState(), args ?? {}, streamTopics, (data) =>
      defaultPayloadConverter.fromPayload(decodePayloadWire(data)),
    ),
  );

  return {
    publishActionLog(entry) {
      if (!actionLogOn) return;
      actionLogTopic.publish(entry);
    },

    publishThreadMessage(draft) {
      if (!threadOn) return;
      const at = new Date().toISOString();
      const { content, ...rest } = draft;
      const json = content === undefined ? undefined : JSON.stringify(content);
      if (json !== undefined && json.length > maxThreadItemChars) {
        publishThread({
          kind: 'message',
          ...rest,
          truncated: {
            bytes: json.length,
            preview: json.slice(0, TRUNCATED_PREVIEW_CHARS),
          },
          at,
        });
        return;
      }
      publishThread({
        kind: 'message',
        ...rest,
        ...(content !== undefined && { content }),
        at,
      });
    },

    publishThreadRewind(threadId, fromMessageId) {
      if (!threadOn) return;
      publishThread({
        kind: 'rewind',
        threadId,
        fromMessageId,
        at: new Date().toISOString(),
      });
    },

    publish(topic, item) {
      const maxItemChars = hostItemCaps.get(topic);
      if (maxItemChars === undefined) {
        throw toApplicationDefect(
          new Error(`"${topic}" is not a host topic of this stream`),
        );
      }
      const json = JSON.stringify(item) as string | undefined;
      if (json === undefined) {
        throw toApplicationDefect(
          new Error(`An item for stream topic "${topic}" is not JSON`),
        );
      }
      if (json.length > maxItemChars) {
        throw toApplicationDefect(
          new Error(
            `An item for stream topic "${topic}" is ${json.length} characters of JSON, over its cap of ${maxItemChars}`,
          ),
        );
      }
      stream.topic(topic).publish(item);
    },

    stateForContinueAsNew() {
      stream.detachPollers();
      // Anyone can publish through the signal, so the end of the log is read
      // from the stream rather than counted here.
      const { base_offset, log } = stream.getState();
      stream.truncate(base_offset + log.length);
      return stream.getState();
    },
  };
}

function hostTopicCaps(
  hostTopics: readonly AgentStreamHostTopic[],
): Map<string, number> {
  const caps = new Map<string, number>();
  for (const { name, maxItemChars } of hostTopics) {
    if (name.length === 0 || AGENT_TOPIC_NAMES.has(name) || caps.has(name)) {
      throw toApplicationDefect(
        new Error(
          `stream.hostTopics names must be unique, non-empty and not an agent topic, got "${name}"`,
        ),
      );
    }
    if (!Number.isInteger(maxItemChars) || maxItemChars < 1) {
      throw toApplicationDefect(
        new Error(
          `stream.hostTopics "${name}" maxItemChars must be a positive integer, got ${String(maxItemChars)}`,
        ),
      );
    }
    caps.set(name, maxItemChars);
  }
  return caps;
}
