import type { RunTimelineErrorHint } from '../run-timeline/types.ts';

/** What a turn was for, read off the tools it called. */
export type RunMapPhaseKind = 'explore' | 'act' | 'verify' | 'report';

export interface RunMapToolCall {
  /** The `tool.call` entry. */
  ref: string;
  tool: string;
  /** The arguments, cut to a few named fields. */
  digest: string;
  /** `pending` when no result followed the call. */
  status: 'ok' | 'error' | 'pending';
  errorHint?: RunTimelineErrorHint;
  /** The `tool.result` entry. */
  resultRef?: string;
  resultChars?: number;
}

export interface RunMapTurn {
  /** 1-based, as on the timeline's assistant entries. */
  turn: number;
  /** The assistant entry. */
  fromRef: string;
  /** The last entry before the next turn. */
  toRef: string;
  /** `none` for a turn with no tools and little text. */
  kind: RunMapPhaseKind | 'none';
  textChars: number;
  thinkingChars?: number;
  tools: RunMapToolCall[];
  /** Calls past `maxToolsPerTurn`. */
  toolsOmitted: number;
}

export interface RunMapPhase {
  kind: RunMapPhaseKind;
  fromTurn: number;
  toTurn: number;
  fromRef: string;
  toRef: string;
}

export interface RunMapIndexEntry {
  key: string;
  /** Entries holding the key, returned refs or not. */
  count: number;
  refs: string[];
}

export type RunMapIdentifierKind = 'path' | 'url' | 'id' | 'uuid' | 'quoted';

export interface RunMapIdentifier {
  kind: RunMapIdentifierKind;
  value: string;
  /** Entries mentioning the identifier, returned refs or not. */
  count: number;
  refs: string[];
}

export interface RunMapStats {
  /** Characters of the rendered map, before any wrapper for a model. */
  chars: number;
  /** Something was cut to fit the caps. */
  truncated: boolean;
  identifiersTotal: number;
  turnsKept: number;
}

/**
 * A compressed index of a run's timeline: what each turn did, where the tools,
 * errors, repeats and identifiers are. Refs name entries of the timeline it was
 * compiled from, so a reader goes from the map to the text in one step.
 */
export interface RunMap {
  v: 1;
  threadId: string;
  /** In order; the middle is left out past `maxTurns`. */
  turns: RunMapTurn[];
  turnsTotal: number;
  phases: RunMapPhase[];
  /** By tool name, most called first. */
  tools: RunMapIndexEntry[];
  /** By error hint, most frequent first. */
  errors: RunMapIndexEntry[];
  /** By call fingerprint, only calls made more than once. */
  fingerprints: RunMapIndexEntry[];
  /** Most mentioned first. */
  identifiers: RunMapIdentifier[];
  stats: RunMapStats;
}

export interface RunMapCaps {
  /** Turns kept; the middle is elided past it. */
  maxTurns: number;
  maxToolsPerTurn: number;
  maxArgDigestChars: number;
  /** Keys kept per index. */
  maxIndexKeys: number;
  maxRefsPerKey: number;
  maxIdentifiers: number;
  maxIdentifierChars: number;
  maxIdentifiersPerEntry: number;
  maxPhases: number;
  /** Bound on the rendered map; identifiers, refs and turns shrink to meet it. */
  maxTotalChars: number;
}

export const DEFAULT_RUN_MAP_CAPS: RunMapCaps = {
  maxTurns: 300,
  maxToolsPerTurn: 12,
  maxArgDigestChars: 60,
  maxIndexKeys: 100,
  maxRefsPerKey: 20,
  maxIdentifiers: 300,
  maxIdentifierChars: 120,
  maxIdentifiersPerEntry: 20,
  maxPhases: 40,
  maxTotalChars: 24_000,
};
