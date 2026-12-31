import { createInMemorySandboxes } from './sandboxes.ts';
import { createStaticVirtualFs } from './virtual-fs.ts';

import { describe, expect, it } from 'vitest';

describe('createInMemorySandboxes', () => {
  it('keeps a destroyed sandbox’s files and seeds new sandboxes from `files`', async () => {
    const sandboxes = createInMemorySandboxes({
      files: { '/seed.txt': 'seed' },
    });
    const { sandbox } = await sandboxes.provider.create();
    await sandbox.fs.mkdir('/out');
    await sandbox.fs.writeFile('/out/a.txt', 'a');

    await sandboxes.provider.destroy(sandbox.id);

    expect(sandboxes.live()).toEqual([]);
    expect(sandboxes.destroyed()).toEqual([sandbox.id]);
    expect(await sandboxes.files(sandbox.id)).toEqual({
      '/out/a.txt': 'a',
      '/seed.txt': 'seed',
    });
    expect(await sandboxes.files('never')).toBeUndefined();
  });

  it('forks binary files byte for byte', async () => {
    const sandboxes = createInMemorySandboxes();
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]);
    const { sandbox } = await sandboxes.provider.create();
    await sandbox.fs.writeFile('/image.png', bytes);

    const forked = await sandboxes.provider.fork(sandbox.id);

    expect([...(await forked.fs.readFileBuffer('/image.png'))]).toEqual([
      ...bytes,
    ]);
  });

  it('shares no bytes between a fork, its parent and buffers read back', async () => {
    const sandboxes = createInMemorySandboxes();
    const { sandbox } = await sandboxes.provider.create();
    const written = new Uint8Array([1, 2, 3]);
    await sandbox.fs.writeFile('/bin', written);
    written[0] = 9;

    const forked = await sandboxes.provider.fork(sandbox.id);
    const read = await forked.fs.readFileBuffer('/bin');
    read[1] = 9;

    expect([...(await sandbox.fs.readFileBuffer('/bin'))]).toEqual([1, 2, 3]);
    expect([...(await forked.fs.readFileBuffer('/bin'))]).toEqual([1, 2, 3]);
  });

  it('forks nested files into the new sandbox', async () => {
    const sandboxes = createInMemorySandboxes();
    const { sandbox } = await sandboxes.provider.create();
    await sandbox.fs.mkdir('/deep/er');
    await sandbox.fs.writeFile('/deep/er/file.txt', 'nested');

    const forked = await sandboxes.provider.fork(sandbox.id);

    expect(await forked.fs.readFile('/deep/er/file.txt')).toBe('nested');
    expect(sandboxes.live().sort()).toEqual([forked.id, sandbox.id].sort());
  });
});

describe('createStaticVirtualFs', () => {
  it('lists entries with fixed ids and mtimes', async () => {
    const virtualFs = createStaticVirtualFs(
      { '/b.txt': 'bb', '/a.txt': 'a' },
      { mtime: '2026-02-03T00:00:00.000Z' },
    );

    await expect(
      virtualFs.resolver.resolveEntries({ org: 'x' }),
    ).resolves.toEqual([
      {
        id: 'file:/a.txt',
        path: '/a.txt',
        size: 1,
        mtime: '2026-02-03T00:00:00.000Z',
        metadata: {},
      },
      {
        id: 'file:/b.txt',
        path: '/b.txt',
        size: 2,
        mtime: '2026-02-03T00:00:00.000Z',
        metadata: {},
      },
    ]);
    expect(virtualFs.resolveCalls).toEqual([{ org: 'x' }]);
  });

  it('keeps files independent of buffers a caller seeded or read back', async () => {
    const seed = new Uint8Array([1, 2, 3]);
    const virtualFs = createStaticVirtualFs({ '/bin': seed });

    seed[0] = 9;
    const read = await virtualFs.resolver.readFileBuffer('file:/bin', {}, {});
    read[1] = 9;

    expect([
      ...(await virtualFs.resolver.readFileBuffer('file:/bin', {}, {})),
    ]).toEqual([1, 2, 3]);
  });

  it('reflects writes, creates and deletes in files()', async () => {
    const virtualFs = createStaticVirtualFs({ '/a.txt': 'a' });

    await virtualFs.resolver.writeFile('file:/a.txt', 'aa', {}, {});
    await virtualFs.resolver.createFile('/c.txt', 'c', {});
    await virtualFs.resolver.deleteFile('file:/a.txt', {}, {});

    expect(virtualFs.files()).toEqual({ '/c.txt': 'c' });
    expect(virtualFs.text('/a.txt')).toBeUndefined();
  });

  it('restores the initial files on reset, as they were seeded', async () => {
    const seed = new Uint8Array([97]);
    const virtualFs = createStaticVirtualFs({ '/a.txt': 'a', '/bin': seed });

    await virtualFs.resolver.writeFile('file:/a.txt', 'aa', {}, {});
    await virtualFs.resolver.createFile('/c.txt', 'c', {});
    await virtualFs.resolver.resolveEntries({});
    seed[0] = 98;
    virtualFs.reset();

    expect(virtualFs.files()).toEqual({ '/a.txt': 'a', '/bin': 'a' });
    expect(virtualFs.resolveCalls).toEqual([]);
  });
});
