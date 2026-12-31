import type {
  JsonValue,
  PersistedThreadState,
  PersistedThreadStateChanges,
  SaveThreadStateResult,
} from '../state/types.ts';
import type { ModelOnly } from './model-only.ts';

/** Options the thread layer passes to `SET`: a TTL in seconds, and `NX` for the thread lock. */
interface ThreadRedisSetOptions {
  EX?: number;
  condition?: 'NX';
}

/**
 * The queued half of `MULTI`, as the snapshot helpers use it: three write
 * commands and a non-transactional flush.
 */
export interface ThreadRedisPipeline {
  set(
    key: string,
    value: string,
    options?: ThreadRedisSetOptions,
  ): ThreadRedisPipeline;
  rPush(key: string, elements: string | string[]): ThreadRedisPipeline;
  expire(key: string, seconds: number): ThreadRedisPipeline;
  execAsPipeline(): Promise<unknown>;
}

/**
 * Exactly the Redis commands the thread layer issues, declared structurally so
 * the layer does not import the driver. `redis-contract.test.ts` pins that a
 * node-redis client satisfies it. Replies the layer never reads are `unknown`.
 */
export interface ThreadRedis {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    options?: ThreadRedisSetOptions,
  ): Promise<unknown>;
  del(keys: string | string[]): Promise<unknown>;
  exists(keys: string | string[]): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  lRange(key: string, start: number, stop: number): Promise<string[]>;
  rPush(key: string, elements: string | string[]): Promise<unknown>;
  lLen(key: string): Promise<number>;
  lTrim(key: string, start: number, stop: number): Promise<unknown>;
  eval(
    script: string,
    options: { keys?: string[]; arguments?: string[] },
  ): Promise<unknown>;
  multi(): ThreadRedisPipeline;
}

export interface ThreadManagerConfig<T> {
  redis: ThreadRedis;
  threadId: string;
  /** Thread key, defaults to 'messages' */
  key?: string;
  /** Custom serializer, defaults to JSON.stringify */
  serialize?: (message: T) => string;
  /** Custom deserializer, defaults to JSON.parse */
  deserialize?: (raw: string) => T;
  /**
   * Extract a unique id from a message for idempotent appends.
   * When provided, `append` uses an atomic Lua script to skip duplicate writes.
   */
  idOf?: (message: T) => string;
  /**
   * TTL (in seconds) applied to every Redis key the manager writes
   * (the list, the meta marker, the state slice, and dedup markers).
   *
   * Defaults to {@link THREAD_TTL_SECONDS} (90 days) for back-compat.
   * When the consumer pairs the thread manager with a durable cold
   * tier (see `createTieredThreadManager`), a much shorter TTL — e.g.
   * a few hours — is usually more appropriate since the cold tier is
   * the source of truth and Redis is just a hot cache.
   */
  ttlSeconds?: number;
  /**
   * Adapter id (an adapter's `ADAPTER_ID`) recorded in the thread's meta
   * key by `initialize()`, marking which message envelope the thread's
   * messages are stored in.
   *
   * A thread can only ever be read back by the adapter that wrote it, so
   * consumers that resume or fork a thread they did not create need to
   * learn its adapter before choosing one — see `resolveThreadAdapter`.
   * When omitted the marker falls back to the legacy `"1"` placeholder and
   * the thread reads as "adapter unknown".
   */
  adapter?: string;
}

/** Generic thread manager for any message type */
export interface BaseThreadManager<T> {
  /** Initialize an empty thread */
  initialize(): Promise<void>;
  /** Load all messages from the thread */
  load(): Promise<T[]>;
  /**
   * Append messages to the thread.
   * When `idOf` is configured, appends are idempotent — retries with the
   * same message ids are atomically skipped via a Redis Lua script.
   *
   * Deduplication is per message, including batches and hydrated snapshots.
   * `overwrite` replaces matching ids in place (for hook-modified results).
   */
  append(messages: T[], options?: { overwrite?: boolean }): Promise<void>;
  /**
   * Copy all messages from this thread into a new thread, leaving the
   * original intact. Returns the new thread's manager. Safe for parallel
   * forks — each call creates an independent copy.
   */
  fork(newThreadId: string): Promise<BaseThreadManager<T>>;
  /**
   * Replace the entire contents of the thread with `messages`.
   * The existing list is cleared, the new messages are appended in order,
   * and dedup markers from prior appends are cleared so future idempotent
   * appends with ids that were removed aren't silently skipped.
   *
   * Requires the thread manager to be configured with `idOf`.
   */
  replaceAll(messages: T[]): Promise<void>;
  /** Delete the thread */
  delete(): Promise<void>;
  /** Get the number of stored messages currently in the thread */
  length(): Promise<number>;
  /**
   * Truncate the thread starting at the message with id `messageId`.
   * That message and every message after it are removed. If `messageId`
   * is not present in the thread this is a no-op — useful as the
   * "truncate on entry" step of the `runAgent` activity, which becomes a
   * no-op on the first attempt and a cleanup on Temporal workflow reset
   * or in-workflow rewind retries.
   *
   * Dedup markers for removed single-message appends are also cleared so
   * that appending the same id again (e.g. the same assistant message id
   * on a rewind retry) is not silently skipped.
   *
   * Requires the thread manager to be configured with `idOf`.
   */
  truncateFromId(messageId: string): Promise<void>;
  /**
   * {@link truncateFromId}, and refuse `messageId` from now on: a later append
   * batch it leads is dropped whole. For a message whose writer may still be
   * running, such as the response of a model call that was cancelled but can
   * finish anyway; the id is never written again.
   *
   * Requires the thread manager to be configured with `idOf`.
   */
  discardFromId(messageId: string): Promise<void>;
  /**
   * Load the persisted state slice associated with this thread, or
   * `null` if none has been saved yet. Safe to call on any thread —
   * treats a missing slice as a non-error.
   */
  loadState(): Promise<PersistedThreadState | null>;
  /**
   * Overwrite the persisted state slice for this thread. The thread
   * itself must already exist (same TTL as the message list).
   */
  saveState(state: PersistedThreadState): Promise<void>;
  /**
   * Apply changes to the persisted slice. Refused, with nothing written, for
   * an array change made against a value the store no longer holds.
   */
  saveStateChanges(
    changes: PersistedThreadStateChanges,
  ): Promise<SaveThreadStateResult>;
  /** Delete just the persisted state slice, leaving messages intact. */
  deleteState(): Promise<void>;
}

/**
 * Lifecycle hooks for provider-specific thread managers.
 *
 * @typeParam TStored - The stored message envelope (e.g. StoredMessage, StoredContent)
 * @typeParam TPrepared - The SDK-native message type after preparation (e.g. BaseMessage, MessageParam, Content)
 */
export interface ThreadManagerHooks<TStored, TPrepared = TStored> {
  /** Called for each stored message before SDK-specific processing (system extraction, role merging, format conversion) */
  onPrepareMessage?: (
    message: TStored,
    index: number,
    thread: readonly TStored[],
  ) => TStored;
  /** Called for each SDK-native message after all processing, right before the payload is returned */
  onPreparedMessage?: (
    message: TPrepared,
    index: number,
    messages: readonly TPrepared[],
  ) => TPrepared;
  /**
   * One-shot list-level pre-pass applied once when a thread is forked with
   * `transform: true`. Runs before {@link onForkTransform}. May filter,
   * compact, prepend, or otherwise rewrite the whole forked thread — so the
   * returned length need not match the input length. Async, so implementations
   * may call an LLM or other I/O.
   */
  onForkPrepareThread?: (
    messages: readonly TStored[],
  ) => TStored[] | Promise<TStored[]>;
  /**
   * Per-message final pass applied once when a thread is forked with
   * `transform: true`. Runs after {@link onForkPrepareThread}. Pure 1:1 map —
   * must return a value for every input message; length cannot change. Same
   * shape as {@link onPreparedMessage}.
   */
  onForkTransform?: (
    message: TStored,
    index: number,
    messages: readonly TStored[],
  ) => TStored;
}

/**
 * Shared contract for provider-specific thread managers.
 *
 * Extends {@link BaseThreadManager} with the append operations that the
 * session layer calls via {@link ThreadOps} activities. Each adapter
 * implements this interface to translate generic append calls into
 * SDK-native stored messages.
 *
 * `appendAssistantMessage` / `appendModelContent` are intentionally NOT
 * part of this interface — they are adapter-specific and only called by
 * the model invoker inside the adapter.
 *
 * @typeParam TStored - The stored message envelope (includes id + SDK payload)
 * @typeParam TContent - SDK-native content type for human messages
 */
export interface UserMessageOptions {
  /** Text the model reads before `content` (e.g. a file-change notice); the model's only. */
  prefix?: string;
  /** ISO-8601 UTC timestamp to store on the message envelope. */
  createdAt?: string;
  /** Set when the session or the run wrote the whole message, so no reader is shown it. */
  modelOnly?: ModelOnly;
}

export interface ProviderThreadManager<
  TStored,
  TContent = string,
  TToolContent = JsonValue,
  TSystemContent = string,
> extends BaseThreadManager<TStored> {
  appendUserMessage(
    id: string,
    content: TContent,
    options?: UserMessageOptions,
  ): Promise<void>;
  appendSystemMessage(
    id: string,
    content: TSystemContent,
    createdAt?: string,
  ): Promise<void>;
  /** `prefix` is text the model reads before `content` (e.g. a file-change notice); the model's only. */
  appendToolResult(
    id: string,
    toolCallId: string,
    toolName: string,
    content: TToolContent,
    prefix?: string,
    options?: { overwrite?: boolean; createdAt?: string },
  ): Promise<void>;
}
