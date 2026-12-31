import type { VirtualFsOps } from './types.ts';

const capitalize = (value: string) =>
  value.charAt(0).toUpperCase() + value.slice(1);

/** `virtualFs<Scope><Op>`: the name both the worker and the workflow proxy use. */
export function virtualFsActivityName(
  scope: string,
  op: keyof VirtualFsOps,
): string {
  return `virtualFs${capitalize(scope)}${capitalize(op)}`;
}
