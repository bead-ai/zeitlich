import { modelOnly, modelOnlyMark } from '../../../lib/thread/model-only.ts';
import { toGoogleParts } from './content-blocks.ts';

import { describe, expect, it } from 'vitest';

describe('toGoogleParts', () => {
  it('turns text and base64 picture blocks into parts and drops cache points', () => {
    expect(
      toGoogleParts([
        { type: 'text', text: 'Sheet 1' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
        },
        { type: 'cachePoint', cachePoint: { type: 'default' } },
      ]),
    ).toEqual([
      { text: 'Sheet 1' },
      { inlineData: { data: 'AAAA', mimeType: 'image/png' } },
    ]);
  });

  it('keeps a block that is already a part, and its model-only mark', () => {
    const [kept, marked] = toGoogleParts([
      { inlineData: { data: 'AAAA', mimeType: 'image/jpeg' } },
      modelOnly({ type: 'text', text: 'Context' }, 'Notice'),
    ]);
    expect(kept).toEqual({
      inlineData: { data: 'AAAA', mimeType: 'image/jpeg' },
    });
    expect(marked?.text).toBe('Context');
    expect(modelOnlyMark(marked)).toEqual({ notice: 'Notice' });
  });

  it('refuses a block Gemini has no part for', () => {
    expect(() =>
      toGoogleParts([{ type: 'search_result', content: [] }]),
    ).toThrow('"search_result"');
  });
});
