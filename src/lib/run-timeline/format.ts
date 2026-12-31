import { capText } from './entry-text.ts';
import type { ExpandEntriesResult, ReadRunResult } from './retrieval.ts';
import type {
  RunTimeline,
  RunTimelineCounts,
  RunTimelineEntry,
} from './types.ts';

export const UNTRUSTED_MARKERS = {
  open: '<<<UNTRUSTED:',
  close: ':UNTRUSTED>>>',
} as const;

const ZERO_WIDTH_SPACE = '​';

function escapeMarkers(text: string): string {
  return text
    .split('<<<')
    .join(`<<<${ZERO_WIDTH_SPACE}`)
    .split('>>>')
    .join(`${ZERO_WIDTH_SPACE}>>>`);
}

/** Newlines are kept: a table loses its shape without them. */
export function collapseWhitespace(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Markers inside the data are escaped, so a tool result stays inside its wrapper. */
export function wrapUntrusted(value: string): string {
  return `${UNTRUSTED_MARKERS.open}${escapeMarkers(collapseWhitespace(value))}${UNTRUSTED_MARKERS.close}`;
}

const turnOf = (entry: RunTimelineEntry): string =>
  entry.turn === undefined ? '' : ` turn ${entry.turn}`;

export function formatEntry(entry: RunTimelineEntry): string {
  const lead = `[${entry.ref}]${turnOf(entry)}`;
  switch (entry.kind) {
    case 'system':
      return `${lead} system: ${wrapUntrusted(entry.text)}`;
    case 'human':
      return `${lead} human: ${wrapUntrusted(entry.text)}`;
    case 'unreadable':
      return `${lead} unreadable message: ${wrapUntrusted(entry.text)}`;
    case 'assistant': {
      const thinking =
        entry.thinkingChars === undefined
          ? ''
          : ` (thought ${entry.thinkingChars} chars)`;
      const text =
        entry.text === undefined ? '(no text)' : wrapUntrusted(entry.text);
      const line = `${lead} assistant${thinking}: ${text}`;
      return entry.thinking === undefined
        ? line
        : `${lead} assistant thinking: ${wrapUntrusted(entry.thinking)}\n${line}`;
    }
    case 'tool.call':
      return `${lead} → ${entry.tool} call=${entry.toolCallId} args=${wrapUntrusted(entry.args)}`;
    case 'tool.result': {
      const status =
        entry.status === 'error'
          ? `error${entry.errorHint ? `:${entry.errorHint}` : ''}`
          : 'ok';
      return `${lead} ← ${entry.tool ?? '?'} call=${entry.toolCallId} (${status}): ${wrapUntrusted(entry.preview)}`;
    }
  }
}

export function formatEntries(entries: readonly RunTimelineEntry[]): string {
  return entries.map(formatEntry).join('\n');
}

function formatByTool(byTool: Record<string, number>): string {
  const parts = Object.entries(byTool)
    .sort(([, a], [, b]) => b - a)
    .map(([tool, count]) => `${tool}: ${count}`);
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

/** The counts as lines: turns and messages, tool calls and error hints, repeated calls. */
export function formatRunCounts(counts: RunTimelineCounts): string[] {
  const lines = [
    `assistant turns: ${counts.turns}, messages: ${counts.messages}`,
    `tool calls: ${counts.toolCalls}${formatByTool(counts.toolCallsByTool)}; error hints: ${counts.toolErrorHints}${formatByTool(counts.toolErrorHintsByTool)}; unknown tools: ${counts.unknownToolCalls}; turns without tools: ${counts.assistantTurnsWithoutTools}`,
  ];
  if (counts.repeatedCalls.length > 0) {
    lines.push(
      `repeated identical calls: ${counts.repeatedCalls
        .map(
          (group) =>
            `${group.tool}×${group.count} ${wrapUntrusted(group.argsPreview)}`,
        )
        .join('; ')}`,
    );
  }
  return lines;
}

export function formatRunHeader(timeline: RunTimeline, label?: string): string {
  const { counts, stats } = timeline;
  const lines = [
    `=== RUN${label ? ` ${label}` : ''} ===`,
    `scope: ${stats.scope === 'run' ? 'this run only' : 'whole thread'}, entries: ${stats.entriesTotal}`,
    ...formatRunCounts(counts),
  ];
  const unread = stats.threads.filter((thread) => thread.reader === undefined);
  if (unread.length > 0) {
    lines.push(
      `threads not decoded: ${unread.map((thread) => `${thread.threadId} (${thread.source}${thread.adapter ? `, ${thread.adapter}` : ''})`).join(', ')}`,
    );
  }
  return lines.join('\n');
}

export interface FormatTimelineOptions {
  /** The middle is cut past this. */
  maxChars?: number;
}

/** The header and every entry, for a prompt; everything from the run wrapped as untrusted. */
export function formatTimelineForModel(
  timeline: RunTimeline,
  label?: string,
  options: FormatTimelineOptions = {},
): string {
  const text = `${formatRunHeader(timeline, label)}\n=== TIMELINE ===\n${formatEntries(timeline.entries)}`;
  return options.maxChars === undefined
    ? text
    : capText(text, options.maxChars);
}

export function formatReadResult(result: ReadRunResult): string {
  if (result.entries.length === 0) return 'No entries from that ref.';
  const next =
    result.nextRef === undefined
      ? '\n(end of timeline)'
      : `\n(continue with fromRef ${result.nextRef})`;
  return `${formatEntries(result.entries)}${next}`;
}

export function formatExpandResult(result: ExpandEntriesResult): string {
  const parts: string[] = [];
  if (result.entries.length > 0) parts.push(formatEntries(result.entries));
  if (result.missing.length > 0)
    parts.push(`No such entries: ${result.missing.join(', ')}`);
  if (result.truncated)
    parts.push('(text cut to fit the budget; ask for fewer entries)');
  return parts.join('\n') || 'Nothing to show.';
}
