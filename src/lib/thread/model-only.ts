/**
 * A content block the model reads and a reader of the thread does not: what
 * the session or the agent's run tells the model, beside or instead of what a
 * person wrote. The mark is a field on the stored block. Each adapter removes
 * it before a request and drops the block from its reader view.
 *
 * `notice` names what a reader is told in the block's place, such as that the
 * answer before was stopped, without the text the model was given.
 */
export type ModelOnly = true | { notice: string };

const MODEL_ONLY_KEY = 'modelOnly';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function modelOnly<T extends object>(block: T, notice?: string): T {
  return {
    ...block,
    [MODEL_ONLY_KEY]: notice === undefined ? true : { notice },
  };
}

export function modelOnlyMark(block: unknown): ModelOnly | undefined {
  if (!isRecord(block)) return undefined;
  const mark = block[MODEL_ONLY_KEY];
  if (mark === true) return true;
  if (isRecord(mark) && typeof mark.notice === 'string') {
    return { notice: mark.notice };
  }
  return undefined;
}

/**
 * The blocks of a message the session or the run wrote whole, each marked;
 * a notice rides on the first, so a reader is told it once.
 */
export function modelOnlyBlocks<T extends object>(
  blocks: readonly T[],
  mark: ModelOnly,
): T[] {
  const notice = mark === true ? undefined : mark.notice;
  return blocks.map((block, index) =>
    modelOnly(block, index === 0 ? notice : undefined),
  );
}

export function withoutModelOnlyMark<T>(block: T): T {
  if (!isRecord(block) || !(MODEL_ONLY_KEY in block)) return block;
  const { [MODEL_ONLY_KEY]: _mark, ...rest } = block;
  return rest as T;
}

/**
 * `blocks` without the model-only ones, and what a reader is told in their
 * place. `nested` takes the model-only blocks out of a block's own content,
 * such as a tool result's.
 */
export function readerBlocks(
  blocks: readonly unknown[],
  nested: (block: unknown) => unknown = (block) => block,
): { kept: unknown[]; notices: string[] } {
  return {
    kept: blocks.filter((block) => !modelOnlyMark(block)).map(nested),
    notices: blocks.flatMap((block) => {
      const mark = modelOnlyMark(block);
      return mark && mark !== true ? [mark.notice] : [];
    }),
  };
}
