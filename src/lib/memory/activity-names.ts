import type { MemoryOps } from './types.ts';

const capitalize = (value: string) =>
  value.charAt(0).toUpperCase() + value.slice(1);

/** `memory<Scope><Op>`: the name both the worker and the workflow proxy use. */
export function memoryActivityName(scope: string, op: keyof MemoryOps): string {
  return `memory${capitalize(scope)}${capitalize(op)}`;
}
