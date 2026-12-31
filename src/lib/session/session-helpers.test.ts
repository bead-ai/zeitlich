import { toSessionUsage } from '../usage.ts';
import type { FileNoticeRecord } from '../virtual-fs/changes.ts';
import type { FileEntry } from '../virtual-fs/types.ts';
import { exceededBudgetLimit } from './budget.ts';
import { createFileChangesTracker, replayFileNotices } from './file-changes.ts';
import { keepNoticesIn } from './notices.ts';
import { parseFinalOutput } from './output.ts';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

describe('exceededBudgetLimit', () => {
  const usage = (estimatedCostUsd?: number) => ({
    ...toSessionUsage(
      {
        'bedrock:claude': {
          inputTokens: 100,
          cachedReadTokens: 800,
          cachedWriteTokens: 100,
          outputTokens: 50,
        },
      },
      {},
      2,
    ),
    ...(estimatedCostUsd !== undefined && { estimatedCostUsd }),
  });

  it('counts cache reads and writes as input', () => {
    expect(exceededBudgetLimit(usage(), { maxInputTokens: 1000 })).toBe(
      'maxInputTokens',
    );
    expect(
      exceededBudgetLimit(usage(), { maxInputTokens: 1001 }),
    ).toBeUndefined();
  });

  it('adds output to input for the total', () => {
    expect(exceededBudgetLimit(usage(), { maxTotalTokens: 1050 })).toBe(
      'maxTotalTokens',
    );
  });

  it('checks cost only once the session has priced its usage', () => {
    expect(exceededBudgetLimit(usage(), { maxCostUsd: 0.01 })).toBeUndefined();
    expect(exceededBudgetLimit(usage(0.02), { maxCostUsd: 0.01 })).toBe(
      'maxCostUsd',
    );
  });

  it('is within an empty budget', () => {
    expect(exceededBudgetLimit(usage(5), {})).toBeUndefined();
  });
});

describe('parseFinalOutput', () => {
  const Verdict = z.object({
    passed: z.boolean(),
    findings: z.array(z.object({ page: z.number() })),
  });

  it('returns the parsed answer when it matches', () => {
    expect(
      parseFinalOutput('{"passed":true,"findings":[{"page":3}]}', Verdict),
    ).toEqual({
      success: true,
      data: { passed: true, findings: [{ page: 3 }] },
    });
  });

  it('names each field that does not match, by its path', () => {
    const parsed = parseFinalOutput(
      '{"passed":"yes","findings":[{"page":"3"}]}',
      Verdict,
    );

    expect(parsed.success).toBe(false);
    expect(!parsed.success && parsed.problem).toMatch(
      /passed: .*\n.*findings\.0\.page: /,
    );
  });

  it('says so when the answer is not JSON at all', () => {
    expect(parseFinalOutput('The test passed.', Verdict)).toEqual({
      success: false,
      problem: 'The answer is not valid JSON.',
    });
  });
});

describe('file changes tracking', () => {
  const entry = (path: string, size = 1): FileEntry => ({
    id: path,
    path,
    size,
    mtime: '2026-01-01T00:00:00.000Z',
    metadata: {},
  });

  const snap = ({ id, path, mtime, size }: FileEntry) => ({
    id,
    path,
    mtime,
    size,
  });

  function trackerOver(mode: 'auto' | 'manual', notices?: FileNoticeRecord[]) {
    let fileTree: FileEntry[] = [entry('/a.txt')];
    let records = notices;
    const tracker = createFileChangesTracker(
      {
        mode,
        formatFileTree: (entries) =>
          `tree:${entries.map((e) => e.path).join()}`,
        formatChanges: (changes) =>
          [
            ...changes.added.map((e) => `+${e.path}`),
            ...changes.removed.map((e) => `-${e.path}`),
            ...changes.modified.map((e) => `~${e.path}`),
          ].join(),
      },
      {
        getFileTree: () => fileTree,
        getNotices: () => records,
        setNotices: (next) => {
          records = next;
        },
      },
    );
    return {
      tracker,
      records: () => records ?? [],
      setTree: (paths: string[]) => {
        fileTree = paths.map((path) => entry(path));
      },
      add: (path: string) => {
        fileTree = [...fileTree, entry(path)];
      },
      put: (next: FileEntry) => {
        fileTree = [...fileTree.filter((e) => e.id !== next.id), next];
      },
    };
  }

  const stored = (
    path: string,
    version: string,
    mtime = 'later',
  ): FileEntry => ({
    ...entry(path),
    version,
    mtime,
  });

  it('names the files a sync left once, beside the changes, and again only when a later sync leaves one anew', () => {
    const { tracker, add } = trackerOver('auto');
    tracker.initialNotice('m0');
    const chart = { path: 'out/chart.png', reason: 'type' as const };
    const scratch = { path: 'scratch.py', reason: 'outside' as const };

    tracker.leave([chart], 't1');
    add('/b.txt');
    expect(tracker.takeNotice('m1')).toBe(
      '+/b.txt\n\n<unsynced_files>\nThese files your commands made were not stored:\nout/chart.png (type)\n</unsynced_files>',
    );
    expect(tracker.takeNotice('m2')).toBeUndefined();

    tracker.leave([chart, scratch], 't2');
    expect(tracker.takeNotice('m3')).toContain('scratch.py (outside)');
    expect(tracker.takeNotice('m3')).toBeUndefined();

    tracker.leave([scratch], 't3');
    tracker.leave([chart, scratch], 't4');
    expect(tracker.takeNotice('m4')).toBe(
      '<unsynced_files>\nThese files your commands made were not stored:\nout/chart.png (type)\n</unsynced_files>',
    );
  });

  it("leaves the model's own writes out of the next notice", () => {
    const { tracker, put, setTree } = trackerOver('auto');
    put(stored('/a.txt', 'v1'));
    tracker.initialNotice('m0');
    put(stored('/a.txt', 'v2'));
    put(entry('/b.txt'));

    tracker.learn(
      {
        written: [{ id: '/a.txt', version: 'v2' }, { id: '/b.txt' }],
        removed: [],
      },
      't1',
    );
    expect(tracker.takeNotice('m1')).toBeUndefined();

    setTree(['/b.txt']);
    tracker.learn({ written: [], removed: ['/a.txt'] }, 't2');
    expect(tracker.takeNotice('m2')).toBeUndefined();
  });

  it('records nothing for writes it already learned', () => {
    const { tracker, put, setTree, records } = trackerOver('auto');
    put(stored('/a.txt', 'v1'));
    tracker.initialNotice('m0');
    put(stored('/a.txt', 'v2'));
    const writes = {
      written: [{ id: '/a.txt', version: 'v2' }],
      removed: ['/gone.txt'],
    };
    tracker.learn(writes, 't1');
    const learned = records().length;

    tracker.learn(writes, 't2');
    setTree([]);
    tracker.learn({ written: [], removed: ['/a.txt'] }, 't3');
    tracker.learn({ written: [], removed: ['/a.txt'] }, 't4');

    expect(records()).toHaveLength(learned + 1);
  });

  it('tells a file written again after the model wrote it', () => {
    const { tracker, put } = trackerOver('auto');
    put(stored('/a.txt', 'v1'));
    tracker.initialNotice('m0');
    put(stored('/a.txt', 'v3'));

    tracker.learn(
      { written: [{ id: '/a.txt', version: 'v2' }], removed: [] },
      't1',
    );

    expect(tracker.takeNotice('m1')).toBe('~/a.txt');
  });

  it('compares versions alone when both snapshots carry one', () => {
    const { tracker, put } = trackerOver('auto');
    put(stored('/a.txt', 'v1', 'earlier'));
    tracker.initialNotice('m0');
    put(stored('/a.txt', 'v1', 'renamed-or-tagged'));

    expect(tracker.takeNotice('m1')).toBeUndefined();
  });

  it('tells a fork the writes of a turn it cut', () => {
    const source = trackerOver('auto');
    source.tracker.initialNotice('m0');
    source.add('/b.txt');
    source.tracker.learn({ written: [{ id: '/b.txt' }], removed: [] }, 't1');
    const kept = keepNoticesIn(source.records(), new Set(['m0']));

    const fork = trackerOver('auto', kept);
    fork.add('/b.txt');

    expect(fork.tracker.initialNotice('f0')).toBe('+/b.txt');
  });

  it('drops what a sync left after a turn a fork cut', () => {
    const source = trackerOver('auto');
    source.tracker.initialNotice('m0');
    source.tracker.leave([{ path: 'scratch.py', reason: 'outside' }], 't1');
    const kept = keepNoticesIn(source.records(), new Set(['m0']));

    expect(
      trackerOver('auto', kept).tracker.initialNotice('f0'),
    ).toBeUndefined();
  });

  it('tells a manual-mode notice again after a checkpoint is restored', () => {
    const { tracker, add } = trackerOver('manual');
    tracker.initialNotice('m0');
    add('/b.txt');
    tracker.arm();
    const restore = tracker.checkpoint();
    expect(tracker.takeNotice('m1')).toBe('+/b.txt');

    restore();

    expect(tracker.takeNotice('m2')).toBe('+/b.txt');
  });

  it('keeps a manual-mode notice back until armed', () => {
    const { tracker, add } = trackerOver('manual');
    tracker.initialNotice('m0');
    add('/b.txt');

    expect(tracker.takeNotice('m1')).toBeUndefined();
  });

  it('tells a forked thread only what its kept notices did not', () => {
    const source = trackerOver('auto');
    source.tracker.initialNotice('m0');
    source.add('/b.txt');
    source.tracker.takeNotice('m1');
    source.add('/c.txt');
    source.tracker.takeNotice('m2');
    const kept = keepNoticesIn(source.records(), new Set(['m0', 'm1']));

    const fork = trackerOver('auto', kept);
    fork.setTree(['/a.txt', '/b.txt', '/c.txt']);

    expect(fork.tracker.initialNotice('f0')).toBe('+/c.txt');
  });

  it('tells the whole tree when a fork cut the message that carried it', () => {
    const source = trackerOver('auto');
    source.tracker.initialNotice('m0');
    const kept = keepNoticesIn(source.records(), new Set(['other']));

    const fork = trackerOver('auto', kept);

    expect(fork.tracker.initialNotice('f0')).toBe('tree:/a.txt');
  });

  it('replayFileNotices applies removals and changes on top of the last tree', () => {
    const known = replayFileNotices([
      { messageId: 'm0', tree: [snap(entry('/a.txt')), snap(entry('/b.txt'))] },
      {
        messageId: 'm1',
        removed: ['/a.txt'],
        upserted: [snap(entry('/b.txt', 2))],
      },
      { messageId: 'm2', upserted: [snap(entry('/c.txt'))] },
    ]);

    expect(known).toEqual([
      {
        id: '/b.txt',
        path: '/b.txt',
        mtime: '2026-01-01T00:00:00.000Z',
        size: 2,
      },
      {
        id: '/c.txt',
        path: '/c.txt',
        mtime: '2026-01-01T00:00:00.000Z',
        size: 1,
      },
    ]);
    expect(replayFileNotices([])).toBeUndefined();
  });

  it('keepNoticesIn drops every record from the first one whose message was cut', () => {
    const records: FileNoticeRecord[] = [
      { tree: [] },
      { messageId: 'm1', upserted: [] },
      { messageId: 'm2', upserted: [] },
      { messageId: 'm3', upserted: [] },
    ];

    expect(keepNoticesIn(records, new Set(['m1', 'm3']))).toEqual([
      { tree: [] },
      { messageId: 'm1', upserted: [] },
    ]);
  });
});
