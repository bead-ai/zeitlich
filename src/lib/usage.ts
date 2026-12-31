import {
  type SessionUsage,
  type TokenCounts,
  type TokenUsage,
  UNKNOWN_MODEL,
  type UsageByModel,
} from './types.ts';

const TOKEN_COUNT_KEYS = [
  'inputTokens',
  'outputTokens',
  'cachedWriteTokens',
  'cachedWrite1hTokens',
  'cachedReadTokens',
  'reasonTokens',
] as const satisfies readonly (keyof TokenCounts)[];

/** Sums two counts, keeping only the fields at least one of them reports. */
export function addTokenCounts(left: TokenCounts, right: TokenCounts) {
  const sum: TokenCounts = {};
  for (const key of TOKEN_COUNT_KEYS) {
    if (left[key] === undefined && right[key] === undefined) continue;
    sum[key] = (left[key] ?? 0) + (right[key] ?? 0);
  }
  return sum;
}

/** Sums two per-model splits, model by model. */
export function addUsageByModel(left: UsageByModel, right: UsageByModel) {
  const sum: UsageByModel = { ...left };
  for (const [model, counts] of Object.entries(right)) {
    const added = addTokenCounts(sum[model] ?? {}, counts);
    if (Object.keys(added).length > 0) sum[model] = added;
  }
  return sum;
}

/**
 * The per-model split of `usage`: its own `byModel` when it carries one
 * (aggregated usage), else all of it under `model` (a single call's).
 */
export function toUsageByModel(usage: TokenUsage, model = UNKNOWN_MODEL) {
  if (usage.byModel) return usage.byModel;
  return addUsageByModel({}, { [model]: usage });
}

/**
 * How long the thread was when this call sent it: the full prompt, system
 * prompt and tools included. Unlike the usage totals, which add every call's
 * prompt again, this is the size of one call's context window.
 */
export function contextTokens(usage: TokenUsage) {
  return (
    usage.promptTokens ??
    (usage.inputTokens ?? 0) +
      (usage.cachedReadTokens ?? 0) +
      (usage.cachedWriteTokens ?? 0)
  );
}

export function sumUsageByModel(byModel: UsageByModel) {
  return Object.values(byModel).reduce<TokenCounts>(
    (sum, counts) => addTokenCounts(sum, counts),
    {},
  );
}

/** Builds the state manager's usage report from its per-model splits. */
export function toSessionUsage(
  byModel: UsageByModel,
  ownByModel: UsageByModel,
  turns: number,
) {
  const totals = sumUsageByModel(byModel);
  const usage: SessionUsage = {
    totalInputTokens: totals.inputTokens ?? 0,
    totalOutputTokens: totals.outputTokens ?? 0,
    totalCachedWriteTokens: totals.cachedWriteTokens ?? 0,
    totalCachedWrite1hTokens: totals.cachedWrite1hTokens ?? 0,
    totalCachedReadTokens: totals.cachedReadTokens ?? 0,
    totalReasonTokens: totals.reasonTokens ?? 0,
    turns,
    byModel,
    ownByModel,
  };
  return usage;
}

function subtractUsageByModel(end: UsageByModel, start: UsageByModel) {
  const diff: UsageByModel = {};
  for (const [model, counts] of Object.entries(end)) {
    const before = start[model];
    const delta: TokenCounts = {};
    let changed = before === undefined;
    for (const key of TOKEN_COUNT_KEYS) {
      const value = counts[key];
      if (value === undefined) continue;
      delta[key] = value - (before?.[key] ?? 0);
      if (delta[key] !== 0) changed = true;
    }
    if (changed) diff[model] = delta;
  }
  return diff;
}

/**
 * What a state manager accrued between two of its reports, so a session that
 * reuses a manager reports only its own share.
 */
export function sessionUsageSince(end: SessionUsage, start: SessionUsage) {
  return toSessionUsage(
    subtractUsageByModel(end.byModel, start.byModel),
    subtractUsageByModel(end.ownByModel, start.ownByModel),
    end.turns - start.turns,
  );
}

/** A session's usage under the {@link TokenUsage} keys, with its split. */
export function sessionTokenUsage(usage: SessionUsage) {
  const tokenUsage: TokenUsage = {
    inputTokens: usage.totalInputTokens,
    outputTokens: usage.totalOutputTokens,
    cachedWriteTokens: usage.totalCachedWriteTokens,
    cachedWrite1hTokens: usage.totalCachedWrite1hTokens,
    cachedReadTokens: usage.totalCachedReadTokens,
    reasonTokens: usage.totalReasonTokens,
    byModel: usage.byModel,
  };
  return tokenUsage;
}
