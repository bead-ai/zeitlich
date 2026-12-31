import type { RouterContext } from '../tool-router/types.ts';
import type { VirtualFileSystem } from './filesystem.ts';

// ============================================================================
// File Entry
// ============================================================================

/** Allowed value types for file-entry metadata. */
export type FileEntryMetadata = Record<
  string,
  string | number | boolean | null
>;

/** JSON-serializable metadata for a single file in the virtual tree. */
export interface FileEntry<TMeta = FileEntryMetadata> {
  id: string;
  /** Virtual path, e.g. "/src/index.ts" */
  path: string;
  size: number;
  /** ISO-8601 date string (JSON-safe) */
  mtime: string;
  /**
   * Names the stored content: it changes whenever the content does, and
   * nothing else changes it. When two snapshots of a file both carry one,
   * change notices compare it alone, not `mtime` and `size`.
   */
  version?: string;
  metadata: TMeta;
  /**
   * Optional inline content carried directly on the entry. When present the
   * {@link VirtualFileSystem} returns this string from `readFile` /
   * `readFileBuffer` (and uses it as the source for `cp` / `appendFile`)
   * without consulting the resolver.
   *
   * Use this for files that exist purely in workflow state and have no
   * backing in the consumer's data layer (e.g. skill resources bundled at
   * session creation time). The content travels with the entry, so any tool
   * handler that builds a `VirtualFileSystem` from `fileTree` can read it.
   *
   * Read-only: entries with `inlineContent` reject in-place mutations
   * (`writeFile`, `appendFile`, `rm`, `mv` of the entry, `cp` over the
   * entry as destination). The resolver has no contract for the synthetic
   * `id` these entries carry, so attempting a mutation throws an `EROFS`
   * error instead of silently routing a doomed call through the resolver.
   */
  inlineContent?: string;
}

/** Flat list of file entries; directories are inferred from the paths. */
export type VirtualFileTree<TMeta = FileEntryMetadata> = FileEntry<TMeta>[];

// ============================================================================
// Resolver
// ============================================================================

/**
 * Consumer-provided bridge to the existing DB / S3 / CRUD layer.
 *
 * Generic over `TCtx` so every call receives workflow-level context
 * (e.g. `{ projectId: string }`) without the resolver holding state.
 *
 * Generic over `TMeta` so resolved entries carry typed metadata.
 */
export interface FileResolver<TCtx = unknown, TMeta = FileEntryMetadata> {
  /** One entry per path, and one per id. */
  resolveEntries(ctx: TCtx): Promise<FileEntry<TMeta>[]>;
  readFile(id: string, ctx: TCtx, metadata: TMeta): Promise<string>;
  readFileBuffer(id: string, ctx: TCtx, metadata: TMeta): Promise<Uint8Array>;
  /** Resolves to the version the write stored, for a resolver that keeps them. */
  writeFile(
    id: string,
    content: string | Uint8Array,
    ctx: TCtx,
    metadata: TMeta,
  ): Promise<{ version?: string }>;
  createFile(
    path: string,
    content: string | Uint8Array,
    ctx: TCtx,
  ): Promise<FileEntry<TMeta>>;
  deleteFile(id: string, ctx: TCtx, metadata: TMeta): Promise<void>;
}

// ============================================================================
// VirtualFsOps — workflow-side activity interface
// ============================================================================

/** The session's `virtualFs.ops`: how the workflow resolves its file tree. */
export interface VirtualFsOps<TCtx = unknown, TMeta = FileEntryMetadata> {
  resolveFileTree(ctx: TCtx): Promise<{
    fileTree: FileEntry<TMeta>[];
  }>;
}

/**
 * Maps generic {@link VirtualFsOps} method names to scope-prefixed names.
 *
 * @example
 * ```typescript
 * type Ops = PrefixedVirtualFsOps<"codingAgent">;
 * // → { virtualFsCodingAgentResolveFileTree: ... }
 * ```
 */
export type PrefixedVirtualFsOps<
  TPrefix extends string,
  TCtx = unknown,
  TMeta = FileEntryMetadata,
> = {
  [
    K in keyof VirtualFsOps<
      TCtx,
      TMeta
    > as `virtualFs${Capitalize<TPrefix>}${Capitalize<K & string>}`
  ]: VirtualFsOps<TCtx, TMeta>[K];
};

// ============================================================================
// Workflow State Shape
// ============================================================================

/** The part of the workflow's `AgentState` an activity's virtual filesystem is built from. */
export interface VirtualFsState<TCtx = unknown, TMeta = FileEntryMetadata> {
  fileTree: FileEntry<TMeta>[];
  virtualFsCtx: TCtx;
}

// ============================================================================
// Handler Context
// ============================================================================

/** The router context a handler wrapped by `bindVirtualFs(...).wrap` is given. */
export interface VirtualFsContext<
  TCtx = unknown,
  TMeta = FileEntryMetadata,
> extends RouterContext {
  virtualFs: VirtualFileSystem<TCtx, TMeta>;
}
