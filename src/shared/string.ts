/** @module Normalization helpers for bounded strings. */

export function truncateString(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

export function readNonEmptyString(
  value: unknown,
  maxLength: number,
): string | undefined {
  return typeof value === 'string' && value.length > 0
    ? truncateString(value, maxLength)
    : undefined;
}
