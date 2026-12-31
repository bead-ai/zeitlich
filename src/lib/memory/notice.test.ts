import { keepNoticesIn } from '../session/notices.ts';
import { memoryNotice } from './notice.ts';
import type { MemoryFile, MemoryNoticeRecord } from './types.ts';

import { describe, expect, it } from 'vitest';

const file = (id: string, version: string, text = `${id} ${version}`) =>
  ({ id, path: `memory/${id}/MEMORY.md`, version, text }) satisfies MemoryFile;

const told = (
  messageId: string,
  ...files: MemoryFile[]
): MemoryNoticeRecord => ({
  messageId,
  files: files.map(({ id, path, version }) => ({ id, path, version })),
});

describe('memoryNotice', () => {
  it('shows a thread never told every file, and records them', () => {
    const notice = memoryNotice({
      set: { files: [file('organization', 'v1'), file('control', 'v1')] },
      records: undefined,
      messageId: 'm1',
    });

    expect(notice?.text).toContain('<memory>');
    expect(notice?.text).toContain(
      '<memory_file path="memory/organization/MEMORY.md">\norganization v1\n</memory_file>',
    );
    expect(notice?.text).toContain('control v1');
    expect(notice?.record).toEqual(
      told('m1', file('organization', 'v1'), file('control', 'v1')),
    );
  });

  it('tells a thread nothing when what it was told is unchanged', () => {
    const set = { files: [file('organization', 'v1')] };
    expect(
      memoryNotice({
        set,
        records: [told('m1', ...set.files)],
        messageId: 'm2',
      }),
    ).toBeUndefined();
  });

  it('tells a thread only the files whose version changed or that are new', () => {
    const notice = memoryNotice({
      set: {
        files: [
          file('organization', 'v1'),
          file('control', 'v2'),
          file('you', 'v1'),
        ],
      },
      records: [told('m1', file('organization', 'v1'), file('control', 'v1'))],
      messageId: 'm2',
    });

    expect(notice?.text).toContain('<memory_changes>');
    expect(notice?.text).toContain('control v2');
    expect(notice?.text).toContain('you v1');
    expect(notice?.text).not.toContain('organization v1');
    expect(notice?.record.files.map((entry) => entry.id)).toEqual([
      'organization',
      'control',
      'you',
    ]);
  });

  it('lists a file the thread was told that is gone', () => {
    const notice = memoryNotice({
      set: { files: [file('organization', 'v1')] },
      records: [told('m1', file('organization', 'v1'), file('control', 'v1'))],
      messageId: 'm2',
    });

    expect(notice?.text).toContain(
      'These no longer apply:\nmemory/control/MEMORY.md',
    );
    expect(notice?.record).toEqual(told('m2', file('organization', 'v1')));
  });

  it('tells a thread a file moved without a text change, under both paths', () => {
    const moved = { ...file('control', 'v1'), path: 'memory/control/INDEX.md' };
    const notice = memoryNotice({
      set: { files: [moved] },
      records: [told('m1', file('control', 'v1'))],
      messageId: 'm2',
    });

    expect(notice?.text).toContain(
      '<memory_file path="memory/control/INDEX.md">',
    );
    expect(notice?.text).toContain(
      'These no longer apply:\nmemory/control/MEMORY.md',
    );
    expect(notice?.record).toEqual(told('m2', moved));
  });

  it('lists no path as gone when two files swap paths', () => {
    const before = [file('a', 'v1'), file('b', 'v1')];
    const swapped = [
      { ...before[0], path: before[1].path },
      { ...before[1], path: before[0].path },
    ] as MemoryFile[];
    const notice = memoryNotice({
      set: { files: swapped },
      records: [told('m1', ...before)],
      messageId: 'm2',
    });

    expect(notice?.text).toContain('<memory_file path="memory/a/MEMORY.md">');
    expect(notice?.text).toContain('<memory_file path="memory/b/MEMORY.md">');
    expect(notice?.text).not.toContain('These no longer apply');
  });

  it('tells nothing of an empty memory to a thread never told any', () => {
    expect(
      memoryNotice({ set: { files: [] }, records: [], messageId: 'm1' }),
    ).toBeUndefined();
  });

  it('after a fork, tells what differs from the last record it kept', () => {
    const records = [
      told('m1', file('control', 'v1')),
      told('m3', file('control', 'v2')),
    ];
    const kept = keepNoticesIn(records, new Set(['m1', 'm2']));

    const notice = memoryNotice({
      set: { files: [file('control', 'v2')] },
      records: kept,
      messageId: 'm4',
    });

    expect(notice?.text).toContain('<memory_changes>');
    expect(notice?.text).toContain('control v2');
  });

  it('after a fork that kept no record, shows every file again', () => {
    const records = [told('m1', file('control', 'v1'))];

    const notice = memoryNotice({
      set: { files: [file('control', 'v1')] },
      records: keepNoticesIn(records, new Set()),
      messageId: 'm2',
    });

    expect(notice?.text).toContain('<memory>');
  });

  it("uses the agent's own wording", () => {
    const format = {
      formatBlock: () => 'block',
      formatChanges: () => 'changes',
    };
    const set = { files: [file('control', 'v2')] };

    expect(
      memoryNotice({ set, records: [], messageId: 'm1', format })?.text,
    ).toBe('block');
    expect(
      memoryNotice({
        set,
        records: [told('m1', file('control', 'v1'))],
        messageId: 'm2',
        format,
      })?.text,
    ).toBe('changes');
  });
});
