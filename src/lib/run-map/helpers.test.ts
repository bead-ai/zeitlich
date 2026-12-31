import type { RunTimelineEntry } from '../run-timeline/types.ts';
import { argDigest, formatSize } from './digest.ts';
import { formatRunMap } from './format.ts';
import { extractIdentifiers } from './identifiers.ts';
import {
  classifyTool,
  classifyTurn,
  derivePhases,
  toolNameTokens,
} from './phases.ts';
import type { RunMap, RunMapTurn } from './types.ts';

import { describe, expect, it } from 'vitest';

describe('argDigest & formatSize', () => {
  it('shows the leading keys first, then the rest, three at most', () => {
    expect(
      argDigest(
        JSON.stringify({ limit: 5, path: '/a/b', pattern: 'foo', other: 1 }),
        60,
      ),
    ).toBe('{path="/a/b", pattern="foo", limit=5, …}');
  });

  it('summarises nested values and cuts long strings', () => {
    expect(
      argDigest(
        JSON.stringify({
          items: [1, 2, 3],
          meta: { a: 1 },
          text: 'x'.repeat(50),
        }),
        80,
      ),
    ).toBe('{items=[3], meta={1}, text="x…[truncated 48 chars]…x"}');
  });

  it('cuts non-object arguments as text', () => {
    expect(argDigest('not json', 60)).toBe('not json');
    expect(argDigest('"a string"', 60)).toBe('"a string"');
    expect(argDigest('x'.repeat(100), 20)).toHaveLength(20);
  });

  it('rounds sizes to a unit', () => {
    expect(formatSize(340)).toBe('340');
    expect(formatSize(1_234)).toBe('1.2k');
    expect(formatSize(3_400_000)).toBe('3.4M');
  });
});

describe('formatRunMap', () => {
  const map: RunMap = {
    v: 1,
    threadId: 't1',
    turns: [
      {
        turn: 1,
        fromRef: 'e2',
        toRef: 'e6',
        kind: 'explore',
        textChars: 8,
        thinkingChars: 1_500,
        tools: [
          {
            ref: 'e3',
            tool: 'Read',
            digest: '{path="/a"}',
            status: 'ok',
            resultRef: 'e5',
            resultChars: 1_200,
          },
          {
            ref: 'e4',
            tool: 'Read',
            digest: '{path="/b"}',
            status: 'error',
            errorHint: 'generic_error',
            resultRef: 'e6',
            resultChars: 16,
          },
        ],
        toolsOmitted: 1,
      },
      {
        turn: 4,
        fromRef: 'e13',
        toRef: 'e13',
        kind: 'report',
        textChars: 400,
        tools: [],
        toolsOmitted: 0,
      },
    ],
    turnsTotal: 5,
    phases: [
      { kind: 'explore', fromTurn: 1, toTurn: 3, fromRef: 'e2', toRef: 'e12' },
      { kind: 'report', fromTurn: 4, toTurn: 5, fromRef: 'e13', toRef: 'e14' },
    ],
    tools: [{ key: 'Read', count: 3, refs: ['e3', 'e4'] }],
    errors: [{ key: 'generic_error', count: 1, refs: ['e6'] }],
    fingerprints: [],
    identifiers: [{ kind: 'path', value: '/a', count: 2, refs: ['e3', 'e11'] }],
    stats: { chars: 0, truncated: true, identifiersTotal: 1, turnsKept: 2 },
  };

  it('renders one line per turn and marks the turns left out', () => {
    expect(formatRunMap(map)).toBe(
      [
        '=== MAP thread t1 ===  turns 5, tools 3, errors 1',
        'phases: explore t1-3 [e2-e12] | report t4-5 [e13-e14]',
        't1 [e2-e6] explore: thought 1.5k; said 8; Read{path="/a"} ok 1.2k; Read{path="/b"} ERR generic_error 16; (+1 more)',
        '…[t2-t3 omitted: 2 turns]…',
        't4 [e13] report: said 400',
        '…[t5 omitted: 1 turn]…',
        'tools: Read×3 e3,e4,…',
        'errors: generic_error×1 e6',
        'ids: path /a ×2 e3,e11',
      ].join('\n'),
    );
  });

  it('wraps what came out of the run, not the structure', () => {
    const text = formatRunMap(map, { wrap: (value) => `<${value}>` });
    expect(text).toContain('Read<{path="/a"}> ok');
    expect(text).toContain('path </a> ×2');
    expect(text).toContain('tools: Read×3');
  });
});

describe('extractIdentifiers', () => {
  const options = {
    maxIdentifiers: 100,
    maxIdentifierChars: 120,
    maxIdentifiersPerEntry: 20,
    maxRefsPerKey: 10,
  };

  const call = (
    ref: string,
    args: Record<string, unknown>,
  ): RunTimelineEntry => ({
    ref,
    threadId: 't',
    kind: 'tool.call',
    toolCallId: ref,
    tool: 'Tool',
    args: JSON.stringify(args),
    fingerprint: 'f',
  });
  const result = (ref: string, preview: string): RunTimelineEntry => ({
    ref,
    threadId: 't',
    kind: 'tool.result',
    toolCallId: ref,
    status: 'ok',
    preview,
  });

  it('finds urls, uuids, prefixed ids, paths and file names', () => {
    const { identifiers } = extractIdentifiers(
      [
        result(
          'e1',
          'See https://example.com/a/b?x=1. Test doc_pg_01HZX8K2M3N4P5 and doc_md_8f3a2b1c9d by 123e4567-e89b-12d3-a456-426614174000; file at evidence/2024/ledger.xlsx and report.pdf',
        ),
      ],
      options,
    );
    expect(identifiers.map((entry) => [entry.kind, entry.value])).toEqual([
      ['url', 'https://example.com/a/b?x=1'],
      ['uuid', '123e4567-e89b-12d3-a456-426614174000'],
      ['id', 'doc_pg_01HZX8K2M3N4P5'],
      ['id', 'doc_md_8f3a2b1c9d'],
      ['path', 'evidence/2024/ledger.xlsx'],
      ['path', 'ledger.xlsx'],
      ['path', 'report.pdf'],
    ]);
  });

  it('does not read a url as a path', () => {
    const { identifiers } = extractIdentifiers(
      [result('e1', 'https://host/path/to/thing')],
      options,
    );
    expect(identifiers.map((entry) => entry.kind)).toEqual(['url']);
  });

  it('takes string values of call arguments, not keys, numbers or stopwords', () => {
    const { identifiers } = extractIdentifiers(
      [
        call('e1', {
          pattern: 'invoice total',
          nested: { label: 'Q3 review', flag: true, count: '42' },
          skip: 'the',
        }),
      ],
      options,
    );
    expect(
      identifiers
        .filter((entry) => entry.kind === 'quoted')
        .map((entry) => entry.value),
    ).toEqual(['invoice total', 'Q3 review']);
  });

  it('takes a few quoted strings from a result and skips the rest', () => {
    const preview = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
      .map((letter) => `"value ${letter}"`)
      .join(' ');
    const { identifiers } = extractIdentifiers(
      [result('e1', preview)],
      options,
    );
    expect(identifiers).toHaveLength(5);
  });

  it('counts entries, caps refs per key and reports the total past the cap', () => {
    const entries = [
      result('e1', 'open a/b.txt'),
      result('e2', 'open a/b.txt and c/d.txt'),
      result('e3', 'open a/b.txt'),
    ];
    const { identifiers, total } = extractIdentifiers(entries, {
      ...options,
      maxIdentifiers: 1,
      maxRefsPerKey: 2,
    });
    expect(total).toBe(4);
    expect(identifiers).toEqual([
      { kind: 'path', value: 'a/b.txt', count: 3, refs: ['e1', 'e2'] },
    ]);
  });

  it('keeps at most a few identifiers per entry and ignores system and assistant text', () => {
    const many = Array.from({ length: 30 }, (_, i) => `dir/f${i}.txt`).join(
      ' ',
    );
    const { identifiers } = extractIdentifiers(
      [
        result('e1', many),
        { ref: 'e2', threadId: 't', kind: 'system', text: 'sys/path.txt' },
        {
          ref: 'e3',
          threadId: 't',
          kind: 'assistant',
          turn: 1,
          text: 'I read other/file.txt',
        },
      ],
      { ...options, maxIdentifiersPerEntry: 3 },
    );
    expect(identifiers).toHaveLength(3);
    expect(identifiers.every((entry) => entry.refs[0] === 'e1')).toBe(true);
  });
});

describe('phases', () => {
  const turn = (number: number, kind: RunMapTurn['kind']): RunMapTurn => ({
    turn: number,
    fromRef: `e${number * 10}`,
    toRef: `e${number * 10 + 9}`,
    kind,
    textChars: 0,
    tools: [],
    toolsOmitted: 0,
  });

  it.each([
    ['Read', 'explore'],
    ['readFile', 'explore'],
    ['list_open_reports', 'explore'],
    ['mcp:get-thread-messages', 'explore'],
    ['Grep', 'explore'],
    ['Edit', 'act'],
    ['Bash', 'act'],
    ['presign_evidence_upload', 'act'],
    ['runTests', 'verify'],
    ['check_spreadsheet', 'verify'],
    ['Frobnicate', 'act'],
    ['', 'act'],
  ] as const)('classifyTool(%s) → %s', (name, kind) => {
    expect(classifyTool(name)).toBe(kind);
  });

  it('splits camelCase and separators', () => {
    expect(toolNameTokens('readFileFromS3')).toEqual([
      'read',
      'file',
      'from',
      's3',
    ]);
  });

  it('classifyTurn reads report off the text and ranks actions over verification over exploration', () => {
    expect(classifyTurn([], 10)).toBe('none');
    expect(classifyTurn([], 300)).toBe('report');
    expect(classifyTurn(['explore', 'verify'], 0)).toBe('verify');
    expect(classifyTurn(['explore', 'act', 'verify'], 0)).toBe('act');
    expect(classifyTurn(['explore'], 1_000)).toBe('explore');
  });

  it('derivePhases groups consecutive turns of one kind and lets a quiet turn join its neighbours', () => {
    const phases = derivePhases(
      [
        turn(1, 'none'),
        turn(2, 'explore'),
        turn(3, 'explore'),
        turn(4, 'none'),
        turn(5, 'act'),
        turn(6, 'report'),
      ],
      40,
    );
    expect(phases).toEqual([
      { kind: 'explore', fromTurn: 1, toTurn: 4, fromRef: 'e10', toRef: 'e49' },
      { kind: 'act', fromTurn: 5, toTurn: 5, fromRef: 'e50', toRef: 'e59' },
      { kind: 'report', fromTurn: 6, toTurn: 6, fromRef: 'e60', toRef: 'e69' },
    ]);
  });

  it('derivePhases merges the shortest phase into its predecessor past the cap and handles empty turns', () => {
    const phases = derivePhases(
      [
        turn(1, 'explore'),
        turn(2, 'explore'),
        turn(3, 'act'),
        turn(4, 'explore'),
        turn(5, 'explore'),
        turn(6, 'explore'),
      ],
      2,
    );
    expect(phases).toEqual([
      { kind: 'explore', fromTurn: 1, toTurn: 3, fromRef: 'e10', toRef: 'e39' },
      { kind: 'explore', fromTurn: 4, toTurn: 6, fromRef: 'e40', toRef: 'e69' },
    ]);
    expect(derivePhases([], 40)).toEqual([]);
  });
});
