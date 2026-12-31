// Stored envelope: `{ id, message: { role, content }, isSystem? }`. The
// adapter writes `tool_result` blocks without `is_error`.

import {
  isRecord,
  messageIdOf,
  type TranscriptReader,
  type TranscriptStep,
  textOfUnknown,
  unreadableStep,
} from '../../../lib/run-timeline/transcript.ts';
import { ADAPTER_ID } from './adapter-id.ts';

type Block = Record<string, unknown> & { type?: string };

function toBlocks(content: unknown): Block[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  return content.filter((block): block is Block => isRecord(block));
}

function textOf(blocks: Block[]): string | undefined {
  const parts = blocks.flatMap((block) =>
    block.type === 'text' && typeof block.text === 'string' ? [block.text] : [],
  );
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function thinkingOf(blocks: Block[]): string | undefined {
  const parts = blocks.flatMap((block) => {
    if (block.type === 'thinking' && typeof block.thinking === 'string') {
      return [block.thinking];
    }
    return block.type === 'redacted_thinking' ? ['[redacted thinking]'] : [];
  });
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function toolResultText(block: Block): string {
  const { content } = block;
  if (typeof content === 'string') return content;
  const text = textOf(toBlocks(content));
  return text ?? textOfUnknown(content);
}

export function readAnthropicTranscript(messages: unknown[]): TranscriptStep[] {
  const steps: TranscriptStep[] = [];
  for (const raw of messages) {
    if (!isRecord(raw) || !isRecord(raw.message)) {
      steps.push(unreadableStep(raw));
      continue;
    }
    const message = raw.message;
    const id = messageIdOf(raw);
    const blocks = toBlocks(message.content);
    if (raw.isSystem === true || message.role === 'system') {
      steps.push({
        ...id,
        kind: 'system',
        text:
          textOf(blocks) ??
          (isRecord(message.output_config)
            ? `[output_config: ${textOfUnknown(message.output_config)}]`
            : ''),
      });
      continue;
    }
    const toolResults = blocks.filter((block) => block.type === 'tool_result');
    if (toolResults.length > 0) {
      for (const result of toolResults) {
        steps.push({
          ...id,
          kind: 'tool.result',
          toolCallId:
            typeof result.tool_use_id === 'string' ? result.tool_use_id : '',
          value: toolResultText(result),
          ...(result.is_error === true && { isError: true }),
        });
      }
      const text = textOf(blocks);
      if (text !== undefined) steps.push({ ...id, kind: 'human', text });
      continue;
    }
    if (message.role === 'user') {
      steps.push({ ...id, kind: 'human', text: textOf(blocks) ?? '' });
      continue;
    }
    for (const block of blocks.filter((b) => b.type === 'compaction')) {
      steps.push({
        ...id,
        kind: 'system',
        text:
          typeof block.content === 'string'
            ? `[context compacted]\n${block.content}`
            : '[context compacted]',
      });
    }
    const text = textOf(blocks);
    const thinking = thinkingOf(blocks);
    steps.push({
      ...id,
      kind: 'assistant',
      ...(text !== undefined && { text }),
      ...(thinking !== undefined && { thinking }),
      toolCalls: blocks
        .filter((block) => block.type === 'tool_use')
        .map((call) => ({
          id: typeof call.id === 'string' ? call.id : '',
          name: typeof call.name === 'string' ? call.name : '[unnamed tool]',
          args: call.input ?? {},
        })),
    });
  }
  return steps;
}

export const anthropicTranscriptReader: TranscriptReader = {
  adapter: ADAPTER_ID,
  read: readAnthropicTranscript,
};
