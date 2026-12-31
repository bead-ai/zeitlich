import { describe, expect, it, vi } from 'vitest';

/** What the fake stream received, by topic, plus its truncation calls. */
const { PUBLISHED, TRUNCATED } = vi.hoisted(() => ({
  PUBLISHED: [] as { topic: string; value: unknown }[],
  TRUNCATED: [] as number[],
}));

vi.mock('@temporalio/workflow-streams/workflow', () => ({
  WorkflowStream: class {
    private readonly log: unknown[] = [];
    private base = 0;
    topic(name: string) {
      return {
        publish: (value: unknown) => {
          PUBLISHED.push({ topic: name, value });
          this.log.push(value);
        },
      };
    }
    detachPollers = () => undefined;
    truncate(offset: number) {
      TRUNCATED.push(offset);
      this.log.splice(0, offset - this.base);
      this.base = offset;
    }
    getState() {
      return { log: this.log, base_offset: this.base };
    }
  },
  decodePayloadWire: (data: string) => data,
}));

vi.mock('@temporalio/workflow', () => ({
  defineQuery: (name: string) => ({ name }),
  setHandler: () => undefined,
  defaultPayloadConverter: { fromPayload: (payload: unknown) => payload },
}));

import type { ActionLogEntry } from '../action-log/types.ts';
import { createAgentStream } from './agent-stream.ts';

const entry = { id: 'wf#1', kind: 'note' } as unknown as ActionLogEntry;
const message = {
  threadId: 't1',
  messageId: 'm1',
  role: 'tool' as const,
  toolName: 'Read',
};

describe('createAgentStream', () => {
  it('publishes thread content up to the cap whole', () => {
    PUBLISHED.length = 0;
    const stream = createAgentStream({ maxThreadItemChars: 20 });

    stream.publishThreadMessage({ ...message, content: 'short' });

    expect(PUBLISHED).toEqual([
      {
        topic: 'thread',
        value: {
          kind: 'message',
          ...message,
          content: 'short',
          at: expect.any(String),
        },
      },
    ]);
  });

  it('swaps content over the cap for its size and a preview', () => {
    PUBLISHED.length = 0;
    const stream = createAgentStream({ maxThreadItemChars: 20 });
    const content = 'x'.repeat(5_000);

    stream.publishThreadMessage({ ...message, content });

    const [published] = PUBLISHED;
    expect(published?.value).not.toHaveProperty('content');
    expect(published?.value).toMatchObject({
      messageId: 'm1',
      truncated: {
        bytes: JSON.stringify(content).length,
        preview: JSON.stringify(content).slice(0, 2_000),
      },
    });
  });

  it('publishes only the topics it was asked for', () => {
    PUBLISHED.length = 0;
    const stream = createAgentStream({ topics: { thread: false } });

    stream.publishActionLog(entry);
    stream.publishThreadMessage({ ...message, content: 'x' });
    stream.publishThreadRewind('t1', 'm1');

    expect(PUBLISHED).toEqual([{ topic: 'action-log', value: entry }]);
  });

  it('hands continue-as-new offsets, not the log', () => {
    TRUNCATED.length = 0;
    const stream = createAgentStream();
    stream.publishActionLog(entry);
    stream.publishThreadRewind('t1', 'm1');

    const state = stream.stateForContinueAsNew();

    expect(TRUNCATED).toEqual([2]);
    expect(state).toEqual({ log: [], base_offset: 2 });
  });

  it('rejects a cap that is not a positive integer', () => {
    expect(() => createAgentStream({ maxThreadItemChars: 0 })).toThrow(
      /maxThreadItemChars/,
    );
  });
});

describe('host topics', () => {
  const hostTopics = [{ name: 'edits', maxItemChars: 20 }];

  it('publishes an item up to the topic cap whole', () => {
    PUBLISHED.length = 0;
    const stream = createAgentStream({ hostTopics: hostTopics });
    const item = { edits: ['a'] };

    stream.publish('edits', item);

    expect(PUBLISHED).toEqual([{ topic: 'edits', value: item }]);
  });

  it('fails instead of truncating an item over the topic cap', () => {
    PUBLISHED.length = 0;
    const stream = createAgentStream({ hostTopics: hostTopics });

    expect(() => stream.publish('edits', { edits: ['x'.repeat(20)] })).toThrow(
      /over its cap of 20/,
    );
    expect(PUBLISHED).toEqual([]);
  });

  it('fails on a topic it was not given', () => {
    const stream = createAgentStream({ hostTopics: hostTopics });

    expect(() => stream.publish('thread', {})).toThrow(/not a host topic/);
    expect(() => stream.publish('other', {})).toThrow(/not a host topic/);
  });

  it('rejects a host topic that clashes or has no valid cap', () => {
    expect(() =>
      createAgentStream({
        hostTopics: [{ name: 'thread', maxItemChars: 10 }],
      }),
    ).toThrow(/not an agent topic/);
    expect(() =>
      createAgentStream({ hostTopics: [...hostTopics, ...hostTopics] }),
    ).toThrow(/unique/);
    expect(() =>
      createAgentStream({ hostTopics: [{ name: 'edits', maxItemChars: 0 }] }),
    ).toThrow(/maxItemChars/);
  });
});
