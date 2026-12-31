import { createAnthropicAdapter } from './activities.ts';
import { ADAPTER_ID } from './adapter-id.ts';
import type { StoredMessage } from './thread-manager.ts';

import { describe, expect, it, vi } from 'vitest';

function createMockRedis(stored: StoredMessage[]) {
  return {
    exists: vi.fn().mockResolvedValue(1),
    get: vi.fn().mockResolvedValue(null),
    lRange: vi.fn().mockResolvedValue(stored.map((m) => JSON.stringify(m))),
    lTrim: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
    set: vi.fn().mockResolvedValue('OK'),
    rPush: vi.fn().mockResolvedValue(1),
    expire: vi.fn().mockResolvedValue(1),
    eval: vi.fn().mockResolvedValue(1),
  };
}

const META_KEY = 'messages:meta:thread:thread-1';

describe('createAnthropicAdapter — TTL propagation', () => {
  it('forwards adapter ttlSeconds to thread-op writes', async () => {
    const redis = createMockRedis([]);
    const adapter = createAnthropicAdapter({
      redis: redis as never,
      ttlSeconds: 3600,
    });
    const acts = adapter.createActivities() as unknown as Record<
      string,
      (threadId: string, threadKey?: string) => Promise<void>
    >;
    const initialize = Object.entries(acts).find(([k]) =>
      k.endsWith('InitializeThread'),
    )?.[1];
    if (!initialize) throw new Error('initializeThread activity not found');

    await initialize('thread-1');

    expect(redis.set).toHaveBeenCalledWith(META_KEY, ADAPTER_ID, { EX: 3600 });
  });
});
