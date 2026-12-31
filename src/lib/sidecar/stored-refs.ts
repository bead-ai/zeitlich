import type { RunAnalysis, RunFindingRef, RunResult } from './types.ts';

/**
 * A reference as a recorded analysis may hold it. Prompt version 8 named the
 * sheet and the workbook in fields of their own, and a whole sheet by leaving
 * out the id.
 */
export interface StoredFindingRef {
  kind: string;
  id?: string;
  within?: string[];
  sheet?: string;
  workbook?: string;
}

/** A result as a recorded analysis may hold it: prompt version 8 kept the number of a note in place of `refs`. */
export interface StoredRunResult extends Omit<RunResult, 'refs' | 'agreement'> {
  agreement: string;
  refs?: StoredFindingRef[];
  note?: string;
}

const placesOf = (
  places: readonly (string | undefined)[],
): Pick<RunFindingRef, 'within'> => {
  const within = places.filter((place) => place !== undefined);
  return within.length > 0 ? { within } : {};
};

export function readFindingRefs(
  refs: readonly StoredFindingRef[],
): RunFindingRef[] {
  return refs.flatMap(({ kind, id, within, sheet, workbook }) => {
    if (id !== undefined) {
      return [{ kind, id, ...placesOf(within ?? [sheet, workbook]) }];
    }
    return sheet === undefined
      ? []
      : [{ kind: 'sheet', id: sheet, ...placesOf([workbook]) }];
  });
}

export function readRunResult<T extends StoredRunResult>({
  note,
  refs,
  ...result
}: T): Omit<T, 'note' | 'refs'> & Pick<RunResult, 'refs'> {
  const read = refs
    ? readFindingRefs(refs)
    : note === undefined
      ? []
      : [{ kind: 'note', id: note }];
  return { ...result, ...(read.length > 0 && { refs: read }) };
}

const withRefs = <T extends { refs?: RunFindingRef[] }>(item: T): T =>
  item.refs ? { ...item, refs: readFindingRefs(item.refs) } : item;

/** A recorded analysis in the shape {@link RunAnalysis} has now. */
export function readRunAnalysis<
  T extends Pick<RunAnalysis, 'summary' | 'findings'>,
>(analysis: T): T {
  const { summary } = analysis;
  return {
    ...analysis,
    findings: analysis.findings.map(withRefs),
    ...(summary?.results && {
      summary: { ...summary, results: summary.results.map(readRunResult) },
    }),
  };
}
