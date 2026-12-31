import {
  AgentStreamSnapshotIncompleteError,
  createAgentStreamClient,
} from './client.ts';
import { pageStreamLog, type StreamLogView } from './page.ts';
import {
  type AgentStreamEntry,
  type AgentStreamPage,
  MAX_STREAM_PAGE_CHARS,
} from './types.ts';

import type { Client } from '@temporalio/client';
import { describe, expect, it } from 'vitest';

describe('createAgentStreamClient snapshot', () => {
  const entry = (offset: number): AgentStreamEntry => ({
    offset,
    topic: 'action-log',
    item: { id: `wf#${offset}` },
  });

  /** A client whose `getAgentStream` query answers from `pages` in order. */
  const clientAnswering = (pages: AgentStreamPage[]) => {
    const asked: unknown[] = [];
    const client = {
      options: {},
      workflow: {
        getHandle: () => ({
          query: async (_name: string, args: unknown) => {
            asked.push(args);
            const next = pages.shift();
            if (!next) throw new Error('no more pages scripted');
            return next;
          },
        }),
      },
    } as unknown as Client;
    return { client, asked };
  };

  it('pages to the end offset the first page reported', async () => {
    const { client, asked } = clientAnswering([
      {
        entries: [entry(0), entry(1)],
        nextOffset: 2,
        endOffset: 4,
        baseOffset: 0,
      },
      // Published after the snapshot began: left for the next call.
      {
        entries: [entry(2), entry(3), entry(4)],
        nextOffset: 5,
        endOffset: 5,
        baseOffset: 0,
      },
    ]);

    const entries = await createAgentStreamClient(client, 'wf').snapshot();

    expect(entries.map((e) => e.offset)).toEqual([0, 1, 2, 3]);
    expect(asked).toEqual([{}, { fromOffset: 2 }]);
  });

  it('rejects instead of returning a log a continue-as-new cut short', async () => {
    const { client } = clientAnswering([
      {
        entries: [entry(0), entry(1)],
        nextOffset: 2,
        endOffset: 4,
        baseOffset: 0,
      },
      // The new run kept only offsets from 4 on.
      { entries: [], nextOffset: 4, endOffset: 4, baseOffset: 4 },
    ]);

    await expect(
      createAgentStreamClient(client, 'wf').snapshot(),
    ).rejects.toBeInstanceOf(AgentStreamSnapshotIncompleteError);
  });
});

describe('pageStreamLog', () => {
  /** Wire data is the item's JSON, so `decode` is `JSON.parse`. */
  const view = (
    baseOffset: number,
    items: { topic: string; value: unknown }[],
  ): StreamLogView => ({
    base_offset: baseOffset,
    log: items.map(({ topic, value }) => ({
      topic,
      data: JSON.stringify(value),
    })),
  });

  const StreamTopics: ReadonlySet<string> = new Set([
    'action-log',
    'thread',
    'edits',
  ]);

  const log = view(10, [
    { topic: 'action-log', value: { id: 'a1' } },
    { topic: 'thread', value: { kind: 'message', messageId: 'm1' } },
    { topic: 'someone-else', value: 'ignored' },
    { topic: 'action-log', value: { id: 'a2' } },
    { topic: 'edits', value: { batchKey: 'b1' } },
    { topic: 'thread', value: { kind: 'message', messageId: 'm2' } },
  ]);

  it('returns every item on the stream’s topics with its global offset', () => {
    expect(pageStreamLog(log, {}, StreamTopics, JSON.parse)).toEqual({
      entries: [
        { offset: 10, topic: 'action-log', item: { id: 'a1' } },
        {
          offset: 11,
          topic: 'thread',
          item: { kind: 'message', messageId: 'm1' },
        },
        { offset: 13, topic: 'action-log', item: { id: 'a2' } },
        { offset: 14, topic: 'edits', item: { batchKey: 'b1' } },
        {
          offset: 15,
          topic: 'thread',
          item: { kind: 'message', messageId: 'm2' },
        },
      ],
      nextOffset: 16,
      endOffset: 16,
      baseOffset: 10,
    });
  });

  it('filters by topic and resumes from an offset', () => {
    const page = pageStreamLog(
      log,
      { topics: ['thread'], fromOffset: 12 },
      StreamTopics,
      JSON.parse,
    );

    expect(page.entries.map((entry) => entry.offset)).toEqual([15]);
    expect(page.nextOffset).toBe(16);
  });

  it('never returns a topic the stream does not publish, even when asked', () => {
    const page = pageStreamLog(
      log,
      { topics: ['someone-else', 'edits'] },
      StreamTopics,
      JSON.parse,
    );

    expect(page.entries.map((entry) => entry.topic)).toEqual(['edits']);
  });

  it('stops at the limit and says where to resume', () => {
    const page = pageStreamLog(log, { limit: 2 }, StreamTopics, JSON.parse);

    expect(page.entries.map((entry) => entry.offset)).toEqual([10, 11]);
    expect(page.nextOffset).toBe(12);
    expect(page.endOffset).toBe(16);
  });

  it('starts at the base when asked for offsets a continue-as-new dropped', () => {
    const page = pageStreamLog(
      log,
      { fromOffset: 3 },
      StreamTopics,
      JSON.parse,
    );

    expect(page.entries[0]?.offset).toBe(10);
  });

  it('decodes only the items on the page', () => {
    const decoded: string[] = [];
    pageStreamLog(log, { limit: 1 }, StreamTopics, (data) => {
      decoded.push(data);
      return JSON.parse(data);
    });

    expect(decoded).toHaveLength(1);
  });

  it('returns an empty last page past the end', () => {
    expect(
      pageStreamLog(log, { fromOffset: 99 }, StreamTopics, JSON.parse),
    ).toMatchObject({
      entries: [],
      nextOffset: 16,
      endOffset: 16,
    });
  });

  it('ends a page at the data budget and resumes at the first unread item', () => {
    const big = 'x'.repeat(Math.floor(MAX_STREAM_PAGE_CHARS * 0.4));
    const large = view(0, [
      { topic: 'thread', value: big },
      { topic: 'thread', value: big },
      { topic: 'thread', value: big },
    ]);

    const first = pageStreamLog(large, {}, StreamTopics, JSON.parse);
    const second = pageStreamLog(
      large,
      { fromOffset: first.nextOffset },
      StreamTopics,
      JSON.parse,
    );

    expect(first.entries.map((entry) => entry.offset)).toEqual([0, 1]);
    expect(first.nextOffset).toBe(2);
    expect(second.entries.map((entry) => entry.offset)).toEqual([2]);
    expect(second.nextOffset).toBe(3);
  });

  it('still returns an item larger than the whole budget', () => {
    const huge = view(0, [
      { topic: 'thread', value: 'x'.repeat(MAX_STREAM_PAGE_CHARS + 1) },
      { topic: 'thread', value: 'small' },
    ]);

    const page = pageStreamLog(huge, {}, StreamTopics, JSON.parse);

    expect(page.entries.map((entry) => entry.offset)).toEqual([0]);
    expect(page.nextOffset).toBe(1);
  });

  it('reads a fractional offset as the whole number below it', () => {
    const page = pageStreamLog(
      log,
      { fromOffset: 13.5 },
      StreamTopics,
      JSON.parse,
    );

    expect(page.entries.map((entry) => entry.offset)).toEqual([13, 14, 15]);
  });

  it('reads from the base when the offset is not a number', () => {
    const page = pageStreamLog(
      log,
      { fromOffset: Number.NaN },
      StreamTopics,
      JSON.parse,
    );

    expect(page.entries[0]?.offset).toBe(10);
    expect(page.nextOffset).toBe(16);
  });
});
