/** @module Stable identifiers for correlating errors across boundaries. */

import { isObj, readString } from '../obj.ts';

const ERROR_ID_KEY = 'errorId';

interface RandomUuidSource {
  readonly crypto?: { readonly randomUUID?: () => string };
}

function generateErrorId(): string {
  const cryptoApi = (globalThis as RandomUuidSource).crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  let id = '';
  for (let i = 0; i < 32; i++) {
    id += Math.floor(Math.random() * 16).toString(16);
  }
  return id;
}

export function readErrorId(target: unknown): string | undefined {
  if (!isObj(target)) return undefined;
  const value = readString(target, ERROR_ID_KEY);
  return value && value.length > 0 ? value : undefined;
}

/**
 * Returns the error id already on `target`, or stamps a new one and returns
 * it. Idempotent across nested boundaries. Never throws: a frozen or sealed
 * target keeps the id off the object, and the caller still gets the id to log.
 */
export function stampErrorId(target: unknown): string {
  const existing = readErrorId(target);
  if (existing) return existing;
  const errorId = generateErrorId();
  if (isObj(target)) {
    try {
      Object.defineProperty(target, ERROR_ID_KEY, {
        value: errorId,
        enumerable: true,
        configurable: true,
        writable: false,
      });
    } catch {
      // Non-extensible target: the id is returned but not attached.
    }
  }
  return errorId;
}
