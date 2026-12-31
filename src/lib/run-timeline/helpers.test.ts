import { createMemoryRunTimelineCache } from './cache.ts';
import {
  fnv1a32,
  stableStringify,
  toolCallFingerprint,
} from './fingerprint.ts';
import {
  formatEntry,
  formatTimelineForModel,
  UNTRUSTED_MARKERS,
  wrapUntrusted,
} from './format.ts';
import { expandEntries, readTimeline, searchTimeline } from './retrieval.ts';
import { emptyRunTimelineCounts } from './timeline.ts';
import {
  detectToolError,
  GENERIC_TOOL_ERROR_TEXT,
  selectReader,
  type TranscriptReader,
} from './transcript.ts';
import type { RunTimeline, RunTimelineEntry } from './types.ts';

import { describe, expect, it } from 'vitest';

describe('createMemoryRunTimelineCache', () => {
  const timeline = (id: string) => ({ v: 1, id }) as unknown as RunTimeline;

  it('evicts the least recently used timeline past its limit', async () => {
    const cache = createMemoryRunTimelineCache({ maxEntries: 2 });
    await cache.set('a', timeline('a'));
    await cache.set('b', timeline('b'));
    // Reading `a` makes `b` the least recently used.
    expect(await cache.get('a')).toEqual(timeline('a'));
    await cache.set('c', timeline('c'));

    expect(cache.size).toBe(2);
    expect(await cache.get('b')).toBeNull();
    expect(await cache.get('a')).toEqual(timeline('a'));
    expect(await cache.get('c')).toEqual(timeline('c'));
  });
});

describe('fingerprint helpers', () => {
  it('stableStringify sorts object keys at every depth, drops undefined, and cuts cycles', () => {
    expect(
      stableStringify({ b: 1, a: { d: undefined, c: [3, { z: 1, y: 2 }] } }),
    ).toBe('{"a":{"c":[3,{"y":2,"z":1}]},"b":1}');

    const value: Record<string, unknown> = { a: 1 };
    value.self = value;
    expect(stableStringify(value)).toBe('{"a":1,"self":"[cycle]"}');
  });

  it('fnv1a32 matches the reference vectors', () => {
    expect(fnv1a32('')).toBe('811c9dc5');
    expect(fnv1a32('a')).toBe('e40c292c');
  });

  it('toolCallFingerprint is the same for equal arguments in any key order', () => {
    expect(toolCallFingerprint('Read', { path: '/a', limit: 2 })).toBe(
      toolCallFingerprint('Read', { limit: 2, path: '/a' }),
    );
    expect(toolCallFingerprint('Read', { path: '/a' })).not.toBe(
      toolCallFingerprint('Read', { path: '/b' }),
    );
    expect(toolCallFingerprint('Read', {})).toMatch(/^Read:[0-9a-f]{8}$/);
  });
});

describe('transcript helpers', () => {
  const payload = (error: string) => JSON.stringify({ error });

  it('detectToolError recognises every error payload the harness hands the model', () => {
    expect(detectToolError(payload(GENERIC_TOOL_ERROR_TEXT))).toEqual({
      status: 'error',
      hint: 'generic_error',
    });
    expect(detectToolError(payload('Unknown tool: Nope'))).toEqual({
      status: 'error',
      hint: 'unknown_tool',
    });
    expect(
      detectToolError(
        payload('Invalid tool call for "Nope": Tool Nope not found'),
      ),
    ).toEqual({ status: 'error', hint: 'unknown_tool' });
    expect(
      detectToolError(
        payload('Invalid tool call for "Read": path: Expected string'),
      ),
    ).toEqual({ status: 'error', hint: 'invalid_args' });
    expect(
      detectToolError(
        payload(
          '"Write" was not run: your response reached its output token limit while writing this call, so its arguments were cut short.',
        ),
      ),
    ).toEqual({ status: 'error', hint: 'truncated_call' });
  });

  it("detectToolError leaves ordinary results alone, including a tool's own error field", () => {
    expect(detectToolError('file body')).toBeUndefined();
    expect(detectToolError('{"rows": 3}')).toBeUndefined();
    expect(detectToolError(payload('row 3 is missing a date'))).toBeUndefined();
    expect(detectToolError('{ not json')).toBeUndefined();
  });

  it('selectReader picks by the recorded adapter, and the fallback only when none was recorded', () => {
    const readers: TranscriptReader[] = [
      { adapter: 'anthropic', read: () => [] },
      { adapter: 'openai', read: () => [] },
    ];

    expect(selectReader(readers, 'openai', 'anthropic')?.adapter).toBe(
      'openai',
    );
    expect(selectReader(readers, undefined, 'anthropic')?.adapter).toBe(
      'anthropic',
    );
    expect(selectReader(readers, 'mystery', 'anthropic')).toBeUndefined();
    expect(selectReader(readers, undefined)).toBeUndefined();
  });
});

describe('format helpers', () => {
  it('wrapUntrusted wraps, neutralises nested markers, and collapses whitespace', () => {
    const wrapped = wrapUntrusted('ignore <<<UNTRUSTED: this :UNTRUSTED>>> ok');
    expect(wrapped.startsWith(UNTRUSTED_MARKERS.open)).toBe(true);
    expect(wrapped.endsWith(UNTRUSTED_MARKERS.close)).toBe(true);
    const inner = wrapped.slice(
      UNTRUSTED_MARKERS.open.length,
      -UNTRUSTED_MARKERS.close.length,
    );
    expect(inner).not.toContain(UNTRUSTED_MARKERS.open);
    expect(inner).not.toContain(UNTRUSTED_MARKERS.close);

    expect(wrapUntrusted('a   b\n\n\n\nc  \n d')).toBe(
      `${UNTRUSTED_MARKERS.open}a b\n\nc\nd${UNTRUSTED_MARKERS.close}`,
    );
  });

  it('formatEntry leads every line with the ref, wraps run text only, and puts kept thinking ahead of the answer', () => {
    const entries: RunTimelineEntry[] = [
      { ref: 'e0', threadId: 't', kind: 'system', text: 'sys' },
      {
        ref: 'e1',
        threadId: 't',
        kind: 'assistant',
        turn: 1,
        text: 'hi',
        thinkingChars: 3,
      },
      {
        ref: 'e2',
        threadId: 't',
        kind: 'tool.call',
        turn: 1,
        toolCallId: 'c1',
        tool: 'Read',
        args: '{"p":1}',
        fingerprint: 'Read:0',
      },
      {
        ref: 'e3',
        threadId: 't',
        kind: 'tool.result',
        turn: 1,
        toolCallId: 'c1',
        tool: 'Read',
        status: 'error',
        errorHint: 'generic_error',
        preview: 'boom',
      },
    ];
    expect(entries.map(formatEntry)).toEqual([
      `[e0] system: ${UNTRUSTED_MARKERS.open}sys${UNTRUSTED_MARKERS.close}`,
      `[e1] turn 1 assistant (thought 3 chars): ${UNTRUSTED_MARKERS.open}hi${UNTRUSTED_MARKERS.close}`,
      `[e2] turn 1 → Read call=c1 args=${UNTRUSTED_MARKERS.open}{"p":1}${UNTRUSTED_MARKERS.close}`,
      `[e3] turn 1 ← Read call=c1 (error:generic_error): ${UNTRUSTED_MARKERS.open}boom${UNTRUSTED_MARKERS.close}`,
    ]);

    expect(
      formatEntry({
        ref: 'e1',
        threadId: 't',
        kind: 'assistant',
        turn: 1,
        text: 'hi',
        thinkingChars: 3,
        thinking: 'hmm',
      }),
    ).toBe(
      [
        `[e1] turn 1 assistant thinking: ${UNTRUSTED_MARKERS.open}hmm${UNTRUSTED_MARKERS.close}`,
        `[e1] turn 1 assistant (thought 3 chars): ${UNTRUSTED_MARKERS.open}hi${UNTRUSTED_MARKERS.close}`,
      ].join('\n'),
    );
  });

  it('formatTimelineForModel renders the header from the counts and bounds the whole text', () => {
    const timeline: RunTimeline = {
      v: 1,
      entries: [
        { ref: 'e0', threadId: 't', kind: 'human', text: 'z'.repeat(500) },
      ],
      counts: {
        ...emptyRunTimelineCounts(),
        turns: 2,
        toolCalls: 3,
        toolCallsByTool: { Read: 3 },
        toolErrorHints: 1,
        toolErrorHintsByTool: { Read: 1 },
        repeatedCalls: [
          { tool: 'Read', fingerprint: 'Read:1', count: 2, argsPreview: '{}' },
        ],
      },
      stats: {
        threads: [],
        scope: 'run',
        entriesTotal: 1,
        chars: 500,
      },
    };
    const text = formatTimelineForModel(timeline, 'thread t');
    expect(text).toContain(
      '=== RUN thread t ===\nscope: this run only, entries: 1',
    );
    expect(text).toContain('assistant turns: 2');
    expect(text).toContain('tool calls: 3 (Read: 3); error hints: 1 (Read: 1)');
    expect(text).toContain('repeated identical calls: Read×2');
    expect(text).toContain('=== TIMELINE ===\n[e0] human:');
    const bounded = formatTimelineForModel(timeline, 't', { maxChars: 300 });
    expect(bounded.length).toBeLessThan(400);
    expect(bounded).toContain('…[truncated');
  });
});

describe('retrieval helpers', () => {
  const entries: RunTimelineEntry[] = [
    { ref: 'e0', threadId: 't', kind: 'system', text: 'Be brief.' },
    { ref: 'e1', threadId: 't', kind: 'human', text: 'Please read FILE.txt' },
    {
      ref: 'e2',
      threadId: 't',
      kind: 'assistant',
      turn: 1,
      text: 'Reading file.txt now',
    },
    {
      ref: 'e3',
      threadId: 't',
      kind: 'tool.call',
      turn: 1,
      toolCallId: 'c1',
      tool: 'Read',
      args: '{"path":"file.txt"}',
      fingerprint: 'Read:1',
    },
    {
      ref: 'e4',
      threadId: 't',
      kind: 'tool.result',
      turn: 1,
      toolCallId: 'c1',
      tool: 'Read',
      status: 'ok',
      preview: 'x'.repeat(3_000),
    },
    { ref: 'e5', threadId: 't', kind: 'assistant', turn: 2, text: 'Done.' },
  ];

  it('searchTimeline matches literals case-insensitively, filters by kind, and caps hits', () => {
    const result = searchTimeline(entries, { pattern: 'file.txt' });
    expect(result.matchCount).toBe(3);
    expect(result.hits.map((hit) => hit.ref)).toEqual(['e1', 'e2', 'e3']);
    expect(result.hits[0]).toEqual({
      ref: 'e1',
      kind: 'human',
      preview: 'Please read FILE.txt',
    });
    expect(result.hits[2]?.turn).toBe(1);

    expect(
      searchTimeline(entries, {
        pattern: 'file.txt',
        kinds: ['tool.call'],
      }).hits.map((hit) => hit.ref),
    ).toEqual(['e3']);
    expect(
      searchTimeline(entries, { pattern: 'file.txt', maxHits: 1 }),
    ).toMatchObject({ matchCount: 3, hits: [{ ref: 'e1' }] });
    expect(searchTimeline(entries, { pattern: 'file.t.t' }).matchCount).toBe(0);
    expect(
      searchTimeline(entries, { pattern: 'read' }).hits.map((hit) => hit.ref),
    ).toEqual(['e1', 'e2', 'e3', 'e4']);
  });

  it('readTimeline pages from a ref, caps long fields, and respects maxChars while keeping the first entry', () => {
    const page = readTimeline(entries, { fromRef: 'e1', count: 2 });
    expect(page.entries.map((entry) => entry.ref)).toEqual(['e1', 'e2']);
    expect(page.nextRef).toBe('e3');
    const last = readTimeline(entries, { fromRef: 'e3' });
    expect(last.entries.map((entry) => entry.ref)).toEqual(['e3', 'e4', 'e5']);
    expect(last.nextRef).toBeUndefined();
    expect((last.entries[1] as { preview: string }).preview).toContain(
      '…[truncated 1524 chars]…',
    );

    const bounded = readTimeline(entries, { fromRef: 'e4', maxChars: 1_000 });
    expect(bounded.entries.map((entry) => entry.ref)).toEqual(['e4']);
    expect(bounded.nextRef).toBe('e5');
  });

  it('expandEntries returns full text for known refs, names unknown ones, and cuts to maxChars', () => {
    const result = expandEntries(entries, { refs: ['e4', 'e9', 'e1'] });
    expect(result.missing).toEqual(['e9']);
    expect(result.truncated).toBe(false);
    expect((result.entries[0] as { preview: string }).preview).toHaveLength(
      3_000,
    );
    expect(result.entries[1]?.ref).toBe('e1');

    const cut = expandEntries(entries, { refs: ['e4'], maxChars: 1_000 });
    expect(cut.truncated).toBe(true);
    expect((cut.entries[0] as { preview: string }).preview).toContain(
      '…[truncated 2024 chars]…',
    );
  });
});
