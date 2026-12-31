import type { FileEntry } from './types.ts';

/** What reading the tree needs of an `AgentStateManager`. */
export interface FileTreeAccessor<TMeta> {
  getFileTree(): FileEntry<TMeta>[];
}

/**
 * Check whether any file in the tree has a `metadata.mimeType` that matches
 * the given pattern.
 *
 * Patterns:
 * - Exact: `"application/pdf"`
 * - Wildcard type: `"image/*"`
 *
 * Useful for conditionally enabling tools:
 *
 * ```ts
 * { enabled: hasFileWithMimeType(stateManager, "image/*") }
 * { enabled: hasFileWithMimeType(stateManager, ["image/*", "application/pdf"]) }
 * ```
 */
export function hasFileWithMimeType<TMeta>(
  stateManager: FileTreeAccessor<TMeta>,
  pattern: string | string[],
): boolean {
  const tree = stateManager.getFileTree();
  const matchers = (Array.isArray(pattern) ? pattern : [pattern]).map(
    buildMatcher,
  );
  return tree.some((entry) => {
    const meta = entry.metadata as Record<string, unknown> | undefined;
    const mime = meta?.mimeType;
    return typeof mime === 'string' && matchers.some((m) => m(mime));
  });
}

/**
 * Return all entries whose `metadata.mimeType` matches the given pattern.
 */
export function filesWithMimeType<TMeta>(
  stateManager: FileTreeAccessor<TMeta>,
  pattern: string,
): FileEntry<TMeta>[] {
  const tree = stateManager.getFileTree();
  const match = buildMatcher(pattern);
  return tree.filter((entry) => {
    const meta = entry.metadata as Record<string, unknown> | undefined;
    const mime = meta?.mimeType;
    return typeof mime === 'string' && match(mime);
  });
}

/**
 * Check whether the tree contains a directory whose name matches the given
 * pattern. Directories are inferred from file paths.
 *
 * Patterns:
 * - Exact: `"src"`
 * - Glob with `*` wildcard: `"test*"`, `"*.generated"`
 *
 * ```ts
 * { enabled: hasDirectory(stateManager, "test*") }
 * ```
 */
export function hasDirectory<TMeta>(
  stateManager: FileTreeAccessor<TMeta>,
  pattern: string,
): boolean {
  const tree = stateManager.getFileTree();
  const match = buildGlobMatcher(pattern);
  return tree.some((entry) => {
    const segments = entry.path.split('/').filter(Boolean);
    return segments.slice(0, -1).some(match);
  });
}

/**
 * Normalise a virtual path the same way the tool handlers do
 * (`posix.resolve('/', p)`): collapse `.`/`..` and repeated slashes, drop any
 * trailing slash, and guarantee a single leading slash. Pure string work — no
 * `node:path`, so it is safe to call from Temporal workflow code (where
 * `node:` imports are externalised to `{}`).
 *
 * `"Sample 1/x.xlsx"` and `"/Sample 1/x.xlsx"` both normalise to
 * `"/Sample 1/x.xlsx"`.
 */
export function normalizeVirtualPath(p: string): string {
  const segments: string[] = [];
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  return `/${segments.join('/')}`;
}

export interface MatchFilePathsResult<TMeta> {
  matched: FileEntry<TMeta>[];
  missing: string[];
}

/**
 * Resolve a subagent's requested `filePaths` against the current file tree.
 *
 * Both sides are normalised with {@link normalizeVirtualPath}, so a model that
 * supplies `/Sample 1/x.xlsx` matches an entry stored as `Sample 1/x.xlsx`.
 */
export function matchFilePaths<TMeta>(
  fileTree: FileEntry<TMeta>[],
  filePaths: string[],
): MatchFilePathsResult<TMeta> {
  const requested = new Set(filePaths.map(normalizeVirtualPath));
  const matched = fileTree.filter((entry) =>
    requested.has(normalizeVirtualPath(entry.path)),
  );

  const treePaths = new Set(
    fileTree.map((entry) => normalizeVirtualPath(entry.path)),
  );
  const missing = [...new Set(filePaths)].filter(
    (path) => !treePaths.has(normalizeVirtualPath(path)),
  );

  return { matched, missing };
}

// ---------------------------------------------------------------------------
// Internal matchers
// ---------------------------------------------------------------------------

function buildMatcher(pattern: string): (value: string) => boolean {
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -1);
    return (v) => v.startsWith(prefix);
  }
  return (v) => v === pattern;
}

function buildGlobMatcher(pattern: string): (value: string) => boolean {
  if (!pattern.includes('*')) return (v) => v === pattern;
  const re = new RegExp(
    '^' +
      pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') +
      '$',
  );
  return (v) => re.test(v);
}
