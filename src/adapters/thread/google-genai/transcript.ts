// A thought is a `text` part flagged `thought`. A string tool result is stored as `{ result }`, a text one as `{ output }`.

import {
  isRecord,
  messageIdOf,
  type TranscriptReader,
  type TranscriptStep,
  textOfUnknown,
  unreadableStep,
} from '../../../lib/run-timeline/transcript.ts';
import { ADAPTER_ID } from './adapter-id.ts';

type Part = Record<string, unknown>;

function partsOf(content: Record<string, unknown>): Part[] {
  return Array.isArray(content.parts)
    ? content.parts.filter((part): part is Part => isRecord(part))
    : [];
}

function textOf(parts: Part[]): string | undefined {
  const texts = parts.flatMap((part) =>
    typeof part.text === 'string' && part.thought !== true ? [part.text] : [],
  );
  return texts.length > 0 ? texts.join('\n') : undefined;
}

function thinkingOf(parts: Part[]): string | undefined {
  const thoughts = parts.flatMap((part) =>
    part.thought === true && typeof part.text === 'string' ? [part.text] : [],
  );
  return thoughts.length > 0 ? thoughts.join('\n') : undefined;
}

function responseText(response: unknown): string {
  if (isRecord(response)) {
    if (typeof response.output === 'string') return response.output;
    if (typeof response.result === 'string') return response.result;
  }
  return textOfUnknown(response);
}

export function readGoogleGenAiTranscript(
  messages: unknown[],
): TranscriptStep[] {
  const steps: TranscriptStep[] = [];
  for (const raw of messages) {
    if (!isRecord(raw) || !isRecord(raw.content)) {
      steps.push(unreadableStep(raw));
      continue;
    }
    const content = raw.content;
    const id = messageIdOf(raw);
    const parts = partsOf(content);
    if (content.role === 'system') {
      steps.push({ ...id, kind: 'system', text: textOf(parts) ?? '' });
      continue;
    }
    if (content.role === 'model') {
      const text = textOf(parts);
      const thinking = thinkingOf(parts);
      steps.push({
        ...id,
        kind: 'assistant',
        ...(text !== undefined && { text }),
        ...(thinking !== undefined && { thinking }),
        toolCalls: parts.flatMap((part) => {
          if (!isRecord(part.functionCall)) return [];
          const call = part.functionCall;
          return [
            {
              id: typeof call.id === 'string' ? call.id : '',
              name:
                typeof call.name === 'string' ? call.name : '[unnamed tool]',
              args: call.args ?? {},
            },
          ];
        }),
      });
      continue;
    }
    const responses = parts.filter((part) => isRecord(part.functionResponse));
    if (responses.length > 0) {
      for (const part of responses) {
        const response = part.functionResponse as Record<string, unknown>;
        steps.push({
          ...id,
          kind: 'tool.result',
          toolCallId: typeof response.id === 'string' ? response.id : '',
          ...(typeof response.name === 'string' && { toolName: response.name }),
          value: responseText(response.response),
        });
      }
      continue;
    }
    steps.push({ ...id, kind: 'human', text: textOf(parts) ?? '' });
  }
  return steps;
}

export const googleGenAITranscriptReader: TranscriptReader = {
  adapter: ADAPTER_ID,
  read: readGoogleGenAiTranscript,
};
