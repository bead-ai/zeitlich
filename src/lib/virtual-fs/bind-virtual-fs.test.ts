import { queryParentVirtualFsState } from '../activity.ts';
import { bindVirtualFs } from './bind-virtual-fs.ts';
import type { FileResolver } from './types.ts';

import type { WorkflowClient } from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../activity.ts', () => ({ queryParentVirtualFsState: vi.fn() }));

const queryState = vi.mocked(queryParentVirtualFsState);
const client = {} as WorkflowClient;
const routerContext = { threadId: 't', toolCallId: 'c', toolName: 'Read' };

const resolver: FileResolver<{ projectId: string }> = {
  resolveEntries: vi.fn(async () => [
    { id: 'f1', path: '/a.txt', size: 2, mtime: '2026-01-01', metadata: {} },
  ]),
  readFile: vi.fn(async (id, ctx) => `${id}@${ctx.projectId}`),
  readFileBuffer: vi.fn(),
  writeFile: vi.fn(async () => ({ version: 'v2' })),
  createFile: vi.fn(),
  deleteFile: vi.fn(),
};

describe('bindVirtualFs', () => {
  beforeEach(() => queryState.mockReset());

  it('reads through the resolver with the calling workflow’s tree and context', async () => {
    queryState.mockResolvedValue({
      fileTree: [
        {
          id: 'f1',
          path: '/a.txt',
          size: 2,
          mtime: '2026-01-01',
          metadata: {},
        },
      ],
      virtualFsCtx: { projectId: 'p1' },
    });
    const read = bindVirtualFs(client, resolver).wrap(
      async (args: { path: string }, { virtualFs }) => ({
        toolResponse: await virtualFs.readFile(args.path),
        data: null,
      }),
    );

    await expect(read({ path: '/a.txt' }, routerContext)).resolves.toEqual({
      toolResponse: 'f1@p1',
      data: null,
    });
  });

  it('returns what the handler wrote as the response’s file writes', async () => {
    queryState.mockResolvedValue({
      fileTree: [
        {
          id: 'f1',
          path: '/a.txt',
          size: 2,
          mtime: '2026-01-01',
          metadata: {},
        },
      ],
      virtualFsCtx: { projectId: 'p1' },
    });
    const write = bindVirtualFs(client, resolver).wrap(
      async (args: { path: string }, { virtualFs }) => {
        await virtualFs.writeFile(args.path, 'new');
        return { toolResponse: 'ok', data: null };
      },
    );

    await expect(write({ path: '/a.txt' }, routerContext)).resolves.toEqual({
      toolResponse: 'ok',
      data: null,
      fileWrites: { written: [{ id: 'f1', version: 'v2' }], removed: [] },
    });
  });

  it('fails as a non-retryable defect for a workflow without a virtual filesystem', async () => {
    queryState.mockResolvedValue({ status: 'RUNNING' });
    const failure = await bindVirtualFs(client, resolver)
      .resolve()
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ApplicationFailure);
    expect((failure as ApplicationFailure).nonRetryable).toBe(true);
  });

  it('registers the resolve activity under the name the workflow proxy calls', async () => {
    const activities = bindVirtualFs(client, resolver).activities('view');

    expect(Object.keys(activities)).toEqual(['virtualFsViewResolveFileTree']);
    await expect(
      activities.virtualFsViewResolveFileTree({ projectId: 'p1' }),
    ).resolves.toEqual({ fileTree: [expect.objectContaining({ id: 'f1' })] });
  });
});
