import type { FileEntry } from './types.ts';

interface TreeNode<T> {
  name: string;
  /** Full virtual path, e.g. "/src" for a directory or "/src/index.ts" for a file. */
  path: string;
  children: Map<string, TreeNode<T>>;
  isFile: boolean;
  /** Set on file nodes so per-file resolvers can inspect the source entry. */
  entry?: FileEntry<T>;
}

const buildTree = <T>(entries: FileEntry<T>[]): TreeNode<T> => {
  const root: TreeNode<T> = {
    name: '/',
    path: '',
    children: new Map(),
    isFile: false,
  };

  for (const entry of entries) {
    const parts = entry.path.split('/').filter(Boolean);
    let current = root;
    for (const part of parts) {
      let child = current.children.get(part);
      if (!child) {
        child = {
          name: part,
          path: `${current.path}/${part}`,
          children: new Map(),
          isFile: false,
        };
        current.children.set(part, child);
      }
      current = child;
    }
    current.isFile = current.children.size === 0;
    if (current.isFile) current.entry = entry;
  }

  return root;
};

interface PrintResolvers<T> {
  label?: (entry: FileEntry<T>) => string | undefined;
}

const printNode = <T>(
  node: TreeNode<T>,
  tab: string,
  sort: boolean,
  resolvers: PrintResolvers<T>,
): string => {
  const entries = [...node.children.values()];
  if (sort) {
    entries.sort((a, b) => {
      if (a.isFile && b.isFile) return a.name.localeCompare(b.name);
      if (a.isFile) return -1;
      if (b.isFile) return 1;
      return a.name.localeCompare(b.name);
    });
  }

  let str = '';
  for (const [i, entry] of entries.entries()) {
    const isLast = i === entries.length - 1;
    const branch = isLast ? '└─' : '├─';
    const childTab = tab + (isLast ? '   ' : '│  ');

    if (entry.isFile) {
      const suffix =
        entry.entry && resolvers.label
          ? resolvers.label(entry.entry)
          : undefined;
      str += `\n${tab}${branch} ${entry.name}${suffix ? ` [${suffix}]` : ''}`;
    } else {
      const subtree = printNode(entry, childTab, sort, resolvers);
      str += `\n${tab}${branch} ${entry.name}/${subtree}`;
    }
  }
  return str;
};

/**
 * Generates a formatted file tree string from a flat {@link FileEntry} list.
 * Directories are inferred from file paths — no filesystem access needed.
 *
 * @param entries - Flat list of file entries
 * @param opts - Optional configuration
 * @param opts.sort - Sort entries alphabetically with files first (defaults to true)
 * @param opts.skip - Called for every file entry; return `true` to omit it from the tree
 * @param opts.label - Called for every included file entry; a truthy return value is appended
 *   after the file name in brackets
 * @returns Formatted file tree string
 *
 * @example
 * ```typescript
 * const tree = formatVirtualFileTree(state.fileTree);
 * // /
 * // ├─ package.json
 * // └─ src/
 * //    ├─ index.ts
 * //    └─ utils.ts
 * ```
 *
 * @example
 * ```typescript
 * const tree = formatVirtualFileTree(state.fileTree, {
 *   skip: (entry) => entry.metadata.archived === true,
 *   label: (entry) => (entry.metadata.status === 'pending' ? 'pending' : undefined),
 * });
 * // /
 * // └─ src/
 * //    └─ index.ts [pending]
 * ```
 */
export function formatVirtualFileTree<T>(
  entries: FileEntry<T>[],
  opts: {
    sort?: boolean;
    skip?: (entry: FileEntry<T>) => boolean;
    label?: (entry: FileEntry<T>) => string | undefined;
  } = {},
): string {
  const included = opts.skip
    ? entries.filter((entry) => !opts.skip?.(entry))
    : entries;
  if (included.length === 0) {
    return 'No files available';
  }
  const sort = opts.sort ?? true;
  const root = buildTree(included);
  return `/${printNode(root, '', sort, {
    label: opts.label,
  })}`;
}
