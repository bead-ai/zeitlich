const WRITTEN_EVIDENCE = /^\s*t(?:urn)?\s*(\d{1,6})\s*(?::\s*([\s\S]*))?$/i;
const WRAPPED_QUOTE = /^["“]([^"“”]+)["”]$/;

/**
 * A piece of evidence as the sidecar writes it, `t12: the quote`, as the turn
 * and the quote; a text that names no turn is all quote. Anything but a text
 * is returned as it came.
 */
export function readWrittenEvidence(written: unknown): unknown {
  if (typeof written !== 'string') return written;
  const [, turn, rest] = WRITTEN_EVIDENCE.exec(written) ?? [];
  const text = (turn === undefined ? written : (rest ?? '')).trim();
  const quote = WRAPPED_QUOTE.exec(text)?.[1] ?? text;
  return {
    ...(turn !== undefined && { turn: Number(turn) }),
    ...(quote && { quote }),
  };
}
