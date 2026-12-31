/**
 * @module Redis failures the thread activities raise.
 */

import { isObj, readString } from '../obj.ts';
import { OperationalFailure } from './failure.ts';

/**
 * Redis could not serve the command: the client is disconnected or
 * reconnecting, or the server replied that it cannot take work right now.
 * `providerCode` carries the reply token when the server sent one. A dropped
 * socket arrives as `network.transient{source:redis}` from the generic
 * classifier instead.
 */
export class RedisUnavailable extends OperationalFailure('redis.unavailable', {
  retryHint: 'transient',
}) {}

/**
 * Another writer kept a lease past the wait. An expected outcome of two
 * writers meeting, so a retry is the remedy, not an alert.
 */
export class RedisLockBusy extends OperationalFailure('redis.lock_busy') {
  readonly lockKey: string;

  constructor(lockKey: string) {
    super(`${lockKey} stayed locked by another writer`, {
      retryHint: 'transient',
    });
    this.lockKey = lockKey;
  }
}

/**
 * Leading token of a Redis error reply that means "not now, try again".
 * Matching the token is the
 * protocol discriminator, not a filter on error text.
 */
const UNAVAILABLE_REPLY_TOKENS = new Set([
  'LOADING',
  'BUSY',
  'READONLY',
  'MASTERDOWN',
  'CLUSTERDOWN',
  'TRYAGAIN',
]);

/**
 * Fixed messages of node-redis errors that mean the socket is gone:
 * `ConnectionTimeoutError`, `ClientClosedError`, `ClientOfflineError`,
 * `DisconnectsClientError`, and `AbortError`. Those classes set no `name`.
 * `Disconnects client` is what `destroy()` rejects onto a command still
 * queued when a `READONLY` reply drops the pinned client.
 */
const UNAVAILABLE_CLIENT_MESSAGES = new Set([
  'Connection timeout',
  'The client is closed',
  'The client is offline',
  'Disconnects client',
  'The command was aborted',
]);

/** A client error whose message is one of {@link UNAVAILABLE_CLIENT_MESSAGES}. */
export function redisUnavailableClient(
  error: unknown,
): RedisUnavailable | undefined {
  if (!isObj(error)) return undefined;
  const message = readString(error, 'message');
  if (message === undefined || !UNAVAILABLE_CLIENT_MESSAGES.has(message)) {
    return undefined;
  }
  return new RedisUnavailable(message);
}

function failureForReply(message: string): RedisUnavailable | undefined {
  const token = message.split(' ', 1)[0];
  if (token === undefined || !UNAVAILABLE_REPLY_TOKENS.has(token)) {
    return undefined;
  }
  return new RedisUnavailable(message, { providerCode: token });
}

/**
 * Messages to consider. A pipeline failure is one aggregate error whose own
 * text names no token; the per-command replies sit on `replies`.
 */
function replyMessages(error: unknown): readonly string[] {
  if (!isObj(error)) return [];
  const messages: string[] = [];
  const replies = error.replies;
  if (Array.isArray(replies)) {
    for (const reply of replies) {
      if (!isObj(reply)) continue;
      const message = readString(reply, 'message');
      if (message !== undefined) messages.push(message);
    }
  }
  const own = readString(error, 'message');
  if (own !== undefined) messages.push(own);
  return messages;
}

/**
 * The Redis reply, if its first token is one this process treats as
 * unavailable. A pipeline prefers `READONLY` when any queued command was
 * refused by a replica, so the caller drops the pinned client.
 */
export function redisUnavailableReply(
  error: unknown,
): RedisUnavailable | undefined {
  let first: RedisUnavailable | undefined;
  for (const message of replyMessages(error)) {
    const failure = failureForReply(message);
    if (!failure) continue;
    if (failure.providerCode === 'READONLY') return failure;
    first ??= failure;
  }
  return first;
}
