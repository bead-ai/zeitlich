import { modelOnly } from './model-only.ts';
import { anthropicReaderMessage, readerMessage } from './reader-view.ts';

import { describe, expect, it } from 'vitest';

const userMessage = (content: unknown[]) =>
  JSON.stringify({ id: 'm1', message: { role: 'user', content } });

const read = (serialized: string) => {
  const shown = readerMessage('anthropic', serialized);
  return shown === null ? null : (JSON.parse(shown) as unknown);
};

describe('readerMessage', () => {
  it('shows a person the words they wrote and none of what the run told the model beside them', () => {
    const stored = userMessage([
      modelOnly({ type: 'text', text: '<available_files>…</available_files>' }),
      modelOnly({ type: 'text', text: 'Stopped.' }, 'stopped'),
      { type: 'text', text: 'Check row 4.' },
    ]);
    expect(read(stored)).toEqual({
      id: 'm1',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Check row 4.' }],
      },
      notices: ['stopped'],
    });
  });

  it('leaves out a message the run wrote whole', () => {
    expect(
      read(userMessage([modelOnly({ type: 'text', text: 'Keep going.' })])),
    ).toBeNull();
  });

  it('takes the notice out of a tool result and keeps the result', () => {
    const stored = userMessage([
      {
        type: 'tool_result',
        tool_use_id: 't1',
        content: [
          modelOnly({ type: 'text', text: '<file_changes>a</file_changes>' }),
          { type: 'text', text: 'done' },
        ],
      },
    ]);
    expect(read(stored)).toEqual({
      id: 'm1',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            content: [{ type: 'text', text: 'done' }],
          },
        ],
      },
    });
  });

  it('leaves the model’s own messages as stored', () => {
    const stored = JSON.stringify({
      id: 'a1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
    });
    expect(readerMessage('anthropic', stored)).toBe(stored);
  });
});

describe('anthropicReaderMessage', () => {
  const readGemini = (stored: unknown) => {
    const shown = anthropicReaderMessage('googleGenAI', JSON.stringify(stored));
    return shown === null ? null : (JSON.parse(shown) as unknown);
  };

  it('shows a Gemini model turn as its words and tool calls, without its thoughts', () => {
    expect(
      readGemini({
        id: 'a1',
        createdAt: '2026-12-21T15:30:00.000Z',
        usage: { inputTokens: 10 },
        content: {
          role: 'model',
          parts: [
            { text: 'Weighing the samples', thought: true },
            { text: 'Reading the ledger.' },
            {
              functionCall: { id: 'c1', name: 'Read', args: { path: '/a' } },
              thoughtSignature: 'sig',
            },
          ],
        },
      }),
    ).toEqual({
      id: 'a1',
      createdAt: '2026-12-21T15:30:00.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Reading the ledger.' },
          { type: 'tool_use', id: 'c1', name: 'Read', input: { path: '/a' } },
        ],
      },
    });
  });

  it('joins the text a Gemini answer was streamed in, around its tool calls', () => {
    expect(
      readGemini({
        id: 'a2',
        content: {
          role: 'model',
          parts: [
            { text: 'Read' },
            { text: 'ing the ', thought: true },
            { text: 'ing the [led' },
            { text: 'ger](/a).' },
            { functionCall: { id: 'c1', name: 'Read', args: {} } },
            { text: '| a |\n' },
            { text: '| 1 |' },
          ],
        },
      }),
    ).toEqual({
      id: 'a2',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Reading the [ledger](/a).' },
          { type: 'tool_use', id: 'c1', name: 'Read', input: {} },
          { type: 'text', text: '| a |\n| 1 |' },
        ],
      },
    });
  });

  it('shows Gemini tool results as text a reader can match to their calls', () => {
    expect(
      readGemini({
        id: 'u1',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'c1',
                name: 'Read',
                response: { result: 'rows' },
              },
            },
            {
              functionResponse: {
                id: 'c2',
                name: 'Look',
                response: { output: 'a chart' },
                parts: [
                  { inlineData: { data: 'AAAA', mimeType: 'image/png' } },
                ],
              },
            },
            {
              functionResponse: {
                id: 'c3',
                name: 'Grep',
                response: { error: 'no match' },
              },
            },
          ],
        },
      }),
    ).toEqual({
      id: 'u1',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'c1', content: 'rows' },
          { type: 'tool_result', tool_use_id: 'c2', content: 'a chart' },
          {
            type: 'tool_result',
            tool_use_id: 'c3',
            content: '{"error":"no match"}',
          },
        ],
      },
    });
  });

  it('leaves out what the run told the model on a Gemini thread too', () => {
    expect(
      readGemini({
        id: 'u2',
        content: {
          role: 'user',
          parts: [
            modelOnly({ text: '<available_files>…</available_files>' }),
            { text: 'Check row 4.' },
          ],
        },
      }),
    ).toEqual({
      id: 'u2',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Check row 4.' }],
      },
    });
    expect(
      readGemini({
        id: 'u3',
        content: { role: 'user', parts: [modelOnly({ text: 'Keep going.' })] },
      }),
    ).toBeNull();
  });

  it('leaves an Anthropic thread’s messages as readerMessage shows them', () => {
    const stored = JSON.stringify({
      id: 'a1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
    });
    expect(anthropicReaderMessage('anthropic', stored)).toBe(stored);
  });
});
