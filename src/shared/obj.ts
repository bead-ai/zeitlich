/** @module Safe property readers for unknown JavaScript objects. */

export type Obj = Record<string, unknown>;

export function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null;
}

export function readString(obj: Obj, key: string): string | undefined {
  const value = obj[key];
  return typeof value === 'string' ? value : undefined;
}

export function readNumber(obj: Obj, key: string): number | undefined {
  const value = obj[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}
