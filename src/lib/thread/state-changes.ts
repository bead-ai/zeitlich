import type { ActionLogSnapshot } from '../action-log/types.ts';
import { arrayFingerprint } from '../state/stored-copy.ts';
import type {
  JsonValue,
  OmittableStateField,
  PersistedThreadState,
  PersistedThreadStateChanges,
  PersistedValueChange,
} from '../state/types.ts';
import type { FileNoticeRecord } from '../virtual-fs/changes.ts';
import { namedRequestPrefixes } from './request-prefix.ts';

export function isStateChanges(
  state: PersistedThreadState | PersistedThreadStateChanges,
): state is PersistedThreadStateChanges {
  return (state as Partial<PersistedThreadStateChanges>).changes === 1;
}

const CONFLICT = Symbol('conflict');

function applyValueChange(
  current: JsonValue,
  change: PersistedValueChange,
): JsonValue | typeof CONFLICT {
  if ('value' in change) return change.value;
  const { base, length, set } = change.array;
  if (
    !Array.isArray(current) ||
    arrayFingerprint(JSON.stringify(current)) !== base
  ) {
    return CONFLICT;
  }
  const next = current.slice(0, length);
  for (const [index, item] of set) next[index] = item;
  if (next.length !== length || Object.keys(next).length !== length) {
    throw new Error(
      `Array change leaves ${length - Object.keys(next).length} of ${length} items unset`,
    );
  }
  return next;
}

function appendActionLog(
  stored: ActionLogSnapshot | undefined,
  change: NonNullable<PersistedThreadStateChanges['actionLog']>,
): ActionLogSnapshot {
  const entries = [...(stored?.entries ?? [])];
  const ids = new Set(entries.map((entry) => entry.id));
  for (const entry of change.append) {
    if (ids.has(entry.id)) continue;
    ids.add(entry.id);
    entries.push(entry);
  }
  const overflow = Math.max(0, entries.length - change.maxEntries);
  return {
    entries: entries.slice(overflow),
    dropped: Math.max((stored?.dropped ?? 0) + overflow, change.dropped),
  };
}

/**
 * The stored slice with `changes` applied, or the keys whose array changes
 * were made against a value the store no longer holds, in which case nothing
 * is applied.
 */
export function applyStateChanges(
  stored: PersistedThreadState | null,
  changes: PersistedThreadStateChanges,
): { state: PersistedThreadState } | { conflicts: string[] } {
  const base: PersistedThreadState = stored ?? { tasks: [], custom: {} };
  const conflicts: string[] = [];

  const custom = { ...base.custom };
  for (const [key, change] of Object.entries(changes.custom ?? {})) {
    if ('delete' in change) {
      delete custom[key];
      continue;
    }
    const value = applyValueChange(base.custom[key], change);
    if (value === CONFLICT) conflicts.push(key);
    else custom[key] = value;
  }

  let fileNotices = base.fileNotices;
  if (changes.fileNotices) {
    const value = applyValueChange(
      base.fileNotices as JsonValue,
      changes.fileNotices,
    );
    if (value === CONFLICT) conflicts.push('fileNotices');
    else fileNotices = value as unknown as FileNoticeRecord[];
  }
  if (conflicts.length > 0) return { conflicts };

  const lineage = changes.lineage ?? base.lineage;
  const prefixes = changes.requestPrefixes
    ? { ...base.requestPrefixes, ...changes.requestPrefixes }
    : base.requestPrefixes;
  // A fork's first save replaces its source's ledger, and the source's
  // prefixes go with it.
  const requestPrefixes =
    lineage && prefixes ? namedRequestPrefixes(prefixes, lineage) : prefixes;

  const { requestPrefixes: _stored, ...rest } = base;
  return {
    state: {
      ...rest,
      tasks: changes.tasks ?? base.tasks,
      custom,
      ...(changes.modelRoute !== undefined && {
        modelRoute: changes.modelRoute,
      }),
      ...(changes.actionLog && {
        actionLog: appendActionLog(base.actionLog, changes.actionLog),
      }),
      ...(fileNotices !== undefined && { fileNotices }),
      ...(changes.memoryNotices !== undefined && {
        memoryNotices: changes.memoryNotices,
      }),
      ...(lineage !== undefined && { lineage }),
      ...(changes.sidecar !== undefined && { sidecar: changes.sidecar }),
      ...(requestPrefixes !== undefined && { requestPrefixes }),
    },
  };
}

export function omitStateFields(
  state: PersistedThreadState | null,
  omit: readonly OmittableStateField[] | undefined,
): PersistedThreadState | null {
  if (!state || !omit?.length) return state;
  const kept: PersistedThreadState = { ...state };
  for (const field of omit) {
    if (field === 'custom') kept.custom = {};
    else delete kept[field];
  }
  return kept;
}
