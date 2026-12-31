import type { AssistantMessageIds } from '../agent-run.ts';
import type { AgentRunThread } from '../run-reader/read-agent-run.ts';
import { capText, entriesChars } from './entry-text.ts';
import { toolCallFingerprint } from './fingerprint.ts';
import {
  detectToolError,
  selectReader,
  type TranscriptReader,
  type TranscriptStep,
} from './transcript.ts';
import {
  MAX_REPEAT_GROUPS,
  type RunTimeline,
  type RunTimelineCounts,
  type RunTimelineEntry,
  type RunTimelineRepeatedCall,
  type RunTimelineThreadStats,
} from './types.ts';

export interface CompileRunTimelineOptions {
  readers: readonly TranscriptReader[];
  /** For a thread that recorded no adapter. */
  fallbackReader?: string;
  /** For a thread none of `readers` decodes; such a thread is skipped without it. */
  unmatchedReader?: TranscriptReader;
  /** Keep the model's thinking text on assistant entries, not only its length. */
  keepThinking?: boolean;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

type Draft = DistributiveOmit<RunTimelineEntry, 'ref'>;

function draftsOf(
  threadId: string,
  steps: TranscriptStep[],
  keepThinking: boolean,
): Draft[] {
  const drafts: Draft[] = [];
  const toolNames = new Map<string, string>();
  let turn: number | undefined;
  for (const step of steps) {
    switch (step.kind) {
      case 'system':
        drafts.push({ kind: 'system', threadId, text: step.text });
        break;
      case 'human':
        drafts.push({ kind: 'human', threadId, text: step.text });
        break;
      case 'unreadable':
        drafts.push({ kind: 'unreadable', threadId, text: step.text });
        break;
      case 'assistant': {
        turn = (turn ?? 0) + 1;
        drafts.push({
          kind: 'assistant',
          threadId,
          turn,
          ...(step.messageId !== undefined && { messageId: step.messageId }),
          ...(step.text !== undefined && { text: step.text }),
          ...(step.thinking !== undefined && {
            thinkingChars: step.thinking.length,
            ...(keepThinking && { thinking: step.thinking }),
          }),
        });
        for (const call of step.toolCalls) {
          toolNames.set(call.id, call.name);
          drafts.push({
            kind: 'tool.call',
            threadId,
            turn,
            toolCallId: call.id,
            tool: call.name,
            args: safeJson(call.args),
            fingerprint: toolCallFingerprint(call.name, call.args),
          });
        }
        break;
      }
      case 'tool.result': {
        const tool = step.toolName ?? toolNames.get(step.toolCallId);
        const detected = step.isError
          ? { status: 'error' as const, hint: 'is_error' as const }
          : detectToolError(step.value);
        drafts.push({
          kind: 'tool.result',
          threadId,
          ...(turn !== undefined && { turn }),
          toolCallId: step.toolCallId,
          ...(tool !== undefined && { tool }),
          status: detected?.status ?? 'ok',
          ...(detected && { errorHint: detected.hint }),
          preview: step.value,
        });
        break;
      }
    }
  }
  return drafts;
}

/** A thread's stored messages, with the range of its own turns when it holds other runs' too. */
export interface RunTimelineThread extends AgentRunThread {
  assistantMessageIds?: AssistantMessageIds;
}

function assistantIndex(
  steps: TranscriptStep[],
  messageId: string,
  fromEnd: boolean,
): number {
  for (let offset = 0; offset < steps.length; offset++) {
    const index = fromEnd ? steps.length - 1 - offset : offset;
    const step = steps[index];
    if (step?.kind === 'assistant' && step.messageId === messageId) {
      return index;
    }
  }
  return -1;
}

/**
 * A continued thread holds other runs too. Keeps the system prompt, then from
 * the human messages that opened this run's first turn through its last turn
 * and that turn's tool results, by the recorded ids. Ids the thread does not
 * hold leave the whole thread in.
 */
function scopeToRun(
  steps: TranscriptStep[],
  ids: AssistantMessageIds | undefined,
): TranscriptStep[] {
  if (!ids) return steps;
  const first = assistantIndex(steps, ids.first, false);
  const last = assistantIndex(steps, ids.last, true);
  if (first === -1 || last < first) return steps;
  let start = first;
  const openingMessageId = steps[first]?.messageId;
  // A step the run's first answer carries ahead of it (a compaction) belongs
  // to the run, and the request that opened the run sits before it.
  while (
    start > 0 &&
    (steps[start - 1]?.kind === 'human' ||
      (openingMessageId !== undefined &&
        steps[start - 1]?.messageId === openingMessageId))
  ) {
    start--;
  }
  let end = last;
  while (end + 1 < steps.length && steps[end + 1]?.kind === 'tool.result') {
    end++;
  }
  return steps.filter(
    (step, index) =>
      (index < start && step.kind === 'system') ||
      (index >= start && index <= end),
  );
}

function safeJson(value: unknown): string {
  try {
    return (JSON.stringify(value) as string | undefined) ?? 'null';
  } catch {
    return '[unserializable]';
  }
}

function countEntries(
  entries: RunTimelineEntry[],
  messages: number,
): RunTimelineCounts {
  const counts = { ...emptyRunTimelineCounts(), messages };
  const groups = new Map<string, RunTimelineRepeatedCall & { first: number }>();
  for (const [index, entry] of entries.entries()) {
    switch (entry.kind) {
      case 'assistant':
        counts.turns++;
        if (entries[index + 1]?.kind !== 'tool.call') {
          counts.assistantTurnsWithoutTools++;
        }
        break;
      case 'tool.call': {
        counts.toolCalls++;
        counts.toolCallsByTool[entry.tool] =
          (counts.toolCallsByTool[entry.tool] ?? 0) + 1;
        const group = groups.get(entry.fingerprint);
        if (group) group.count++;
        else {
          groups.set(entry.fingerprint, {
            tool: entry.tool,
            fingerprint: entry.fingerprint,
            count: 1,
            argsPreview: capText(entry.args, 120),
            first: index,
          });
        }
        break;
      }
      case 'tool.result':
        if (entry.status === 'error') {
          counts.toolErrorHints++;
          const tool = entry.tool ?? '[unknown]';
          counts.toolErrorHintsByTool[tool] =
            (counts.toolErrorHintsByTool[tool] ?? 0) + 1;
          if (entry.errorHint === 'unknown_tool') counts.unknownToolCalls++;
        }
        break;
      default:
        break;
    }
  }
  counts.repeatedCalls = [...groups.values()]
    .filter((group) => group.count >= 2)
    .sort((left, right) => right.count - left.count || left.first - right.first)
    .slice(0, MAX_REPEAT_GROUPS)
    .map(({ first: _first, ...group }) => group);
  return counts;
}

/**
 * The threads' stored messages as one uncapped timeline: every system, human
 * and assistant message, tool call and tool result an entry with a stable
 * ref, and the counts over all of it. A reader caps what it renders.
 */
export function compileRunTimeline(
  threads: readonly RunTimelineThread[],
  options: CompileRunTimelineOptions,
): RunTimeline {
  const threadStats: RunTimelineThreadStats[] = [];
  const drafts: Draft[] = [];
  let scope: 'run' | 'thread' = 'thread';
  let messages = 0;

  for (const thread of threads) {
    const reader =
      selectReader(options.readers, thread.adapter, options.fallbackReader) ??
      options.unmatchedReader;
    threadStats.push({
      threadKey: thread.threadKey,
      threadId: thread.threadId,
      source: thread.source,
      ...(thread.adapter !== undefined && { adapter: thread.adapter }),
      ...(reader && { reader: reader.adapter }),
      messages: thread.messages.length,
    });
    if (!reader) continue;
    messages += thread.messages.length;
    const steps = reader.read(thread.messages);
    const scoped = scopeToRun(steps, thread.assistantMessageIds);
    if (scoped.length < steps.length) scope = 'run';
    drafts.push(
      ...draftsOf(thread.threadId, scoped, options.keepThinking ?? false),
    );
  }

  const entries: RunTimelineEntry[] = drafts.map(
    (draft, index) => ({ ...draft, ref: `e${index}` }) as RunTimelineEntry,
  );
  return {
    v: 1,
    entries,
    counts: countEntries(entries, messages),
    stats: {
      threads: threadStats,
      scope,
      entriesTotal: entries.length,
      chars: entriesChars(entries),
    },
  };
}

export { capText, entriesChars };

export function emptyRunTimelineCounts(): RunTimelineCounts {
  return {
    turns: 0,
    messages: 0,
    toolCalls: 0,
    toolErrorHints: 0,
    toolCallsByTool: {},
    toolErrorHintsByTool: {},
    repeatedCalls: [],
    unknownToolCalls: 0,
    assistantTurnsWithoutTools: 0,
  };
}
