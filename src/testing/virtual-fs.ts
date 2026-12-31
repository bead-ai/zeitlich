/**
 * A `FileResolver` over a literal set of files, for workflows that use the
 * virtual filesystem. The entries land in the session's file tree through its
 * `resolveFileTree` activity, and tool writes come back through
 * `writeFile` / `createFile` / `deleteFile`, so a test can assert on the files
 * an agent left behind.
 */

import { createVirtualFsActivities } from '../lib/virtual-fs/manager.ts';
import type {
  FileEntry,
  FileEntryMetadata,
  FileResolver,
  PrefixedVirtualFsOps,
} from '../lib/virtual-fs/types.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Copies so a buffer a caller seeded or read back cannot change a file
// without going through `writeFile`.
const toBytes = (content: string | Uint8Array): Uint8Array =>
  typeof content === 'string' ? encoder.encode(content) : content.slice();

export interface StaticVirtualFsOptions<TMeta = FileEntryMetadata> {
  /** `mtime` stamped on every entry; fixed so `fileTree` is a literal expectation. */
  mtime?: string;
  /** Metadata for an entry; defaults to `{}`. */
  metadata?: (path: string) => TMeta;
}

export interface StaticVirtualFs<TMeta = FileEntryMetadata> {
  readonly resolver: FileResolver<unknown, TMeta>;
  /** `virtualFs<Scope>ResolveFileTree`, as the workflow's `proxyVirtualFsOps(scope)` names it. */
  createActivities<S extends string>(
    scope: S,
  ): PrefixedVirtualFsOps<S, unknown, TMeta>;
  /** Current text content by path, including the agent's own writes. */
  files(): Record<string, string>;
  text(path: string): string | undefined;
  /** The `ctx` values `resolveEntries` was called with. */
  readonly resolveCalls: unknown[];
  /** Restores the initial files and clears `resolveCalls`. */
  reset(): void;
}

export const fileEntryId = (path: string): string => `file:${path}`;

export function createStaticVirtualFs<TMeta = FileEntryMetadata>(
  initial: Record<string, string | Uint8Array>,
  options: StaticVirtualFsOptions<TMeta> = {},
): StaticVirtualFs<TMeta> {
  // Snapshot taken once, so a seed buffer the caller changes afterwards
  // reaches neither the files nor what `reset` restores.
  const snapshot = new Map<string, Uint8Array>(
    Object.entries(initial).map(([path, content]) => [path, toBytes(content)]),
  );
  const files = new Map<string, Uint8Array>(
    [...snapshot].map(([path, bytes]) => [path, bytes.slice()]),
  );
  const mtime = options.mtime ?? '2026-01-01T00:00:00.000Z';
  const metadataOf =
    options.metadata ?? ((): TMeta => ({}) as unknown as TMeta);
  const resolveCalls: unknown[] = [];

  const pathOf = (id: string): string => {
    const path = id.startsWith('file:') ? id.slice('file:'.length) : id;
    if (!files.has(path)) {
      throw new Error(`Static virtual fs: no file with id "${id}"`);
    }
    return path;
  };

  const entryOf = (path: string): FileEntry<TMeta> => ({
    id: fileEntryId(path),
    path,
    size: files.get(path)?.length ?? 0,
    mtime,
    metadata: metadataOf(path),
  });

  const resolver: FileResolver<unknown, TMeta> = {
    async resolveEntries(context) {
      resolveCalls.push(context);
      return [...files.keys()].sort().map(entryOf);
    },
    async readFile(id) {
      return decoder.decode(files.get(pathOf(id)));
    },
    async readFileBuffer(id) {
      return (files.get(pathOf(id)) as Uint8Array).slice();
    },
    async writeFile(id, content) {
      files.set(pathOf(id), toBytes(content));
      return {};
    },
    async createFile(path, content) {
      files.set(path, toBytes(content));
      return entryOf(path);
    },
    async deleteFile(id) {
      files.delete(pathOf(id));
    },
  };

  return {
    resolver,
    createActivities: (scope) => createVirtualFsActivities(resolver, scope),
    files: () =>
      Object.fromEntries(
        [...files.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([path, bytes]) => [path, decoder.decode(bytes)]),
      ),
    text: (path) => {
      const bytes = files.get(path);
      return bytes && decoder.decode(bytes);
    },
    resolveCalls,
    reset: () => {
      files.clear();
      for (const [path, bytes] of snapshot) files.set(path, bytes.slice());
      resolveCalls.length = 0;
    },
  };
}
