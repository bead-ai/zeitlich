import { emptySidecarRecord, mergeSidecarContexts } from '../sidecar/record.ts';
import type {
  PersistedThreadState,
  PersistedThreadStateChanges,
  SaveThreadStateResult,
} from '../state/types.ts';
import {
  getThreadDiscardKey,
  getThreadListKey,
  getThreadMessageDedupKey,
  getThreadMetaKey,
  getThreadStateKey,
  LEGACY_META_MARKER,
  THREAD_TTL_SECONDS,
} from './keys.ts';
import { mergeLineage, sameLineage } from './lineage.ts';
import { namedRequestPrefixes } from './request-prefix.ts';
import { applyStateChanges } from './state-changes.ts';
import type { BaseThreadManager, ThreadManagerConfig } from './types.ts';

/**
 * Atomically append only missing individual ids. The deployed per-message
 * namespace is independent of retired composite batch markers. A batch whose
 * first id was discarded is refused whole: one assistant turn can be several
 * messages, and none of a discarded turn may land.
 * KEYS[1] = list, KEYS[2..N] = message markers, KEYS[N+1] = discard marker
 * of the first message
 * ARGV[1] = TTL, ARGV[2..N] = serialised messages
 */
const APPEND_IDEMPOTENT_SCRIPT = `
if redis.call('EXISTS', KEYS[#KEYS]) == 1 then
  return 0
end
local appended = 0
for i = 2, #ARGV do
  if redis.call('EXISTS', KEYS[i]) == 0 then
    redis.call('RPUSH', KEYS[1], ARGV[i])
    appended = appended + 1
  end
  redis.call('SET', KEYS[i], '1', 'EX', tonumber(ARGV[1]))
end
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
return appended
`;

/** Replace a previously loaded message in place, or append when absent. */
const OVERWRITE_SCRIPT = `
local messages = redis.call('LRANGE', KEYS[1], 0, -1)
for i, message in ipairs(messages) do
  if message == ARGV[3] then
    redis.call('LSET', KEYS[1], i - 1, ARGV[2])
    redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
    redis.call('SET', KEYS[2], '1', 'EX', tonumber(ARGV[1]))
    return 1
  end
end
if ARGV[3] ~= '' then
  return redis.error_reply('Thread changed during message overwrite')
end
if redis.call('EXISTS', KEYS[2]) == 0 then
  redis.call('RPUSH', KEYS[1], ARGV[2])
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
  redis.call('SET', KEYS[2], '1', 'EX', tonumber(ARGV[1]))
end
return 1
`;

/**
 * Creates a generic thread manager for handling conversation state in Redis.
 * Framework-agnostic — works with any serializable message type.
 */
export function createThreadManager<T>(
  config: ThreadManagerConfig<T>,
): BaseThreadManager<T> {
  const {
    redis,
    threadId,
    key = 'messages',
    serialize = (m: T): string => JSON.stringify(m),
    deserialize = (raw: string): T => JSON.parse(raw) as T,
    idOf,
    ttlSeconds = THREAD_TTL_SECONDS,
    adapter,
  } = config;
  const redisKey = getThreadListKey(key, threadId);
  const metaKey = getThreadMetaKey(key, threadId);
  const stateKey = getThreadStateKey(key, threadId);
  const dedupKey = (id: string): string =>
    getThreadMessageDedupKey(threadId, id);
  const discardKey = (id: string): string => getThreadDiscardKey(threadId, id);
  async function clearDedupMarkers(ids: string[]): Promise<void> {
    if (ids.length > 0) await redis.del(ids.map(dedupKey));
  }

  async function readState(): Promise<PersistedThreadState | null> {
    const raw = await redis.get(stateKey);
    if (raw == null) return null;
    return JSON.parse(raw) as PersistedThreadState;
  }

  async function writeState(state: PersistedThreadState): Promise<void> {
    await redis.set(stateKey, JSON.stringify(state), { EX: ttlSeconds });
  }

  /**
   * Another execution may have written the thread meanwhile (a subagent
   * that continued it); its ledger entry must survive this save. A fork's
   * copied state still holds its source's ledger: that one is replaced.
   */
  function mergeStoredWriters(
    state: PersistedThreadState,
    storedState: PersistedThreadState | null,
  ): PersistedThreadState {
    const storedLineage = storedState?.lineage;
    if (
      !state.lineage ||
      !storedLineage ||
      !sameLineage(storedLineage, state.lineage)
    ) {
      return state;
    }
    const lineage = mergeLineage(storedLineage, state.lineage);
    // The other writer's prompt and tools go with its ledger entry.
    const requestPrefixes = namedRequestPrefixes(
      { ...storedState.requestPrefixes, ...state.requestPrefixes },
      lineage,
    );
    // So are the checks its tools asked the sidecar for.
    const storedContexts = storedState.sidecar?.contexts;
    const own = state.sidecar ?? (storedContexts && emptySidecarRecord());
    const sidecar = own && mergeSidecarContexts(storedContexts, own);
    return {
      ...state,
      lineage,
      ...(requestPrefixes && { requestPrefixes }),
      ...(sidecar && { sidecar }),
    };
  }

  async function appendIdempotently(messages: T[]): Promise<number> {
    if (!idOf) throw new Error('Idempotent append requires `idOf`');
    const ids = messages.map(idOf);
    return (await redis.eval(APPEND_IDEMPOTENT_SCRIPT, {
      keys: [redisKey, ...ids.map(dedupKey), discardKey(ids[0])],
      arguments: [String(ttlSeconds), ...messages.map(serialize)],
    })) as number;
  }

  async function truncateFromId(messageId: string): Promise<void> {
    await assertThreadExists();
    if (!idOf) {
      throw new Error(
        'truncateFromId requires the thread manager to be configured with `idOf`',
      );
    }
    const data = await redis.lRange(redisKey, 0, -1);
    let idx = -1;
    const removedIds: string[] = [];
    for (let i = 0; i < data.length; i++) {
      const raw = data[i];
      if (raw === undefined) continue;
      const id = idOf(deserialize(raw));
      if (idx === -1 && id === messageId) idx = i;
      if (idx !== -1) removedIds.push(id);
    }
    if (idx === -1) return;
    if (idx === 0) {
      await redis.del(redisKey);
      await redis.expire(metaKey, ttlSeconds);
    } else {
      await redis.lTrim(redisKey, 0, idx - 1);
      await redis.expire(redisKey, ttlSeconds);
    }
    // Clear dedup markers for the removed messages so that a rewind
    // retry which reuses the same ids (e.g. the same assistantId) can
    // re-append without the idempotent-append Lua script treating it
    // as a duplicate.
    if (removedIds.length > 0) {
      await clearDedupMarkers(removedIds);
    }
  }

  async function assertThreadExists(): Promise<void> {
    const exists = await redis.exists(metaKey);
    if (!exists) {
      throw new Error(`Thread "${threadId}" (key: ${key}) does not exist`);
    }
  }

  return {
    async initialize(): Promise<void> {
      if (idOf) {
        const existing = await redis.lRange(redisKey, 0, -1);
        if (existing.length > 0) {
          await clearDedupMarkers(
            existing.map((raw) => idOf(deserialize(raw))),
          );
        }
      }
      await redis.del(redisKey);
      await redis.set(metaKey, adapter ?? LEGACY_META_MARKER, {
        EX: ttlSeconds,
      });
    },

    async load(): Promise<T[]> {
      await assertThreadExists();
      const data = await redis.lRange(redisKey, 0, -1);
      return data.map(deserialize);
    },

    async append(
      messages: T[],
      options?: { overwrite?: boolean },
    ): Promise<void> {
      if (messages.length === 0) return;
      await assertThreadExists();

      if (options?.overwrite) {
        if (!idOf) throw new Error('overwrite requires `idOf`');
        for (const message of messages) {
          const id = idOf(message);
          // New ids use the atomic append path without loading the thread.
          // A competing writer or a retry returns 0 and needs replacement.
          const appended = await appendIdempotently([message]);
          if (appended === 1) continue;
          const existing = (await redis.lRange(redisKey, 0, -1)).find(
            (raw) => idOf(deserialize(raw)) === id,
          );
          await redis.eval(OVERWRITE_SCRIPT, {
            keys: [redisKey, dedupKey(id)],
            arguments: [String(ttlSeconds), serialize(message), existing ?? ''],
          });
        }
        return;
      }

      if (idOf) {
        await appendIdempotently(messages);
      } else {
        await redis.rPush(redisKey, messages.map(serialize));
        await redis.expire(redisKey, ttlSeconds);
      }
    },

    async fork(newThreadId: string): Promise<BaseThreadManager<T>> {
      await assertThreadExists();
      if (newThreadId === threadId) {
        throw new Error(
          `Thread "${threadId}" (key: ${key}) cannot fork onto itself`,
        );
      }
      const data = await redis.lRange(redisKey, 0, -1);
      const stateRaw = await redis.get(stateKey);
      const forked = createThreadManager({
        ...config,
        threadId: newThreadId,
      });
      await forked.initialize();
      if (data.length > 0) {
        await forked.append(data.map(deserialize));
      }
      if (stateRaw != null) {
        const newStateKey = getThreadStateKey(key, newThreadId);
        await redis.set(newStateKey, stateRaw, { EX: ttlSeconds });
      }
      return forked;
    },

    async replaceAll(messages: T[]): Promise<void> {
      await assertThreadExists();
      if (!idOf) {
        throw new Error(
          'replaceAll requires the thread manager to be configured with `idOf`',
        );
      }
      const existing = await redis.lRange(redisKey, 0, -1);
      const existingIds = existing
        .map((raw) => idOf(deserialize(raw)))
        .filter((id): id is string => typeof id === 'string');
      await redis.del(redisKey);
      if (existingIds.length > 0) {
        await clearDedupMarkers(existingIds);
      }
      if (messages.length > 0) {
        await appendIdempotently(messages);
      }
      await redis.expire(metaKey, ttlSeconds);
    },

    async delete(): Promise<void> {
      if (idOf) {
        const existing = await redis.lRange(redisKey, 0, -1);
        if (existing.length > 0) {
          await clearDedupMarkers(
            existing.map((raw) => idOf(deserialize(raw))),
          );
        }
      }
      await redis.del([redisKey, metaKey, stateKey]);
    },

    async loadState(): Promise<PersistedThreadState | null> {
      return readState();
    },

    async saveState(state: PersistedThreadState): Promise<void> {
      await assertThreadExists();
      const stored = state.lineage ? await readState() : null;
      await writeState(mergeStoredWriters(state, stored));
    },

    async saveStateChanges(
      changes: PersistedThreadStateChanges,
    ): Promise<SaveThreadStateResult> {
      await assertThreadExists();
      const stored = await readState();
      const applied = applyStateChanges(stored, changes);
      if ('conflicts' in applied) return { conflicts: applied.conflicts };
      await writeState(mergeStoredWriters(applied.state, stored));
      return {};
    },

    async deleteState(): Promise<void> {
      await redis.del(stateKey);
    },

    async length(): Promise<number> {
      await assertThreadExists();
      return redis.lLen(redisKey);
    },

    truncateFromId,

    async discardFromId(messageId: string): Promise<void> {
      if (!idOf) {
        throw new Error(
          'discardFromId requires the thread manager to be configured with `idOf`',
        );
      }
      // Refused before the truncate, so a writer still holding the id cannot
      // land between the two.
      await redis.set(discardKey(messageId), '1', { EX: ttlSeconds });
      await truncateFromId(messageId);
    },
  };
}
