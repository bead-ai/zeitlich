/** `is_error` is the adapter's own flag; the rest are heuristics over the harness's error payloads. */
export type RunTimelineErrorHint =
  | 'is_error'
  | 'generic_error'
  | 'unknown_tool'
  | 'invalid_args'
  | 'truncated_call';

interface RunTimelineEntryBase {
  /** `e<index>` in the timeline; stable while the thread only grows. */
  ref: string;
  threadId: string;
  /** 1-based ordinal of the assistant message this entry belongs to. */
  turn?: number;
}

export type RunTimelineEntry = RunTimelineEntryBase &
  (
    | { kind: 'system'; text: string }
    | { kind: 'human'; text: string }
    | {
        kind: 'assistant';
        /** The turn's `assistantMessageId`, which a lineage writer's range names. */
        messageId?: string;
        text?: string;
        thinkingChars?: number;
        /** Kept only when the timeline was compiled with `keepThinking`. */
        thinking?: string;
      }
    | {
        kind: 'tool.call';
        toolCallId: string;
        tool: string;
        /** JSON of the arguments. */
        args: string;
        /** `<tool>:<hash of args>` */
        fingerprint: string;
      }
    | {
        kind: 'tool.result';
        toolCallId: string;
        tool?: string;
        status: 'ok' | 'error';
        errorHint?: RunTimelineErrorHint;
        /** The full result text; a reader caps it when it renders it. */
        preview: string;
      }
    /** A stored message in an unrecognised shape. */
    | { kind: 'unreadable'; text: string }
  );

export type RunTimelineEntryKind = RunTimelineEntry['kind'];

export interface RunTimelineRepeatedCall {
  tool: string;
  fingerprint: string;
  count: number;
  argsPreview: string;
}

export interface RunTimelineCounts {
  /** Assistant messages. */
  turns: number;
  /** Stored messages in the threads a reader decoded. */
  messages: number;
  toolCalls: number;
  toolErrorHints: number;
  toolCallsByTool: Record<string, number>;
  toolErrorHintsByTool: Record<string, number>;
  /** Same tool and arguments, most repeated first. */
  repeatedCalls: RunTimelineRepeatedCall[];
  unknownToolCalls: number;
  assistantTurnsWithoutTools: number;
}

export interface RunTimelineThreadStats {
  threadKey: string;
  threadId: string;
  source: 'hot' | 'cold' | 'missing';
  adapter?: string;
  /** Absent when no reader matched the adapter. */
  reader?: string;
  messages: number;
}

export interface RunTimelineStats {
  threads: RunTimelineThreadStats[];
  /** `run` when a continued thread was cut down to this run's turns. */
  scope: 'run' | 'thread';
  entriesTotal: number;
  chars: number;
  /** Of the stored messages it was compiled from, when the reader set one; a cache compares it. */
  fingerprint?: string;
}

export interface RunTimeline {
  v: 1;
  entries: RunTimelineEntry[];
  counts: RunTimelineCounts;
  stats: RunTimelineStats;
}

/** Repeated-call groups kept on the counts, most repeated first. */
export const MAX_REPEAT_GROUPS = 10;
