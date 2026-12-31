import { toApplicationFailure } from '../../errors-temporal/index.ts';

import type {
  DirentEntry,
  FileStat,
  SandboxFileSystem,
} from '../sandbox/types.ts';
import { SandboxNotSupportedError } from '../sandbox/types.ts';
import type { FileWrites } from './changes.ts';
import type { FileEntry, FileEntryMetadata, FileResolver } from './types.ts';

import { posix } from 'node:path';

/** Normalize a path against the provided workspace base. */
function normalisePath(p: string, workspaceBase = '/'): string {
  return posix.resolve(workspaceBase, p);
}

/** Return the parent directory of a normalised path ("/a/b" → "/a"). */
function parentDir(p: string): string {
  const idx = p.lastIndexOf('/');
  return idx <= 0 ? '/' : p.slice(0, idx);
}

/** An entry as a write left it; a version the write did not report is unknown. */
function rewritten<TMeta>(
  entry: FileEntry<TMeta>,
  size: number,
  version: string | undefined,
): FileEntry<TMeta> {
  const { version: _stale, ...rest } = entry;
  return {
    ...rest,
    size,
    mtime: new Date().toISOString(),
    ...(version !== undefined && { version }),
  };
}

/**
 * Collect the set of implicit directory paths from a flat file list.
 * E.g. "/a/b/c.ts" contributes "/a/b", "/a", "/".
 */
function inferDirectories(
  entries: { path: string }[],
  workspaceBase: string,
): Set<string> {
  const dirs = new Set<string>();
  dirs.add('/');
  for (const entry of entries) {
    let dir = parentDir(normalisePath(entry.path, workspaceBase));
    while (dir !== '/' && !dirs.has(dir)) {
      dirs.add(dir);
      dir = parentDir(dir);
    }
    dirs.add('/');
  }
  return dirs;
}

/**
 * Ephemeral virtual filesystem backed by a {@link FileResolver}.
 *
 * Created fresh for each tool invocation from the current workflow file tree.
 * Directory structure is inferred from file paths. Writes go straight to the
 * resolver; the instance's own view of the tree follows them for the rest of
 * the invocation, and {@link writes} reports them to the session, which
 * re-resolves its `fileTree` and counts them as the model's own.
 */
export class VirtualFileSystem<
  TCtx = unknown,
  TMeta = FileEntryMetadata,
> implements SandboxFileSystem {
  readonly workspaceBase: string;
  private readonly entries: Map<string, FileEntry<TMeta>>;
  private readonly directories: Set<string>;

  private readonly resolver: FileResolver<TCtx, TMeta>;
  private readonly ctx: TCtx;
  // The last version written of each file, by id, and the ids removed.
  private readonly written = new Map<string, string | undefined>();
  private readonly removed = new Set<string>();

  constructor(
    tree: FileEntry<TMeta>[],
    resolver: FileResolver<TCtx, TMeta>,
    ctx: TCtx,
    workspaceBase = '/',
  ) {
    this.resolver = resolver;
    this.ctx = ctx;
    this.workspaceBase = normalisePath(workspaceBase);
    this.entries = new Map(
      tree.map((entry) => [
        normalisePath(entry.path, this.workspaceBase),
        entry,
      ]),
    );
    this.directories = inferDirectories(tree, this.workspaceBase);
  }

  /** The session's context its tree was resolved with. */
  get context(): TCtx {
    return this.ctx;
  }

  /** What this instance wrote through its resolver; undefined when nothing. */
  get writes(): FileWrites | undefined {
    if (this.written.size === 0 && this.removed.size === 0) return undefined;
    return {
      written: [...this.written].map(([id, version]) => ({
        id,
        ...(version !== undefined && { version }),
      })),
      removed: [...this.removed],
    };
  }

  private recordRemoval(id: string): void {
    this.written.delete(id);
    this.removed.add(id);
  }

  /** Look up a file entry by virtual path. */
  getEntry(path: string): FileEntry<TMeta> | undefined {
    return this.entries.get(normalisePath(path, this.workspaceBase));
  }

  // --------------------------------------------------------------------------
  // Read operations — delegate to resolver lazily
  // --------------------------------------------------------------------------

  async readFile(path: string): Promise<string> {
    const entry = this.entries.get(normalisePath(path, this.workspaceBase));
    if (!entry) throw new Error(`ENOENT: no such file: ${path}`);
    return this.readEntryContent(entry);
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    const entry = this.entries.get(normalisePath(path, this.workspaceBase));
    if (!entry) throw new Error(`ENOENT: no such file: ${path}`);
    if (entry.inlineContent !== undefined) {
      return new TextEncoder().encode(entry.inlineContent);
    }
    return this.resolver.readFileBuffer(entry.id, this.ctx, entry.metadata);
  }

  /**
   * Resolve the string content for an entry, preferring inline content
   * carried on the entry itself before consulting the resolver. Used by
   * `readFile`, `appendFile`, and `cp` so all read paths agree on the
   * lookup precedence.
   */
  private readEntryContent(entry: FileEntry<TMeta>): Promise<string> {
    if (entry.inlineContent !== undefined) {
      return Promise.resolve(entry.inlineContent);
    }
    return this.resolver.readFile(entry.id, this.ctx, entry.metadata);
  }

  // --------------------------------------------------------------------------
  // Metadata operations — pure, resolved from the tree
  // --------------------------------------------------------------------------

  async exists(path: string): Promise<boolean> {
    const norm = normalisePath(path, this.workspaceBase);
    return this.entries.has(norm) || this.directories.has(norm);
  }

  async stat(path: string): Promise<FileStat> {
    const norm = normalisePath(path, this.workspaceBase);
    const entry = this.entries.get(norm);
    if (entry) {
      return {
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
        size: entry.size,
        mtime: new Date(entry.mtime),
      };
    }
    if (this.directories.has(norm)) {
      return {
        isFile: false,
        isDirectory: true,
        isSymbolicLink: false,
        size: 0,
        mtime: new Date(),
      };
    }
    throw new Error(`ENOENT: no such file or directory: ${path}`);
  }

  async readdir(path: string): Promise<string[]> {
    const norm = normalisePath(path, this.workspaceBase);
    if (!this.directories.has(norm)) {
      throw new Error(`ENOENT: no such directory: ${path}`);
    }
    const prefix = norm === '/' ? '/' : `${norm}/`;
    const names = new Set<string>();

    for (const p of this.entries.keys()) {
      if (p.startsWith(prefix)) {
        const rest = p.slice(prefix.length);
        const seg = rest.split('/')[0];
        if (seg) names.add(seg);
      }
    }
    for (const d of this.directories) {
      if (d.startsWith(prefix) && d !== norm) {
        const rest = d.slice(prefix.length);
        const seg = rest.split('/')[0];
        if (seg) names.add(seg);
      }
    }
    return [...names].sort();
  }

  async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
    const names = await this.readdir(path);
    const norm = normalisePath(path, this.workspaceBase);
    const prefix = norm === '/' ? '/' : `${norm}/`;

    return names.map((name) => {
      const full = prefix + name;
      const isFile = this.entries.has(full);
      const isDirectory = this.directories.has(full);
      return { name, isFile, isDirectory, isSymbolicLink: false };
    });
  }

  // --------------------------------------------------------------------------
  // Write operations — delegate to resolver
  // --------------------------------------------------------------------------

  async writeFile(path: string, content: string | Uint8Array): Promise<void> {
    const norm = normalisePath(path, this.workspaceBase);
    const existing = this.entries.get(norm);

    if (existing) {
      if (existing.inlineContent !== undefined) {
        throw new Error(
          `EROFS: cannot write to inline (read-only) entry: ${path}`,
        );
      }
      const { version } = await this.resolver.writeFile(
        existing.id,
        content,
        this.ctx,
        existing.metadata,
      );
      this.written.set(existing.id, version);
      const size =
        typeof content === 'string'
          ? new TextEncoder().encode(content).byteLength
          : content.byteLength;
      this.entries.set(norm, rewritten(existing, size, version));
    } else {
      const entry = await this.resolver.createFile(norm, content, this.ctx);
      this.written.set(entry.id, entry.version);
      const normalised = { ...entry, path: norm };
      this.entries.set(norm, normalised);
      this.addParentDirectories(norm);
    }
  }

  async appendFile(path: string, content: string | Uint8Array): Promise<void> {
    const norm = normalisePath(path, this.workspaceBase);
    const existing = this.entries.get(norm);

    if (!existing) {
      return this.writeFile(path, content);
    }

    if (existing.inlineContent !== undefined) {
      throw new Error(
        `EROFS: cannot append to inline (read-only) entry: ${path}`,
      );
    }

    const current = await this.readEntryContent(existing);
    const appended =
      typeof content === 'string'
        ? current + content
        : current + new TextDecoder().decode(content);
    const { version } = await this.resolver.writeFile(
      existing.id,
      appended,
      this.ctx,
      existing.metadata,
    );
    this.written.set(existing.id, version);

    const size = new TextEncoder().encode(appended).byteLength;
    this.entries.set(norm, rewritten(existing, size, version));
  }

  async mkdir(
    _path: string,
    _options?: { recursive?: boolean },
  ): Promise<void> {
    const norm = normalisePath(_path, this.workspaceBase);
    if (this.directories.has(norm)) return;

    if (_options?.recursive) {
      this.addParentDirectories(`${norm}/placeholder`);
      this.directories.add(norm);
    } else {
      const parent = parentDir(norm);
      if (!this.directories.has(parent)) {
        throw new Error(`ENOENT: no such directory: ${parent}`);
      }
      this.directories.add(norm);
    }
  }

  async rm(
    path: string,
    options?: { recursive?: boolean; force?: boolean },
  ): Promise<void> {
    const norm = normalisePath(path, this.workspaceBase);
    const entry = this.entries.get(norm);

    if (entry) {
      if (entry.inlineContent !== undefined) {
        throw new Error(
          `EROFS: cannot remove inline (read-only) entry: ${path}`,
        );
      }
      await this.resolver.deleteFile(entry.id, this.ctx, entry.metadata);
      this.recordRemoval(entry.id);
      this.entries.delete(norm);
      return;
    }

    if (this.directories.has(norm)) {
      if (!options?.recursive) {
        throw new Error(`EISDIR: is a directory (use recursive): ${path}`);
      }
      const prefix = norm === '/' ? '/' : `${norm}/`;
      for (const [p, e] of this.entries) {
        if (p.startsWith(prefix)) {
          if (e.inlineContent !== undefined) {
            throw new Error(
              `EROFS: cannot remove inline (read-only) entry: ${p}`,
            );
          }
          await this.resolver.deleteFile(e.id, this.ctx, e.metadata);
          this.recordRemoval(e.id);
          this.entries.delete(p);
        }
      }
      for (const d of this.directories) {
        if (d.startsWith(prefix)) this.directories.delete(d);
      }
      this.directories.delete(norm);
      return;
    }

    if (!options?.force) {
      throw new Error(`ENOENT: no such file or directory: ${path}`);
    }
  }

  async cp(
    src: string,
    dest: string,
    _options?: { recursive?: boolean },
  ): Promise<void> {
    const normSrc = normalisePath(src, this.workspaceBase);
    const normDest = normalisePath(dest, this.workspaceBase);

    const entry = this.entries.get(normSrc);
    if (entry) {
      const content = await this.readEntryContent(entry);
      await this.writeFile(normDest, content);
      return;
    }

    if (!this.directories.has(normSrc)) {
      throw new Error(`ENOENT: no such file or directory: ${src}`);
    }
    if (!_options?.recursive) {
      throw new Error(`EISDIR: is a directory (use recursive): ${src}`);
    }

    const prefix = normSrc === '/' ? '/' : `${normSrc}/`;
    for (const [p, e] of this.entries) {
      if (p.startsWith(prefix)) {
        const relative = p.slice(normSrc.length);
        const content = await this.readEntryContent(e);
        await this.writeFile(normDest + relative, content);
      }
    }
  }

  async mv(src: string, dest: string): Promise<void> {
    await this.cp(src, dest, { recursive: true });
    await this.rm(src, { recursive: true });
  }

  // --------------------------------------------------------------------------
  // Unsupported
  // --------------------------------------------------------------------------

  async readlink(_path: string): Promise<string> {
    throw toApplicationFailure(new SandboxNotSupportedError('readlink'));
  }

  resolvePath(base: string, path: string): string {
    return posix.resolve(normalisePath(base, this.workspaceBase), path);
  }

  // --------------------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------------------

  private addParentDirectories(filePath: string): void {
    let dir = parentDir(normalisePath(filePath, this.workspaceBase));
    while (!this.directories.has(dir)) {
      this.directories.add(dir);
      dir = parentDir(dir);
    }
  }
}
