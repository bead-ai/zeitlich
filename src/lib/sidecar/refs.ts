import type { SidecarRefKind } from './guidance.ts';
import { MAX_FINDING_REFS, type RunFindingRef } from './types.ts';

/** Between the parts of a reference as the sidecar writes it: its kind, its id, then what it is within. */
export const REF_SEPARATOR = '|';

// A name may hold a semicolon, so one only ends a reference where the next
// begins, with a kind in snake_case and its separator.
const BETWEEN_REFS = /\n|;(?=\s*(?:$|[a-z][a-z0-9_]*\s*\|))/;

const keptId = (
  { pattern }: SidecarRefKind,
  submitted: string | undefined,
): string | undefined => {
  const id = submitted?.trim() || undefined;
  if (id === undefined || pattern === undefined) return id;
  const match = new RegExp(pattern).exec(id);
  return match ? (match[1] ?? match[0]) : undefined;
};

/** The references written `kind | id | within | …; kind | id | …`, of a kind the agent declared, each kept once; one whose id does not fit its kind's pattern is dropped. */
export function findingRefs(
  refs: string,
  kinds: readonly SidecarRefKind[] = [],
): RunFindingRef[] {
  const seen = new Set<string>();
  const read = refs.split(BETWEEN_REFS).flatMap((submitted) => {
    const [kindId, submittedId, ...places] = submitted
      .split(REF_SEPARATOR)
      .map((part) => part.trim());
    const kind = kinds.find((known) => known.id === kindId);
    const id = kind && keptId(kind, submittedId);
    if (!kind || id === undefined) return [];
    const within = places.filter(Boolean);
    const ref = { kind: kind.id, id, ...(within.length > 0 && { within }) };
    const key = JSON.stringify(ref);
    if (seen.has(key)) return [];
    seen.add(key);
    return [ref];
  });
  return read.slice(0, MAX_FINDING_REFS);
}
