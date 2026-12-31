import type { ThreadMode } from '../lifecycle.ts';
import { wrapUntrusted } from '../run-timeline/format.ts';
import type { RunTimeline } from '../run-timeline/types.ts';
import type {
  ExecutionHandle,
  ThreadLineageWriter,
} from '../thread/lineage.ts';
import type {
  RequestPrefix,
  RequestPrefixes,
} from '../thread/request-prefix.ts';
import type { AgentStatus, SessionExitReason } from '../types.ts';

/** The turns of one thread that one of its writers wrote. */
export interface ExecutionSpan {
  execution: ExecutionHandle;
  agentName: string;
  mode: ThreadMode;
  status?: AgentStatus;
  exitReason?: SessionExitReason;
  startedAt: string;
  endedAt?: string;
  requestPrefix?: string;
  /** Absent when the writer recorded no range or the thread no longer holds it. */
  fromTurn?: number;
  toTurn?: number;
  fromRef?: string;
  toRef?: string;
  /** The human message that opened the execution's first turn. */
  openedBy?: string;
}

/**
 * Each writer's turns, by the assistant message ids its ledger entry
 * recorded. The turns are the timeline's, numbered across the whole thread,
 * so a continued thread's second run starts where its first ended.
 */
export function executionSpans(
  writers: readonly ThreadLineageWriter[],
  timeline: RunTimeline,
): ExecutionSpan[] {
  const { entries } = timeline;
  const turnOf = (messageId: string, fromEnd: boolean): number | undefined => {
    const found = fromEnd
      ? entries.findLast(
          (entry) =>
            entry.kind === 'assistant' && entry.messageId === messageId,
        )
      : entries.find(
          (entry) =>
            entry.kind === 'assistant' && entry.messageId === messageId,
        );
    return found?.turn;
  };
  return writers.map((writer) => {
    const span: ExecutionSpan = {
      execution: writer.execution,
      agentName: writer.agentName,
      mode: writer.mode,
      startedAt: writer.startedAt,
      ...(writer.status && { status: writer.status }),
      ...(writer.exitReason && { exitReason: writer.exitReason }),
      ...(writer.endedAt && { endedAt: writer.endedAt }),
      ...(writer.requestPrefix && { requestPrefix: writer.requestPrefix }),
    };
    const ids = writer.assistantMessageIds;
    const fromTurn = ids && turnOf(ids.first, false);
    const toTurn = ids && turnOf(ids.last, true);
    if (fromTurn === undefined || toTurn === undefined) return span;
    const first = entries.findIndex((entry) => entry.turn === fromTurn);
    const last = entries.findLastIndex((entry) => entry.turn === toTurn);
    const human = entries
      .slice(0, first)
      .findLast((entry) => entry.kind === 'human');
    return {
      ...span,
      fromTurn,
      toTurn,
      ...(entries[first] && { fromRef: entries[first].ref }),
      ...(entries[last] && { toRef: entries[last].ref }),
      ...(human && { openedBy: human.ref }),
    };
  });
}

export function renderExecutionSpans(spans: readonly ExecutionSpan[]): string {
  return [
    'executions:',
    ...spans.map((span) => {
      const turns =
        span.fromTurn === undefined
          ? 'turns not recorded'
          : `t${span.fromTurn}-t${span.toTurn} [${span.fromRef}-${span.toRef}]`;
      const end = [span.status, span.exitReason && `exit ${span.exitReason}`]
        .filter(Boolean)
        .join(', ');
      return `- ${span.execution.workflowId} / ${span.execution.runId} | ${span.mode} | ${turns}${span.openedBy ? ` | opened by ${span.openedBy}` : ''}${end ? ` | ${end}` : ''}${span.requestPrefix ? ` | prompt ${span.requestPrefix}` : ''}`;
    }),
  ].join('\n');
}

/** A system prompt as the provider was sent it: text, or text blocks. */
export function systemPromptText(systemPrompt: unknown): string | undefined {
  if (systemPrompt === undefined || systemPrompt === null) return undefined;
  if (typeof systemPrompt === 'string') return systemPrompt;
  if (Array.isArray(systemPrompt)) {
    return systemPrompt
      .map((block: unknown) =>
        typeof block === 'string'
          ? block
          : typeof block === 'object' &&
              block !== null &&
              'text' in block &&
              typeof block.text === 'string'
            ? block.text
            : JSON.stringify(block),
      )
      .join('\n\n');
  }
  return JSON.stringify(systemPrompt, null, 2);
}

export type RunPromptPart = 'all' | 'system' | 'tools' | 'sidecar';

export interface RenderRunPromptOptions {
  part: RunPromptPart;
  /** One tool's description and input schema in full. */
  tool?: string;
  /** Every tool's input schema, not only its description's first line. */
  fullTools: boolean;
  /** Characters of the system prompt to skip, to page through a long one. */
  fromChar: number;
  maxChars: number;
}

const firstLine = (text: string): string => {
  const line = text.split('\n').find((candidate) => candidate.trim()) ?? '';
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
};

export function renderRequestPrefix(
  fingerprint: string,
  prefix: RequestPrefix,
  usedBy: readonly ExecutionSpan[],
  options: RenderRunPromptOptions,
): { text: string; systemChars: number; truncated: boolean } {
  const lines = [
    `=== PROMPT ${fingerprint} ===`,
    `sent by: ${usedBy.map((span) => `${span.execution.runId}${span.fromTurn === undefined ? '' : ` (t${span.fromTurn}-t${span.toTurn})`}`).join(', ') || 'no recorded writer'}`,
  ];
  const system = systemPromptText(prefix.systemPrompt) ?? '';
  const end = Math.min(system.length, options.fromChar + options.maxChars);
  const truncated = end < system.length;
  const shows = (part: RunPromptPart) =>
    options.part === 'all' || options.part === part;
  if (shows('system') && options.tool === undefined) {
    lines.push(
      `=== SYSTEM PROMPT (chars ${options.fromChar}-${end} of ${system.length}) ===`,
      system.length === 0
        ? '(none)'
        : wrapUntrusted(system.slice(options.fromChar, end)),
    );
    if (truncated) {
      lines.push(`(more: fromChar ${end})`);
    }
  }
  if (shows('tools')) {
    const tools = options.tool
      ? prefix.tools.filter((tool) => tool.name === options.tool)
      : prefix.tools;
    lines.push(`=== TOOLS (${tools.length} of ${prefix.tools.length}) ===`);
    for (const tool of tools) {
      lines.push(
        options.fullTools || options.tool
          ? `- ${tool.name}: ${wrapUntrusted(tool.description)}\n  input: ${wrapUntrusted(JSON.stringify(tool.schema))}`
          : `- ${tool.name}: ${wrapUntrusted(firstLine(tool.description))}`,
      );
    }
  }
  if (shows('sidecar') && options.tool === undefined && prefix.sidecar) {
    lines.push('=== SIDECAR GUIDANCE ===');
    if (prefix.sidecar.instructions) {
      lines.push(wrapUntrusted(prefix.sidecar.instructions));
    }
    for (const category of prefix.sidecar.categories ?? []) {
      lines.push(`- category ${wrapUntrusted(JSON.stringify(category))}`);
    }
    for (const kind of prefix.sidecar.refKinds ?? []) {
      lines.push(`- ref kind ${wrapUntrusted(JSON.stringify(kind))}`);
    }
  }
  return { text: lines.join('\n'), systemChars: system.length, truncated };
}

/** Each prefix the thread holds, with the writers that sent it, newest writer last. */
export function prefixesByWriter(
  prefixes: RequestPrefixes | undefined,
  spans: readonly ExecutionSpan[],
): { fingerprint: string; prefix: RequestPrefix; usedBy: ExecutionSpan[] }[] {
  if (!prefixes) return [];
  return Object.entries(prefixes).map(([fingerprint, prefix]) => ({
    fingerprint,
    prefix,
    usedBy: spans.filter((span) => span.requestPrefix === fingerprint),
  }));
}
