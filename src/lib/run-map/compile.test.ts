import type { RunTimelineEntry } from '../run-timeline/types.ts';
import { compileRunMap } from './compile.ts';
import { formatRunMap } from './format.ts';

import { describe, expect, it } from 'vitest';

const assistant = (
  ref: string,
  turn: number,
  text?: string,
  thinkingChars?: number,
): RunTimelineEntry => ({
  ref,
  threadId: 't1',
  kind: 'assistant',
  turn,
  ...(text !== undefined && { text }),
  ...(thinkingChars !== undefined && { thinkingChars }),
});
const call = (
  ref: string,
  turn: number,
  tool: string,
  args: Record<string, unknown>,
  fingerprint = `${tool}:${JSON.stringify(args)}`,
): RunTimelineEntry => ({
  ref,
  threadId: 't1',
  kind: 'tool.call',
  turn,
  toolCallId: `c${ref}`,
  tool,
  args: JSON.stringify(args),
  fingerprint,
});
const result = (
  ref: string,
  turn: number,
  callRef: string,
  preview: string,
  error?: 'generic_error' | 'unknown_tool',
): RunTimelineEntry => ({
  ref,
  threadId: 't1',
  kind: 'tool.result',
  turn,
  toolCallId: `c${callRef}`,
  tool: 'Read',
  status: error ? 'error' : 'ok',
  ...(error && { errorHint: error }),
  preview,
});

const entries: RunTimelineEntry[] = [
  { ref: 'e0', threadId: 't1', kind: 'system', text: 'Be brief.' },
  { ref: 'e1', threadId: 't1', kind: 'human', text: 'Read ledger.xlsx' },
  assistant('e2', 1, 'Reading.', 40),
  call('e3', 1, 'Read', { path: 'docs/ledger.xlsx' }),
  call('e4', 1, 'Read', { path: 'docs/notes.md' }),
  result('e5', 1, 'e3', 'x'.repeat(1_200)),
  result('e6', 1, 'e4', JSON.stringify({ error: 'boom' }), 'generic_error'),
  assistant('e7', 2, 'Fixing.'),
  call('e8', 2, 'Edit', { path: 'docs/notes.md', text: 'hello' }),
  result('e9', 2, 'e8', 'ok'),
  assistant('e10', 3),
  call('e11', 3, 'Read', { path: 'docs/ledger.xlsx' }),
  result('e12', 3, 'e11', 'x'.repeat(10)),
  assistant('e13', 4, 'All done. '.repeat(40)),
];

describe('compileRunMap', () => {
  it('outlines each turn with its calls, results and kind', () => {
    const map = compileRunMap({ entries });
    expect(map.threadId).toBe('t1');
    expect(map.turnsTotal).toBe(4);
    expect(
      map.turns.map((turn) => [turn.turn, turn.fromRef, turn.toRef, turn.kind]),
    ).toEqual([
      [1, 'e2', 'e6', 'explore'],
      [2, 'e7', 'e9', 'act'],
      [3, 'e10', 'e12', 'explore'],
      [4, 'e13', 'e13', 'report'],
    ]);
    expect(map.turns[0]).toMatchObject({
      textChars: 8,
      thinkingChars: 40,
      toolsOmitted: 0,
    });
    expect(map.turns[0]?.tools).toEqual([
      {
        ref: 'e3',
        tool: 'Read',
        digest: '{path="docs/ledger.xlsx"}',
        status: 'ok',
        resultRef: 'e5',
        resultChars: 1_200,
      },
      {
        ref: 'e4',
        tool: 'Read',
        digest: '{path="docs/notes.md"}',
        status: 'error',
        errorHint: 'generic_error',
        resultRef: 'e6',
        resultChars: 16,
      },
    ]);
    expect(map.phases).toEqual([
      { kind: 'explore', fromTurn: 1, toTurn: 1, fromRef: 'e2', toRef: 'e6' },
      { kind: 'act', fromTurn: 2, toTurn: 2, fromRef: 'e7', toRef: 'e9' },
      { kind: 'explore', fromTurn: 3, toTurn: 3, fromRef: 'e10', toRef: 'e12' },
      { kind: 'report', fromTurn: 4, toTurn: 4, fromRef: 'e13', toRef: 'e13' },
    ]);
  });

  it('indexes tools, errors, repeats and identifiers by ref', () => {
    const map = compileRunMap({ entries });
    expect(map.tools).toEqual([
      { key: 'Read', count: 3, refs: ['e3', 'e4', 'e11'] },
      { key: 'Edit', count: 1, refs: ['e8'] },
    ]);
    expect(map.errors).toEqual([
      { key: 'generic_error', count: 1, refs: ['e6'] },
    ]);
    expect(map.fingerprints).toEqual([
      {
        key: 'Read:{"path":"docs/ledger.xlsx"}',
        count: 2,
        refs: ['e3', 'e11'],
      },
    ]);
    expect(map.identifiers.slice(0, 2)).toEqual([
      {
        kind: 'path',
        value: 'ledger.xlsx',
        count: 3,
        refs: ['e1', 'e3', 'e11'],
      },
      {
        kind: 'path',
        value: 'docs/ledger.xlsx',
        count: 2,
        refs: ['e3', 'e11'],
      },
    ]);
    expect(map.stats).toMatchObject({ truncated: false, turnsKept: 4 });
    expect(map.stats.chars).toBe(formatRunMap(map).length);
  });

  it('is deterministic', () => {
    expect(JSON.stringify(compileRunMap({ entries }))).toBe(
      JSON.stringify(compileRunMap({ entries })),
    );
  });

  it('leaves a call without a result pending and caps the calls per turn', () => {
    const map = compileRunMap(
      {
        entries: [
          assistant('e0', 1),
          call('e1', 1, 'A', {}),
          call('e2', 1, 'B', {}),
          call('e3', 1, 'C', {}),
        ],
      },
      { caps: { maxToolsPerTurn: 2 } },
    );
    expect(map.turns[0]?.tools.map((tool) => tool.status)).toEqual([
      'pending',
      'pending',
    ]);
    expect(map.turns[0]?.toolsOmitted).toBe(1);
    expect(map.stats.truncated).toBe(true);
  });

  it('shrinks identifiers, then refs, then the middle turns to fit the budget', () => {
    const long: RunTimelineEntry[] = [];
    for (let turn = 1; turn <= 2_000; turn++) {
      const base = (turn - 1) * 3;
      long.push(
        assistant(`e${base}`, turn, 'Looking.'),
        call(`e${base + 1}`, turn, 'Read', { path: `dir/file-${turn}.txt` }),
        result(`e${base + 2}`, turn, `e${base + 1}`, 'body'),
      );
    }
    const map = compileRunMap(
      { entries: long },
      { caps: { maxTotalChars: 6_000 } },
    );
    expect(formatRunMap(map).length).toBeLessThanOrEqual(6_000);
    expect(map.stats.chars).toBeLessThanOrEqual(6_000);
    expect(map.stats.truncated).toBe(true);
    expect(map.turnsTotal).toBe(2_000);
    expect(map.turns.length).toBeLessThan(2_000);
    expect(map.turns[0]?.turn).toBe(1);
    expect(map.turns[map.turns.length - 1]?.turn).toBe(2_000);
    expect(map.identifiers.length).toBeLessThan(map.stats.identifiersTotal);
    expect(map.tools[0]?.refs.length).toBeLessThanOrEqual(20);
  });

  it('drops calls, index keys and phases when the turn floor is still over budget', () => {
    const timelineEntries: RunTimelineEntry[] = [];
    for (let turn = 1; turn <= 4; turn++) {
      const base = (turn - 1) * 7;
      timelineEntries.push(assistant(`e${base}`, turn, 'Looking.'));
      for (let n = 0; n < 3; n++) {
        timelineEntries.push(
          call(`e${base + 1 + n * 2}`, turn, `VeryLongToolName${n}`, {
            path: `some/long/path/to/a/file-${turn}-${n}.txt`,
          }),
          result(`e${base + 2 + n * 2}`, turn, `e${base + 1 + n * 2}`, 'body'),
        );
      }
    }
    const map = compileRunMap(
      { entries: timelineEntries },
      { caps: { maxTotalChars: 200 } },
    );
    expect(map.turns).toHaveLength(4);
    expect(map.turns.every((turn) => turn.tools.length === 0)).toBe(true);
    expect(map.turns[0]?.toolsOmitted).toBe(3);
    expect(map.tools).toEqual([]);
    expect(map.phases).toEqual([]);
    expect(map.stats.truncated).toBe(true);
    expect(formatRunMap(map).length).toBeLessThanOrEqual(
      compileRunMap(
        { entries: timelineEntries },
        { caps: { maxTotalChars: 400 } },
      ).stats.chars,
    );
  });

  it('compiles an empty timeline', () => {
    expect(compileRunMap({ entries: [] })).toMatchObject({
      threadId: '',
      turns: [],
      turnsTotal: 0,
      phases: [],
      tools: [],
      stats: { truncated: false, identifiersTotal: 0 },
    });
  });
});
