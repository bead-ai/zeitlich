// A thought is a `text` part flagged `thought`. A string tool result is stored as `{ result }`, a text one as `{ output }`.

type Envelope = Record<string, unknown>;

const isRecord = (value: unknown): value is Envelope =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function resultText(response: unknown): string {
  if (isRecord(response)) {
    if (typeof response.output === 'string') return response.output;
    if (typeof response.result === 'string') return response.result;
  }
  return JSON.stringify(response ?? {});
}

function blockOf(part: unknown, fallbackId: string): Envelope | null {
  if (!isRecord(part)) return null;
  if (typeof part.text === 'string') {
    return part.thought === true ? null : { type: 'text', text: part.text };
  }
  if (isRecord(part.functionCall)) {
    const call = part.functionCall;
    return {
      type: 'tool_use',
      id: typeof call.id === 'string' ? call.id : fallbackId,
      name: typeof call.name === 'string' ? call.name : '',
      input: call.args ?? {},
    };
  }
  if (isRecord(part.functionResponse)) {
    const response = part.functionResponse;
    return {
      type: 'tool_result',
      tool_use_id: typeof response.id === 'string' ? response.id : fallbackId,
      content: resultText(response.response),
    };
  }
  return null;
}

/**
 * A Gemini thread's stored envelope, `{ id, content: { role, parts } }`, as
 * the Anthropic one, `{ id, message: { role, content } }`, for a reader that
 * parses only that shape. Adjacent text parts are joined into one block, and
 * thoughts, pictures and files are left out; null when the envelope holds no
 * content.
 */
export function anthropicEnvelopeOf(stored: Envelope): Envelope | null {
  const { content } = stored;
  if (!isRecord(content)) return null;
  const id = typeof stored.id === 'string' ? stored.id : '';
  const parts = Array.isArray(content.parts) ? content.parts : [];
  const blocks: Envelope[] = [];
  parts.forEach((part, index) => {
    const block = blockOf(part, `${id}:${index}`);
    if (!block) return;
    // A streamed answer is stored a chunk's parts at a time, so one paragraph
    // can span several text parts.
    const previous = blocks.at(-1);
    if (block.type === 'text' && previous?.type === 'text') {
      previous.text = `${String(previous.text)}${String(block.text)}`;
      return;
    }
    blocks.push(block);
  });
  return {
    id: stored.id,
    ...(content.role === 'system' && { isSystem: true }),
    ...(stored.createdAt !== undefined && { createdAt: stored.createdAt }),
    ...(stored.notices !== undefined && { notices: stored.notices }),
    message: {
      role: content.role === 'model' ? 'assistant' : 'user',
      content: blocks,
    },
  };
}
