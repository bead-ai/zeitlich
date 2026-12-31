import type { TokenCounts, UsageByModel } from './types.ts';

/** A model's price in US dollars per million tokens. */
export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  /** Writes at the default (5-minute, or OpenAI's 30-minute) lifetime. */
  cacheWritePerMTok: number;
  /** Anthropic's 1-hour writes. Defaults to `cacheWritePerMTok`. */
  cacheWrite1hPerMTok?: number;
}

/** Prices keyed by {@link canonicalModelId}. */
export type ModelPriceTable = Record<string, ModelPrice>;

export interface CostEstimate {
  totalUsd: number;
  byModel: Record<string, number>;
  /** Usage keys with no price in the table, left out of `totalUsd`. */
  unpriced: string[];
}

/** A cost split by the kind of token that incurred it, in US dollars. */
export interface TokenTypeCost {
  inputUsd: number;
  /** Writes at the default lifetime, the 1-hour ones excluded. */
  cacheWriteUsd: number;
  cacheWrite1hUsd: number;
  cacheReadUsd: number;
  /** Reasoning included. */
  outputUsd: number;
  totalUsd: number;
}

export interface CostBreakdown extends TokenTypeCost {
  /** Keyed by {@link canonicalModelId}, so a model's routes add up. */
  byModel: Record<string, TokenTypeCost>;
  /** Usage keys with no price in the table, left out of every sum. */
  unpriced: string[];
}

const PER_TOKEN = 1 / 1_000_000;

/**
 * The id a model is priced under, from a usage key (`<provider>:<model>`).
 * Each route names a model its own way, so the route's wrapping is removed:
 * the provider, an inference-profile region, the vendor prefix, and version
 * or date suffixes. `bedrock:global.anthropic.claude-opus-4-6-v1`,
 * `bedrock-mantle:anthropic.claude-opus-4-6-v1` and
 * `vertex:claude-opus-4-6@20260115` are all `claude-opus-4-6`.
 */
export function canonicalModelId(usageKey: string): string {
  const separator = usageKey.indexOf(':');
  const model = separator === -1 ? usageKey : usageKey.slice(separator + 1);
  return model
    .replace(/^(global|us|eu|apac|au|jp)\./, '')
    .replace(/^(anthropic|openai)\./, '')
    .replace(/@.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/-v\d+$/, '')
    .replace(/-\d{8}$/, '');
}

const NO_COST: TokenTypeCost = {
  inputUsd: 0,
  cacheWriteUsd: 0,
  cacheWrite1hUsd: 0,
  cacheReadUsd: 0,
  outputUsd: 0,
  totalUsd: 0,
};

function addCosts(left: TokenTypeCost, right: TokenTypeCost): TokenTypeCost {
  return {
    inputUsd: left.inputUsd + right.inputUsd,
    cacheWriteUsd: left.cacheWriteUsd + right.cacheWriteUsd,
    cacheWrite1hUsd: left.cacheWrite1hUsd + right.cacheWrite1hUsd,
    cacheReadUsd: left.cacheReadUsd + right.cacheReadUsd,
    outputUsd: left.outputUsd + right.outputUsd,
    totalUsd: left.totalUsd + right.totalUsd,
  };
}

function costOf(counts: TokenCounts, price: ModelPrice): TokenTypeCost {
  const writes1h = counts.cachedWrite1hTokens ?? 0;
  const cost = {
    inputUsd: PER_TOKEN * (counts.inputTokens ?? 0) * price.inputPerMTok,
    cacheWriteUsd:
      PER_TOKEN *
      ((counts.cachedWriteTokens ?? 0) - writes1h) *
      price.cacheWritePerMTok,
    cacheWrite1hUsd:
      PER_TOKEN *
      writes1h *
      (price.cacheWrite1hPerMTok ?? price.cacheWritePerMTok),
    cacheReadUsd:
      PER_TOKEN * (counts.cachedReadTokens ?? 0) * price.cacheReadPerMTok,
    outputUsd: PER_TOKEN * (counts.outputTokens ?? 0) * price.outputPerMTok,
  };
  return {
    ...cost,
    totalUsd:
      cost.inputUsd +
      cost.cacheWriteUsd +
      cost.cacheWrite1hUsd +
      cost.cacheReadUsd +
      cost.outputUsd,
  };
}

export function costBreakdown(
  byModel: UsageByModel,
  table: ModelPriceTable,
): CostBreakdown {
  const breakdown: CostBreakdown = { ...NO_COST, byModel: {}, unpriced: [] };
  for (const [key, counts] of Object.entries(byModel)) {
    const model = canonicalModelId(key);
    const price = table[model];
    if (!price) {
      breakdown.unpriced.push(key);
      continue;
    }
    const cost = costOf(counts, price);
    breakdown.byModel[model] = addCosts(
      breakdown.byModel[model] ?? NO_COST,
      cost,
    );
    Object.assign(breakdown, addCosts(breakdown, cost));
  }
  return breakdown;
}

/** Prices usage per model. Pure, so workflow code may call it. */
export function estimateCost(
  byModel: UsageByModel,
  table: ModelPriceTable,
): CostEstimate {
  const estimate: CostEstimate = { totalUsd: 0, byModel: {}, unpriced: [] };
  for (const [key, counts] of Object.entries(byModel)) {
    const price = table[canonicalModelId(key)];
    if (!price) {
      estimate.unpriced.push(key);
      continue;
    }
    const usd = costOf(counts, price).totalUsd;
    estimate.byModel[key] = usd;
    estimate.totalUsd += usd;
  }
  return estimate;
}
