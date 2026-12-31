import type { SessionUsage } from '../types.ts';

/**
 * Limits on what a session may spend, counting its subagents. Input counts
 * cache reads and writes too; cost needs the session's `pricing`.
 */
export interface SessionBudget {
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxTotalTokens?: number;
  maxCostUsd?: number;
}

/** The first limit `usage` has reached, or `undefined` while within budget. */
export function exceededBudgetLimit(
  usage: SessionUsage,
  budget: SessionBudget,
): keyof SessionBudget | undefined {
  const input =
    usage.totalInputTokens +
    usage.totalCachedReadTokens +
    usage.totalCachedWriteTokens;
  const spent: Record<keyof SessionBudget, number | undefined> = {
    maxInputTokens: input,
    maxOutputTokens: usage.totalOutputTokens,
    maxTotalTokens: input + usage.totalOutputTokens,
    maxCostUsd: usage.estimatedCostUsd,
  };
  return (Object.keys(spent) as (keyof SessionBudget)[]).find((limit) => {
    const max = budget[limit];
    const value = spent[limit];
    return max !== undefined && value !== undefined && value >= max;
  });
}
