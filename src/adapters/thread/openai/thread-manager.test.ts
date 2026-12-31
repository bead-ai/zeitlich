import { createFakeRedis } from '../../../lib/thread/test-utils.ts';
import {
  createOpenAiThreadManager,
  type StoredItem,
} from './thread-manager.ts';

import { describe, expect, it } from 'vitest';

async function preparedInput(items: StoredItem[]): Promise<unknown[]> {
  const thread = createOpenAiThreadManager({
    redis: createFakeRedis(),
    threadId: 'thread-1',
  });
  await thread.initialize();
  await thread.append(items);
  return (await thread.prepareForInvocation()).input;
}

const userItem = (content: unknown): StoredItem =>
  ({ id: 'm-1', item: { role: 'user', content } }) as StoredItem;

describe('prepareForInvocation — Converse content', () => {
  it('renames text blocks to input_text', async () => {
    expect(
      await preparedInput([userItem([{ type: 'text', text: 'hi' }])]),
    ).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    ]);
  });

  it('drops cache breakpoints', async () => {
    expect(
      await preparedInput([
        userItem([
          { type: 'text', text: 'before' },
          { type: 'cachePoint' },
          { type: 'text', text: 'after' },
        ]),
      ]),
    ).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'before' },
          { type: 'input_text', text: 'after' },
        ],
      },
    ]);
  });

  it('passes blocks already in the API vocabulary, string content and content-less items through', async () => {
    const call = {
      id: 'm-2',
      item: {
        type: 'function_call',
        call_id: 'c-1',
        name: 'write_file',
        arguments: '{}',
      },
    } as unknown as StoredItem;

    expect(
      await preparedInput([
        userItem([{ type: 'input_text', text: 'kept' }]),
        call,
        { id: 'm-3', item: { role: 'user', content: 'plain' } } as StoredItem,
      ]),
    ).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'kept' }] },
      call.item,
      { role: 'user', content: 'plain' },
    ]);
  });
});
