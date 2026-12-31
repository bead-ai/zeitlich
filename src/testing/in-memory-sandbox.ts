/**
 * Test-only in-memory {@link Sandbox} provider.
 *
 * Exported from `zeitlich/testing` so an agent test can stand in for a
 * production sandbox provider: pass the production provider's `id` and the
 * activities register under the names the workflow already proxies.
 *
 * The filesystem is a tiny self-contained in-memory implementation. Shell
 * execution (`exec`) is **not** implemented — it returns a stubbed successful
 * result by default and can be overridden per-provider via
 * {@link InMemorySandboxOptions.exec} for handler tests that need a canned
 * response.
 */

import { toApplicationFailure } from '../errors-temporal/index.ts';

import type {
  DirentEntry,
  ExecOptions,
  ExecResult,
  FileStat,
  Sandbox,
  SandboxCapabilities,
  SandboxCapability,
  SandboxCreateOptions,
  SandboxCreateResult,
  SandboxFileSystem,
  SandboxProvider,
  SandboxSnapshot,
} from '../lib/sandbox/types.ts';
import { SandboxNotFoundError } from '../lib/sandbox/types.ts';
import { getShortId } from '../lib/thread/id.ts';

// ============================================================================
// InMemoryFileSystem
// ============================================================================

type InitialFiles = Record<string, string | Uint8Array>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Copies so neither a caller's buffer nor one read back can change a file
// without a write, and so a fork shares no bytes with its parent.
function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === 'string'
    ? encoder.encode(content)
    : Uint8Array.from(content);
}

class FileNotFoundError extends Error {
  constructor(path: string) {
    super(`ENOENT: no such file or directory, '${path}'`);
    this.name = 'FileNotFoundError';
  }
}

/**
 * Minimal POSIX-ish in-memory filesystem implementing {@link SandboxFileSystem}.
 * All paths are resolved against the sandbox root (`/`); relative paths are
 * treated as relative to `/`.
 */
class InMemoryFileSystem implements SandboxFileSystem {
  readonly workspaceBase = '/';

  private readonly files = new Map<string, { data: Uint8Array; mtime: Date }>();
  private readonly dirs = new Set<string>(['/']);

  constructor(files?: InitialFiles) {
    if (files) {
      for (const [path, content] of Object.entries(files)) {
        this.setFile(path, content);
      }
    }
  }

  resolvePath(base: string, path: string): string {
    const combined = path.startsWith('/') ? path : `${base}/${path}`;
    const stack: string[] = [];
    for (const part of combined.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') {
        stack.pop();
        continue;
      }
      stack.push(part);
    }
    return `/${stack.join('/')}`;
  }

  private norm(path: string): string {
    return this.resolvePath('/', path);
  }

  private parentOf(path: string): string {
    const idx = path.lastIndexOf('/');
    return idx <= 0 ? '/' : path.slice(0, idx);
  }

  private baseName(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
  }

  private ensureDir(path: string): void {
    let current = path;
    while (!this.dirs.has(current)) {
      this.dirs.add(current);
      if (current === '/') break;
      current = this.parentOf(current);
    }
  }

  private setFile(path: string, content: string | Uint8Array): void {
    const p = this.norm(path);
    this.ensureDir(this.parentOf(p));
    this.dirs.delete(p);
    this.files.set(p, { data: toBytes(content), mtime: new Date() });
  }

  async readFile(path: string): Promise<string> {
    return decoder.decode(await this.readFileBuffer(path));
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    const entry = this.files.get(this.norm(path));
    if (!entry) throw new FileNotFoundError(path);
    return Uint8Array.from(entry.data);
  }

  async writeFile(path: string, content: string | Uint8Array): Promise<void> {
    this.setFile(path, content);
  }

  async appendFile(path: string, content: string | Uint8Array): Promise<void> {
    const p = this.norm(path);
    const existing = this.files.get(p)?.data ?? new Uint8Array();
    const addition = toBytes(content);
    const merged = new Uint8Array(existing.length + addition.length);
    merged.set(existing, 0);
    merged.set(addition, existing.length);
    this.setFile(p, merged);
  }

  async exists(path: string): Promise<boolean> {
    const p = this.norm(path);
    return this.files.has(p) || this.dirs.has(p);
  }

  async stat(path: string): Promise<FileStat> {
    const p = this.norm(path);
    const file = this.files.get(p);
    if (file) {
      return {
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
        size: file.data.length,
        mtime: file.mtime,
      };
    }
    if (this.dirs.has(p)) {
      return {
        isFile: false,
        isDirectory: true,
        isSymbolicLink: false,
        size: 0,
        mtime: new Date(0),
      };
    }
    throw new FileNotFoundError(path);
  }

  async mkdir(path: string, _options?: { recursive?: boolean }): Promise<void> {
    this.ensureDir(this.norm(path));
  }

  async readdir(path: string): Promise<string[]> {
    const p = this.norm(path);
    if (!this.dirs.has(p)) throw new FileNotFoundError(path);
    const names = new Set<string>();
    for (const filePath of this.files.keys()) {
      if (this.parentOf(filePath) === p) names.add(this.baseName(filePath));
    }
    for (const dirPath of this.dirs) {
      if (dirPath !== p && this.parentOf(dirPath) === p) {
        names.add(this.baseName(dirPath));
      }
    }
    return [...names].sort();
  }

  async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
    const p = this.norm(path);
    const names = await this.readdir(p);
    return names.map((name) => {
      const childPath = this.resolvePath(p, name);
      return {
        name,
        isFile: this.files.has(childPath),
        isDirectory: this.dirs.has(childPath),
        isSymbolicLink: false,
      };
    });
  }

  async rm(
    path: string,
    options?: { recursive?: boolean; force?: boolean },
  ): Promise<void> {
    const p = this.norm(path);
    if (this.files.has(p)) {
      this.files.delete(p);
      return;
    }
    if (this.dirs.has(p)) {
      const prefix = p === '/' ? '/' : `${p}/`;
      for (const filePath of [...this.files.keys()]) {
        if (filePath.startsWith(prefix)) this.files.delete(filePath);
      }
      for (const dirPath of [...this.dirs]) {
        if (dirPath === p || dirPath.startsWith(prefix))
          this.dirs.delete(dirPath);
      }
      return;
    }
    if (!options?.force) throw new FileNotFoundError(path);
  }

  async cp(
    src: string,
    dest: string,
    options?: { recursive?: boolean },
  ): Promise<void> {
    const s = this.norm(src);
    const d = this.norm(dest);
    const file = this.files.get(s);
    if (file) {
      this.setFile(d, file.data);
      return;
    }
    if (this.dirs.has(s)) {
      if (!options?.recursive) {
        throw new Error(`cannot copy directory without recursive: '${src}'`);
      }
      this.ensureDir(d);
      const prefix = `${s}/`;
      for (const [filePath, entry] of this.files) {
        if (filePath.startsWith(prefix)) {
          this.setFile(`${d}/${filePath.slice(prefix.length)}`, entry.data);
        }
      }
      return;
    }
    throw new FileNotFoundError(src);
  }

  async mv(src: string, dest: string): Promise<void> {
    await this.cp(src, dest, { recursive: true });
    await this.rm(src, { recursive: true, force: true });
  }

  async readlink(_path: string): Promise<string> {
    throw new Error('symlinks are not supported by the in-memory sandbox');
  }

  /** All known file and directory paths — used for snapshot serialisation. */
  getAllPaths(): string[] {
    return [...this.dirs, ...this.files.keys()];
  }
}

// ============================================================================
// InMemorySandbox
// ============================================================================

export interface InMemorySandboxOptions {
  /** Files every new sandbox starts with. */
  files?: InitialFiles;
  /**
   * Test hook to stub `exec`. The in-memory sandbox does not run a real
   * shell; supply this to return a canned {@link ExecResult} for handler
   * tests. Defaults to a successful no-op result.
   */
  exec?: (
    command: string,
    options?: ExecOptions,
  ) => Promise<ExecResult> | ExecResult;
}

class InMemorySandboxImpl implements Sandbox {
  readonly capabilities: SandboxCapabilities = {
    filesystem: true,
    execution: true,
    persistence: true,
  };

  readonly fs: SandboxFileSystem;

  readonly id: string;
  private readonly memFs: InMemoryFileSystem;
  private readonly options?: InMemorySandboxOptions;

  constructor(
    id: string,
    memFs: InMemoryFileSystem,
    options?: InMemorySandboxOptions,
  ) {
    this.id = id;
    this.memFs = memFs;
    this.options = options;
    this.fs = memFs;
  }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    if (this.options?.exec) {
      return this.options.exec(command, options);
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  }

  async destroy(): Promise<void> {
    // In-memory: nothing to clean up
  }

  /** Expose the underlying filesystem for snapshot serialisation */
  _getFs(): InMemoryFileSystem {
    return this.memFs;
  }
}

// ============================================================================
// InMemorySandboxProvider
// ============================================================================

/** Every file's bytes by path; what a fork copies, so binary content survives. */
async function collectFileBuffers(
  fs: InMemoryFileSystem,
): Promise<Record<string, Uint8Array>> {
  const files: Record<string, Uint8Array> = {};
  for (const path of fs.getAllPaths()) {
    const stat = await fs.stat(path);
    if (stat.isFile) files[path] = await fs.readFileBuffer(path);
  }
  return files;
}

/** Every file's text content by path, which is also the snapshot format. */
async function serializeFiles(
  fs: InMemoryFileSystem,
): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const path of fs.getAllPaths()) {
    const stat = await fs.stat(path);
    if (stat.isFile) files[path] = await fs.readFile(path);
  }
  return files;
}

/**
 * Single source of truth for the in-memory adapter's capability set. The
 * runtime `supportedCapabilities` set and the type-level `TCaps` are both
 * derived from this array, so the two surfaces cannot drift.
 */
const IN_MEMORY_CAPS = [
  'pause',
  'resume',
  'snapshot',
  'restore',
  'fork',
] as const satisfies readonly SandboxCapability[];
export type InMemoryCaps = (typeof IN_MEMORY_CAPS)[number];

export class InMemorySandboxProvider<
  TId extends string = 'inMemory',
> implements SandboxProvider<SandboxCreateOptions, Sandbox, InMemoryCaps> {
  readonly id: TId;
  readonly capabilities: SandboxCapabilities = {
    filesystem: true,
    execution: true,
    persistence: true,
  };
  readonly supportedCapabilities: ReadonlySet<InMemoryCaps> = new Set(
    IN_MEMORY_CAPS,
  );

  private readonly sandboxes = new Map<string, InMemorySandboxImpl>();
  /** Final file contents of every destroyed sandbox, so a test can read what a session left behind. */
  private readonly retained = new Map<string, Record<string, string>>();

  private readonly defaultOptions: InMemorySandboxOptions & { id?: TId };

  /**
   * `id` is used in activity names (`${id}<Scope><Op>`) and in snapshots.
   * Defaults to `inMemory`; pass a production provider's id (e.g.
   * `e2b`) to answer the proxies a production workflow builds.
   */
  constructor(defaultOptions: InMemorySandboxOptions & { id?: TId } = {}) {
    this.defaultOptions = defaultOptions;
    this.id = defaultOptions.id ?? ('inMemory' as TId);
  }

  async get(id: string): Promise<Sandbox> {
    const sandbox = this.sandboxes.get(id);
    if (!sandbox) throw toApplicationFailure(new SandboxNotFoundError(id));
    return sandbox;
  }

  /** Ids of the sandboxes currently alive. */
  live(): string[] {
    return [...this.sandboxes.keys()];
  }

  /** Ids of the sandboxes destroyed so far. */
  destroyed(): string[] {
    return [...this.retained.keys()];
  }

  /** The live sandbox, for reading or seeding files while a session runs. */
  peek(id: string): Sandbox | undefined {
    return this.sandboxes.get(id);
  }

  /**
   * Text contents by path of a sandbox, live or already destroyed.
   * `undefined` for an id this provider never created.
   */
  async filesOf(id: string): Promise<Record<string, string> | undefined> {
    const sandbox = this.sandboxes.get(id);
    if (sandbox) return serializeFiles(sandbox._getFs());
    return this.retained.get(id);
  }

  async destroy(id: string): Promise<void> {
    const sandbox = this.sandboxes.get(id);
    if (sandbox) {
      this.retained.set(id, await serializeFiles(sandbox._getFs()));
      await sandbox.destroy();
      this.sandboxes.delete(id);
    }
  }

  async pause(_sandboxId: string, _ttlSeconds?: number): Promise<void> {
    // In-memory: nothing to pause
  }

  async resume(_sandboxId: string): Promise<void> {
    // In-memory: nothing to resume
  }

  async create(options?: SandboxCreateOptions): Promise<SandboxCreateResult> {
    return {
      sandbox: this.register(options?.id ?? getShortId(), {
        ...this.defaultOptions.files,
        ...options?.initialFiles,
      }),
    };
  }

  private register(id: string, files?: InitialFiles): InMemorySandboxImpl {
    const sandbox = new InMemorySandboxImpl(
      id,
      new InMemoryFileSystem(files),
      this.defaultOptions,
    );
    this.sandboxes.set(id, sandbox);
    return sandbox;
  }

  async snapshot(
    sandboxId: string,
    _options?: SandboxCreateOptions,
  ): Promise<SandboxSnapshot> {
    const sandbox = this.sandboxes.get(sandboxId);
    if (!sandbox)
      throw toApplicationFailure(new SandboxNotFoundError(sandboxId));

    const files = await serializeFiles(sandbox._getFs());

    return {
      sandboxId,
      providerId: this.id,
      data: { files },
      createdAt: new Date().toISOString(),
    };
  }

  async fork(
    sandboxId: string,
    _options?: SandboxCreateOptions,
  ): Promise<Sandbox> {
    const sandbox = this.sandboxes.get(sandboxId);
    if (!sandbox)
      throw toApplicationFailure(new SandboxNotFoundError(sandboxId));

    return this.register(
      getShortId(),
      await collectFileBuffers(sandbox._getFs()),
    );
  }

  async restore(
    snapshot: SandboxSnapshot,
    _options?: SandboxCreateOptions,
  ): Promise<Sandbox> {
    const { files } = snapshot.data as { files: Record<string, string> };
    return this.register(snapshot.sandboxId, files);
  }

  async deleteSnapshot(_snapshot: SandboxSnapshot): Promise<void> {
    // In-memory snapshots are opaque data held by the caller — nothing to
    // delete on the provider side.
  }
}
