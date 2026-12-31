import type { LocalStateSelector } from './types.ts';

/**
 * A `localState` selector for an array key that only ever grows by
 * appending — never reordered, never spliced. Returns the items added since
 * the baseline, based on length alone.
 *
 * Cheap, but wrong for a key that parallel tool calls or a fork's own
 * mutation could reorder or shrink; use {@link newItemsBy} for those.
 */
export function appendedItems<TItem>(
  inherited: TItem[],
  current: TItem[],
): TItem[] {
  return current.slice(inherited.length);
}

/**
 * A `localState` selector for an array key identified by a stable id per
 * item. Returns every current item whose id was not present in the
 * baseline — order-independent, so it stays correct across parallel tool
 * calls or a resolver that folds items in out of submission order.
 *
 * @param idOf - Extracts the identity a baseline/current item is compared by.
 */
export function newItemsBy<TItem>(
  idOf: (item: TItem) => string,
): LocalStateSelector<TItem[]> {
  return (inherited, current) => {
    const inheritedIds = new Set(inherited.map(idOf));
    return current.filter((item) => !inheritedIds.has(idOf(item)));
  };
}
