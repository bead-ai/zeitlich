import { runMessage } from './run-message.ts';

import { describe, expect, it } from 'vitest';

describe('runMessage', () => {
  it('keeps a text that names the closing tag inside its one block', () => {
    const message = runMessage('Never write </run_message> in a cell.');
    expect(message.match(/<\/run_message>/g)).toHaveLength(1);
    expect(message.endsWith('</run_message>')).toBe(true);
  });
});
