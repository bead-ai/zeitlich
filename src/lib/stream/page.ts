import {
  type AgentStreamEntry,
  type AgentStreamPage,
  type AgentStreamQueryArgs,
  DEFAULT_STREAM_PAGE_LIMIT,
  MAX_STREAM_PAGE_CHARS,
  MAX_STREAM_PAGE_LIMIT,
} from './types.ts';

/** The part of `WorkflowStreamState` a page is cut from. */
export interface StreamLogView {
  base_offset: number;
  log: { topic: string; data: string }[];
}

/**
 * Cuts one page out of the stream's log. Pure: `decode` turns an item's wire
 * data back into the value that was published, and only runs for items on
 * the page. `streamTopics` are the topics the workflow itself publishes (the
 * agent's and the host's); items on any other topic — published through the
 * stream's signal by someone else — are skipped.
 *
 * A page ends at `limit` entries or {@link MAX_STREAM_PAGE_CHARS} of wire
 * data, whichever comes first, with `nextOffset` at the first item left
 * unread. It always holds at least one item when any remains, so paging
 * cannot stall on an item larger than the budget.
 */
export function pageStreamLog(
  view: StreamLogView,
  args: AgentStreamQueryArgs,
  streamTopics: ReadonlySet<string>,
  decode: (data: string) => unknown,
): AgentStreamPage {
  const baseOffset = view.base_offset;
  const endOffset = baseOffset + view.log.length;
  const limit = Math.min(
    Math.max(Math.trunc(args.limit ?? DEFAULT_STREAM_PAGE_LIMIT), 1),
    MAX_STREAM_PAGE_LIMIT,
  );
  const topics: ReadonlySet<string> =
    args.topics && args.topics.length > 0 ? new Set(args.topics) : streamTopics;

  // Offsets are whole numbers; a fraction would index nothing in the log.
  const requested =
    args.fromOffset !== undefined && Number.isFinite(args.fromOffset)
      ? Math.trunc(args.fromOffset)
      : baseOffset;

  const entries: AgentStreamEntry[] = [];
  let chars = 0;
  let offset = Math.max(requested, baseOffset);
  for (; offset < endOffset && entries.length < limit; offset++) {
    const wire = view.log[offset - baseOffset];
    if (!wire || !streamTopics.has(wire.topic) || !topics.has(wire.topic)) {
      continue;
    }
    if (
      entries.length > 0 &&
      chars + wire.data.length > MAX_STREAM_PAGE_CHARS
    ) {
      break;
    }
    chars += wire.data.length;
    entries.push({
      offset,
      topic: wire.topic,
      item: decode(wire.data),
    });
  }

  return {
    entries,
    nextOffset: Math.min(offset, endOffset),
    endOffset,
    baseOffset,
  };
}
