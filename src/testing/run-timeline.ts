import {
  isRecord,
  messageIdOf,
  type TranscriptReader,
  type TranscriptStep,
  textOfUnknown,
  unreadableStep,
} from '../lib/run-timeline/transcript.ts';
import type { ColdThreadStore } from '../lib/thread/cold-store.ts';
import type { ThreadRecorder } from './thread-recorder.ts';

export const RECORDER_ADAPTER_ID = 'recorder';

function blocksText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return textOfUnknown(content);
  return content
    .flatMap((block) =>
      isRecord(block) && typeof block.text === 'string' ? [block.text] : [],
    )
    .join('\n');
}

/** An assistant step from a scripted Anthropic message. */
function assistantStep(message: unknown): TranscriptStep {
  const step: Extract<TranscriptStep, { kind: 'assistant' }> = {
    kind: 'assistant',
    toolCalls: [],
  };
  if (!isRecord(message)) return step;
  const blocks = Array.isArray(message.content) ? message.content : [];
  const texts: string[] = [];
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    } else if (block.type === 'tool_use') {
      step.toolCalls.push({
        id: String(block.id ?? ''),
        name: String(block.name ?? ''),
        args: block.input ?? {},
      });
    }
  }
  if (texts.length > 0) step.text = texts.join('\n');
  return step;
}

/** Reads the recorder's `TranscriptEntry` shape, as `coldStoreFromRecorder` serves it. */
export const recorderTranscriptReader: TranscriptReader = {
  adapter: RECORDER_ADAPTER_ID,
  read(messages) {
    return messages.map((raw): TranscriptStep => {
      if (!isRecord(raw) || typeof raw.kind !== 'string') {
        return unreadableStep(raw);
      }
      return { ...recorderStep(raw), ...messageIdOf(raw) };
    });
  },
};

function recorderStep(raw: Record<string, unknown>): TranscriptStep {
  switch (raw.kind) {
    case 'system':
      return { kind: 'system', text: blocksText(raw.content) };
    case 'human':
      return {
        kind: 'human',
        text: `${typeof raw.prefix === 'string' ? `${raw.prefix}\n\n` : ''}${blocksText(raw.content)}`,
      };
    case 'agent':
      return assistantStep(raw.message);
    case 'tool_result':
      return {
        kind: 'tool.result',
        toolCallId: String(raw.toolCallId ?? ''),
        ...(typeof raw.toolName === 'string' && { toolName: raw.toolName }),
        value: blocksText(raw.content),
      };
    default:
      return unreadableStep(raw);
  }
}

/** `adapter` defaults to the recorder's id, so {@link recorderTranscriptReader} decodes it. */
export function coldStoreFromRecorder(
  recorder: ThreadRecorder,
  options: { adapter?: string } = {},
): ColdThreadStore {
  const adapter = options.adapter ?? RECORDER_ADAPTER_ID;
  return {
    async read(threadKey, threadId) {
      const transcript = recorder
        .transcripts()
        .find(
          (candidate) =>
            candidate.threadId === threadId &&
            candidate.threadKey === threadKey,
        );
      if (!transcript) return null;
      return {
        v: 1,
        messages: transcript.entries.map((entry) => JSON.stringify(entry)),
        state: transcript.state,
        dedupIds: [],
        adapter,
      };
    },
    write: async () => undefined,
    delete: async () => undefined,
  };
}
