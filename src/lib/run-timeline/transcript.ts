/** Must match the error payloads `createToolRouter` and `createSession` hand the model, character for character. */
export const GENERIC_TOOL_ERROR_TEXT =
  'The tool encountered an error. Please try again or use a different approach.';
export const UNKNOWN_TOOL_ERROR_PREFIX = 'Unknown tool: ';
export const INVALID_TOOL_CALL_ERROR_PREFIX = 'Invalid tool call for "';
export const TRUNCATED_TOOL_CALL_ERROR_MARKER =
  'was not run: your response reached its output token limit';

export type TranscriptStep = {
  /** The stored envelope's `id`; for an assistant step, the turn's `assistantMessageId`. */
  messageId?: string;
} & (
  | { kind: 'system'; text: string }
  | { kind: 'human'; text: string }
  | {
      kind: 'assistant';
      text?: string;
      /** The model's thinking or reasoning summary, in order. */
      thinking?: string;
      toolCalls: { id: string; name: string; args: unknown }[];
    }
  | {
      kind: 'tool.result';
      toolCallId: string;
      toolName?: string;
      value: string;
      /** The adapter's own error flag, when its envelope has one. */
      isError?: boolean;
    }
  /** A stored message in an unrecognised shape. */
  | { kind: 'unreadable'; text: string }
);

export interface TranscriptReader {
  /** Matched against the adapter id the thread recorded. */
  adapter: string;
  /** Messages arrive parsed from their JSON lines, an unparseable one as its raw string. */
  read(messages: unknown[]): TranscriptStep[];
}

/** Falls back only for a thread that recorded no adapter: another adapter's reader would decode nothing. */
export function selectReader(
  readers: readonly TranscriptReader[],
  adapter: string | undefined,
  fallback?: string,
): TranscriptReader | undefined {
  const wanted = adapter ?? fallback;
  if (wanted === undefined) return undefined;
  return readers.find((reader) => reader.adapter === wanted);
}

/** A heuristic over the payload text, so a tool whose own output is one of these payloads is miscounted. */
export function detectToolError(value: string):
  | {
      status: 'error';
      hint:
        | 'generic_error'
        | 'unknown_tool'
        | 'invalid_args'
        | 'truncated_call';
    }
  | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const error = (parsed as { error?: unknown }).error;
  if (typeof error !== 'string') return undefined;
  if (error.startsWith(UNKNOWN_TOOL_ERROR_PREFIX)) {
    return { status: 'error', hint: 'unknown_tool' };
  }
  if (error.startsWith(INVALID_TOOL_CALL_ERROR_PREFIX)) {
    // `Tool <name> not found` is the router's parse error for a missing or
    // disabled tool; anything else is the schema refusing the arguments.
    return {
      status: 'error',
      hint: / not found$/.test(error) ? 'unknown_tool' : 'invalid_args',
    };
  }
  if (error.includes(TRUNCATED_TOOL_CALL_ERROR_MARKER)) {
    return { status: 'error', hint: 'truncated_call' };
  }
  if (error === GENERIC_TOOL_ERROR_TEXT) {
    return { status: 'error', hint: 'generic_error' };
  }
  return undefined;
}

export function textOfUnknown(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return (JSON.stringify(value) as string | undefined) ?? '';
  } catch {
    return '[unserializable]';
  }
}

export function unreadableStep(raw: unknown): TranscriptStep {
  const text = typeof raw === 'string' ? raw : textOfUnknown(raw);
  return {
    kind: 'unreadable',
    text: text.length > 200 ? `${text.slice(0, 200)}…` : text,
  };
}

/**
 * Reads any thread: each stored message is one entry carrying its JSON whole.
 * For a thread no adapter's reader decodes, so it can still be read and searched.
 */
export const RAW_TRANSCRIPT_READER: TranscriptReader = {
  adapter: 'raw',
  read: (messages) =>
    messages.map((message) => ({
      kind: 'unreadable',
      text: textOfUnknown(message),
      ...(isRecord(message) &&
        typeof message.id === 'string' && { messageId: message.id }),
    })),
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `{ messageId }` for a stored envelope with a string `id`, else nothing to spread. */
export function messageIdOf(raw: Record<string, unknown>): {
  messageId?: string;
} {
  return typeof raw.id === 'string' ? { messageId: raw.id } : {};
}
