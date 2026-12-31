import { fnv1a32 } from '../run-timeline/fingerprint.ts';
import type {
  JsonValue,
  PersistedThreadState,
  PersistedThreadStateChanges,
  PersistedValueChange,
} from './types.ts';

/**
 * Fingerprint of an array's JSON, which a store compares with its own copy
 * before applying a {@link PersistedArrayChange} to it.
 */
export function arrayFingerprint(json: string): string {
  return `${fnv1a32(json)}-${json.length}`;
}

const toJson = (value: unknown): string =>
  (JSON.stringify(value) as string | undefined) ?? 'null';

type StoredValue =
  { kind: 'array'; items: string[] } | { kind: 'value'; json: string };

function storedValue(value: JsonValue): StoredValue {
  return Array.isArray(value)
    ? { kind: 'array', items: value.map(toJson) }
    : { kind: 'value', json: toJson(value) };
}

/** The change from `stored` to `value`, or `undefined` when they are equal. */
function changeOf(
  stored: StoredValue | undefined,
  value: JsonValue,
): { change: PersistedValueChange; next: StoredValue } | undefined {
  if (!Array.isArray(value)) {
    const json = toJson(value);
    if (stored?.kind === 'value' && stored.json === json) return undefined;
    return { change: { value }, next: { kind: 'value', json } };
  }
  const items = value.map(toJson);
  const next: StoredValue = { kind: 'array', items };
  if (stored?.kind !== 'array') return { change: { value }, next };
  const set: [number, JsonValue][] = [];
  items.forEach((item, index) => {
    if (stored.items[index] !== item) set.push([index, value[index]]);
  });
  if (set.length === 0 && items.length === stored.items.length) {
    return undefined;
  }
  if (set.length === items.length) return { change: { value }, next };
  return {
    change: {
      array: {
        base: arrayFingerprint(`[${stored.items.join(',')}]`),
        length: items.length,
        set,
      },
    },
    next,
  };
}

export interface StoredCopy {
  /** Takes `slice` as what the store holds, dropping what was known before. */
  record(slice: PersistedThreadState | null): void;
  /** What `slice` changes in the store; `commit` once the store applied it. */
  diff(
    slice: PersistedThreadState,
    actionLogBound: number,
  ): { changes: PersistedThreadStateChanges; commit(): void };
  /** Custom keys, or `fileNotices`, whose stored value is no longer known. */
  forget(keys: readonly string[]): void;
}

/**
 * What the thread store holds for a session's thread, as far as the session
 * knows: what it loaded, then what each successful save changed. Values are
 * kept as JSON so a change is found by comparing text, item by item for an
 * array.
 */
export function createStoredCopy(): StoredCopy {
  let custom = new Map<string, StoredValue>();
  let tasks: string | undefined;
  let modelRoute: string | undefined;
  let lineage: string | undefined;
  let sidecar: string | undefined;
  let fileNotices: StoredValue | undefined;
  let memoryNotices: string | undefined;
  let actionLogIds = new Set<string>();
  let actionLogDropped = 0;
  let requestPrefixes = new Set<string>();

  const jsonOf = (value: unknown): string | undefined =>
    value === undefined ? undefined : toJson(value);

  return {
    record(stored) {
      const slice: Partial<PersistedThreadState> & {
        custom: PersistedThreadState['custom'];
      } = stored ?? { custom: {} };
      custom = new Map(
        Object.entries(slice.custom)
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => [key, storedValue(value)]),
      );
      tasks = jsonOf(slice.tasks);
      modelRoute = jsonOf(slice.modelRoute);
      lineage = jsonOf(slice.lineage);
      sidecar = jsonOf(slice.sidecar);
      fileNotices =
        slice.fileNotices && storedValue(slice.fileNotices as JsonValue);
      memoryNotices = jsonOf(slice.memoryNotices);
      actionLogIds = new Set(
        slice.actionLog?.entries.map((entry) => entry.id) ?? [],
      );
      actionLogDropped = slice.actionLog?.dropped ?? 0;
      requestPrefixes = new Set(Object.keys(slice.requestPrefixes ?? {}));
    },

    diff(slice, actionLogBound) {
      const changes: PersistedThreadStateChanges = { changes: 1 };
      const nextCustom = new Map<string, StoredValue>();

      const tasksJson = toJson(slice.tasks);
      if (tasksJson !== tasks) changes.tasks = slice.tasks;

      for (const [key, value] of Object.entries(slice.custom)) {
        if (value === undefined) continue;
        const changed = changeOf(custom.get(key), value);
        if (!changed) continue;
        changes.custom = { ...changes.custom, [key]: changed.change };
        nextCustom.set(key, changed.next);
      }
      const cleared = [...custom.keys()].filter(
        (key) => slice.custom[key] === undefined,
      );
      for (const key of cleared) {
        changes.custom = { ...changes.custom, [key]: { delete: true } };
      }

      const modelRouteJson = jsonOf(slice.modelRoute);
      if (modelRouteJson !== undefined && modelRouteJson !== modelRoute) {
        changes.modelRoute = slice.modelRoute;
      }

      const entries = slice.actionLog?.entries ?? [];
      const append = entries.filter((entry) => !actionLogIds.has(entry.id));
      const dropped = slice.actionLog?.dropped ?? 0;
      if (append.length > 0 || dropped > actionLogDropped) {
        changes.actionLog = { append, dropped, maxEntries: actionLogBound };
      }

      const notices =
        slice.fileNotices &&
        changeOf(fileNotices, slice.fileNotices as JsonValue);
      if (notices) changes.fileNotices = notices.change;
      const memoryNoticesJson = jsonOf(slice.memoryNotices);
      if (
        memoryNoticesJson !== undefined &&
        memoryNoticesJson !== memoryNotices
      ) {
        changes.memoryNotices = slice.memoryNotices;
      }

      const lineageJson = jsonOf(slice.lineage);
      if (lineageJson !== undefined && lineageJson !== lineage) {
        changes.lineage = slice.lineage;
      }
      const sidecarJson = jsonOf(slice.sidecar);
      if (sidecarJson !== undefined && sidecarJson !== sidecar) {
        changes.sidecar = slice.sidecar;
      }

      const heldPrefixes = Object.keys(slice.requestPrefixes ?? {});
      const newPrefixes = Object.entries(slice.requestPrefixes ?? {}).filter(
        ([fingerprint]) => !requestPrefixes.has(fingerprint),
      );
      if (newPrefixes.length > 0) {
        changes.requestPrefixes = Object.fromEntries(newPrefixes);
      }

      return {
        changes,
        commit() {
          tasks = tasksJson;
          for (const [key, value] of nextCustom) custom.set(key, value);
          for (const key of cleared) custom.delete(key);
          if (modelRouteJson !== undefined) modelRoute = modelRouteJson;
          // Every entry still held is stored now; an evicted one never returns.
          actionLogIds = new Set(entries.map((entry) => entry.id));
          actionLogDropped = Math.max(actionLogDropped, dropped);
          if (notices) fileNotices = notices.next;
          if (memoryNoticesJson !== undefined) {
            memoryNotices = memoryNoticesJson;
          }
          if (lineageJson !== undefined) lineage = lineageJson;
          if (sidecarJson !== undefined) sidecar = sidecarJson;
          // The store drops a prefix no ledger writer names any more, so
          // only those this slice names are known to be stored.
          requestPrefixes = new Set(heldPrefixes);
        },
      };
    },

    forget(keys) {
      for (const key of keys) {
        if (key === 'fileNotices') fileNotices = undefined;
        else custom.delete(key);
      }
    },
  };
}
