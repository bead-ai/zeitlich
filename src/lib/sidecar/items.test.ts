import { sidecarNoteFields } from './guidance.ts';
import { itemKey, readNoteItems } from './items.ts';
import { parseTurnNote } from './schema.ts';

import { describe, expect, it } from 'vitest';

describe('a note’s items', () => {
  it('reads each item once, in the order written, past quotes and spacing', () => {
    expect(
      readNoteItems(
        ' "criterion A";criterion  B ;\nCriterion a; ; criterion C; criterion D; criterion E',
      ),
    ).toEqual(['criterion A', 'criterion B', 'criterion C', 'criterion D']);
    expect(readNoteItems('')).toEqual([]);
  });

  it('matches a subject however its case, spacing or closing stop differ', () => {
    expect(itemKey('Criterion  B.')).toBe(itemKey('criterion B'));
    expect(itemKey('criterion B')).not.toBe(itemKey('criterion C'));
  });

  it('keeps items only when the note was asked for them', () => {
    const input = { text: 'Read the approvals.', items: 'criterion A' };
    expect(
      parseTurnNote({ text: '', input }, undefined, undefined, {
        items: true,
      }).items,
    ).toEqual(['criterion A']);
    expect(parseTurnNote({ text: '', input }).items).toBeUndefined();
  });

  it('asks for items only when the guidance says what one is', () => {
    expect(sidecarNoteFields({ items: 'a checklist entry' })).toEqual({
      items: true,
    });
    expect(sidecarNoteFields({ items: '  ' })).toBeUndefined();
    expect(sidecarNoteFields()).toBeUndefined();
  });
});
