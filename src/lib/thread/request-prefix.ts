import { fnv1a32, stableStringify } from '../run-timeline/fingerprint.ts';
import type { SidecarGuidance } from '../sidecar/guidance.ts';
import type { SerializableToolDefinition } from '../types.ts';
import type { ThreadLineage } from './lineage.ts';

/**
 * What a model call sends ahead of the thread. The thread's messages do not
 * hold it, so it is kept beside them for a reader that has to send the thread
 * again once the execution is gone.
 */
export interface RequestPrefix {
  systemPrompt?: unknown;
  tools: SerializableToolDefinition[];
  /** What the agent's sidecar was told besides; kept so an analysis after the run is told the same. */
  sidecar?: SidecarGuidance;
}

/** By fingerprint, so a thread continued with the same prompt keeps one copy. */
export type RequestPrefixes = Record<string, RequestPrefix>;

export function requestPrefixFingerprint(prefix: RequestPrefix): string {
  const json = stableStringify(prefix);
  return `${fnv1a32(json)}-${json.length}`;
}

/**
 * A fork's copy of its source's prefixes goes once the fork's own ledger
 * replaces its source's.
 */
export function namedRequestPrefixes(
  prefixes: RequestPrefixes | undefined,
  ledger: ThreadLineage | undefined,
): RequestPrefixes | undefined {
  if (!prefixes || !ledger) return undefined;
  const kept: RequestPrefixes = {};
  for (const writer of ledger.writers) {
    const fingerprint = writer.requestPrefix;
    const prefix =
      fingerprint === undefined ? undefined : prefixes[fingerprint];
    if (fingerprint !== undefined && prefix) kept[fingerprint] = prefix;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}
