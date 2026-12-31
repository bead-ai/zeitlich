// `appendAssistantItems` stores one turn as several items sharing an id
// prefix (`<id>`, `<id>:1`, …); they fold back into one assistant step.

import {
  isRecord,
  messageIdOf,
  type TranscriptReader,
  type TranscriptStep,
  textOfUnknown,
  unreadableStep,
} from '../../../lib/run-timeline/transcript.ts';
import { ADAPTER_ID } from './adapter-id.ts';

type Item = Record<string, unknown>;

function baseId(id: unknown): string | undefined {
  if (typeof id !== 'string') return undefined;
  const colon = id.indexOf(':');
  return colon === -1 ? id : id.slice(0, colon);
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return textOfUnknown(content);
  return content
    .flatMap((part) =>
      isRecord(part) && typeof part.text === 'string' ? [part.text] : [],
    )
    .join('\n');
}

function isAssistantItem(item: Item): boolean {
  if (item.type === 'function_call' || item.type === 'reasoning') return true;
  return item.type === 'message' && item.role === 'assistant';
}

function parseArgs(args: unknown): unknown {
  if (typeof args !== 'string') return args ?? {};
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

export function readOpenAiTranscript(messages: unknown[]): TranscriptStep[] {
  const steps: TranscriptStep[] = [];
  let assistant:
    | {
        base: string | undefined;
        step: Extract<TranscriptStep, { kind: 'assistant' }>;
      }
    | undefined;
  const flush = () => {
    if (assistant) steps.push(assistant.step);
    assistant = undefined;
  };

  for (const raw of messages) {
    if (!isRecord(raw) || !isRecord(raw.item)) {
      flush();
      steps.push(unreadableStep(raw));
      continue;
    }
    const item = raw.item;
    const id = messageIdOf(raw);
    if (
      raw.isSystem === true ||
      item.role === 'developer' ||
      item.role === 'system'
    ) {
      flush();
      steps.push({ ...id, kind: 'system', text: contentText(item.content) });
      continue;
    }
    if (isAssistantItem(item)) {
      const base = baseId(raw.id);
      if (!assistant || assistant.base !== base) {
        flush();
        assistant = {
          base,
          step: {
            ...(base !== undefined && { messageId: base }),
            kind: 'assistant',
            toolCalls: [],
          },
        };
      }
      const step = assistant.step;
      if (item.type === 'function_call') {
        step.toolCalls.push({
          id: typeof item.call_id === 'string' ? item.call_id : '',
          name: typeof item.name === 'string' ? item.name : '[unnamed tool]',
          args: parseArgs(item.arguments),
        });
      } else if (item.type === 'message') {
        const text = contentText(item.content);
        step.text = step.text === undefined ? text : `${step.text}\n${text}`;
      } else {
        const summary = Array.isArray(item.summary)
          ? item.summary
              .map((part) => (isRecord(part) ? textOfUnknown(part.text) : ''))
              .join('')
          : '';
        if (summary) {
          step.thinking =
            step.thinking === undefined
              ? summary
              : `${step.thinking}\n${summary}`;
        }
      }
      continue;
    }
    flush();
    if (item.type === 'function_call_output') {
      steps.push({
        ...id,
        kind: 'tool.result',
        toolCallId: typeof item.call_id === 'string' ? item.call_id : '',
        value: textOfUnknown(item.output),
      });
      continue;
    }
    if (item.role === 'user') {
      steps.push({ ...id, kind: 'human', text: contentText(item.content) });
      continue;
    }
    steps.push(unreadableStep(raw));
  }
  flush();
  return steps;
}

export const openaiTranscriptReader: TranscriptReader = {
  adapter: ADAPTER_ID,
  read: readOpenAiTranscript,
};
