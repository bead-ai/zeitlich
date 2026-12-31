import {
  copyStoredIntoSandbox,
  createSandboxSyncActivity,
  markStoredInSandbox,
} from './files.ts';
import type { Sandbox } from './types.ts';

import { beforeEach, expect, it, vi } from 'vitest';

const exec = vi.fn();
const readFileBuffer = vi.fn(async (path: string) =>
  new TextEncoder().encode(`contents of ${path}`),
);
const writeFile = vi.fn();
const sandbox = {
  exec,
  fs: { workspaceBase: '/home/user', readFileBuffer, writeFile },
} as unknown as Sandbox;
const store = vi.fn();
const sync = createSandboxSyncActivity({
  getSandbox: async () => sandbox,
  store,
  accept: (path) => !path.endsWith('.png'),
  maxFiles: 200,
  maxBytes: 500_000_000,
});
const ARGS = { sandboxId: 'sbx_1', folders: ['output', 'working-files'] };
const section = (paths: string[]) => paths.map((path) => `${path}\n`).join('');

beforeEach(() => {
  vi.clearAllMocks();
  store.mockImplementation(async (path: string) => ({
    id: `node:${path}`,
    version: 'v1',
  }));
});

it('stores the files commands made or changed in its folders, a renamed one included, marks them stored, and names the rest', async () => {
  exec.mockResolvedValueOnce({
    exitCode: 0,
    stdout: [
      // Changed since staging.
      section([
        './working-files/rows.json',
        './working-files/frame.png',
        './output/huge.csv',
        './scratch.py',
        './working-files/__pycache__/r.cpython-312.pyc',
      ]),
      '--zeitlich-section--\n',
      // Every file.
      section([
        './evidence/roles.csv',
        './working-files/rows.json',
        './working-files/frame.png',
        './output/huge.csv',
        './scratch.py',
        './working-files/kr_rows.py',
        './working-files/out/na.csv',
        './working-files/notes.md',
      ]),
      '--zeitlich-section--\n',
      // Too large to store.
      section(['./output/huge.csv']),
      '--zeitlich-section--\n',
      // Stored already.
      section(['evidence/roles.csv', 'working-files/notes.md']),
    ].join(''),
    stderr: '',
  });
  store.mockImplementation(async (path: string) =>
    path.endsWith('na.csv') ? null : { id: `node:${path}`, version: 'v1' },
  );

  expect(await sync(ARGS)).toEqual({
    fileWrites: {
      written: [
        { id: 'node:working-files/kr_rows.py', version: 'v1' },
        { id: 'node:working-files/rows.json', version: 'v1' },
      ],
      removed: [],
    },
    unsynced: [
      { path: 'output/huge.csv', reason: 'size' },
      { path: 'scratch.py', reason: 'outside' },
      { path: 'working-files/frame.png', reason: 'type' },
      { path: 'working-files/out/na.csv', reason: 'refused' },
    ],
  });
  expect(store).toHaveBeenCalledWith(
    'working-files/rows.json',
    new TextEncoder().encode('contents of /home/user/working-files/rows.json'),
    ARGS,
  );
  const marked = { exec: vi.fn(), fs: sandbox.fs };
  await markStoredInSandbox(
    marked,
    ['working-files/kr_rows.py', 'working-files/rows.json'].map((path) => ({
      path,
      content: new TextEncoder().encode(`contents of /home/user/${path}`),
    })),
  );
  expect(exec).toHaveBeenLastCalledWith(marked.exec.mock.calls[0]?.[0]);
});

it('stores nothing when the sandbox was never staged', async () => {
  exec.mockResolvedValue({ exitCode: 1, stdout: '', stderr: '' });

  expect(await sync(ARGS)).toEqual({ unsynced: [] });
  expect(store).not.toHaveBeenCalled();
});

it('marks a file stored only while it still holds what was stored', async () => {
  exec.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });

  await copyStoredIntoSandbox(sandbox, 'output/notes/plan.md', '# Notes');

  expect(writeFile).toHaveBeenCalledWith(
    '/home/user/output/notes/plan.md',
    '# Notes',
  );
  expect(exec.mock.calls.map(([command]) => command)).toEqual([
    "mkdir -p '/home/user/output/notes'",
    expect.stringContaining(
      `[ "$(sha256sum 'output/notes/plan.md' 2>/dev/null | cut -c1-64)" = `,
    ),
  ]);
});
