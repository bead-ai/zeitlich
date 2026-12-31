import type { AnthropicProvider } from '../../adapters/thread/anthropic/client.ts';
import type { AnthropicPrimaryRoute } from '../../adapters/thread/anthropic/route-chain.ts';
import type { OpenAiProvider } from '../../adapters/thread/openai/client.ts';
import type { ModelPrice, ModelPriceTable } from '../pricing.ts';
import type { ModelEffortType, ModelProviderType } from './settings.ts';

interface ModelEntryBase {
  provider: ModelProviderType;
  /** Unset where not recorded, so no role can offer an effort for it. */
  efforts?: readonly ModelEffortType[];
  /** Unset leaves the model reported as unpriced, not costed at a guess. */
  price?: ModelPrice;
}

export interface AnthropicModelEntry extends ModelEntryBase {
  provider: 'anthropic';
  /** Omitting a route makes resolving it throw, rather than call another model. */
  routes?: Readonly<Partial<Record<AnthropicProvider, string>>>;
  /** Required with `routes`; an agent may still start elsewhere. */
  primaryRoute?: AnthropicPrimaryRoute;
}

export interface OpenAiModelEntry extends ModelEntryBase {
  provider: 'openai';
  routes: Readonly<Partial<Record<OpenAiProvider, string>>>;
}

export interface GoogleModelEntry extends ModelEntryBase {
  provider: 'google';
}

export type ModelEntry =
  AnthropicModelEntry | OpenAiModelEntry | GoogleModelEntry;

const EVERY_EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const EFFORTS_BEFORE_XHIGH = ['low', 'medium', 'high', 'max'] as const;

/**
 * A price built from Anthropic's standard multipliers: 5-minute cache writes
 * at 1.25x input, 1-hour writes at 2x, reads at 0.1x unless the model's own
 * read price differs.
 */
function claudePrice(
  inputPerMillionTokens: number,
  outputPerMillionTokens: number,
  cacheReadPerMillionTokens = inputPerMillionTokens * 0.1,
): ModelPrice {
  return {
    inputPerMTok: inputPerMillionTokens,
    outputPerMTok: outputPerMillionTokens,
    cacheReadPerMTok: cacheReadPerMillionTokens,
    cacheWritePerMTok: inputPerMillionTokens * 1.25,
    cacheWrite1hPerMTok: inputPerMillionTokens * 2,
  };
}

/**
 * A Gemini price at Vertex's global endpoint. An explicit cache is written at
 * the input rate; its hourly storage is not priced.
 */
function geminiPrice(
  inputPerMillionTokens: number,
  outputPerMillionTokens: number,
  cacheReadPerMillionTokens: number,
): ModelPrice {
  return {
    inputPerMTok: inputPerMillionTokens,
    outputPerMTok: outputPerMillionTokens,
    cacheReadPerMTok: cacheReadPerMillionTokens,
    cacheWritePerMTok: inputPerMillionTokens,
  };
}

/**
 * Every model the agents can call or be billed for, keyed by the id
 * {@link canonicalModelId} gives its usage.
 *
 * Prices are list prices in USD per million tokens: Anthropic's as of
 * 2026-12-15 (https://platform.claude.com/docs/en/about-claude/pricing),
 * Gemini's at Vertex's global endpoint as of 2026-12-21
 * (https://cloud.google.com/model-garden/pricing). Bedrock and Vertex bill
 * Claude on their own price lists, so costs priced here are estimates.
 */
export const MODELS = {
  'claude-fable-5-2': {
    provider: 'anthropic',
    efforts: EVERY_EFFORT,
    price: claudePrice(8, 40, 0.2),
  },
  'claude-mythos-5-2': {
    provider: 'anthropic',
    efforts: EVERY_EFFORT,
    price: claudePrice(8, 40, 0.2),
  },
  'claude-fable-5-1': {
    provider: 'anthropic',
    efforts: EVERY_EFFORT,
    price: claudePrice(10, 50, 0.25),
  },
  'claude-mythos-5-1': {
    provider: 'anthropic',
    efforts: EVERY_EFFORT,
    price: claudePrice(10, 50, 0.25),
  },
  'claude-fable-5': {
    provider: 'anthropic',
    efforts: EVERY_EFFORT,
    price: claudePrice(10, 50),
  },
  'claude-mythos-5': {
    provider: 'anthropic',
    efforts: EVERY_EFFORT,
    price: claudePrice(10, 50),
  },
  'claude-opus-5-5': {
    provider: 'anthropic',
    routes: {
      bedrock: 'global.anthropic.claude-opus-5-5',
      'bedrock-mantle': 'anthropic.claude-opus-5-5',
      vertex: 'claude-opus-5-5',
    },
    primaryRoute: 'bedrock-mantle',
    efforts: EVERY_EFFORT,
    price: claudePrice(4, 20, 0.2),
  },
  'claude-opus-5': {
    provider: 'anthropic',
    efforts: EVERY_EFFORT,
    price: claudePrice(5, 25),
  },
  'claude-opus-4-8': {
    provider: 'anthropic',
    efforts: EVERY_EFFORT,
    price: claudePrice(5, 25),
  },
  'claude-opus-4-7': {
    provider: 'anthropic',
    efforts: EVERY_EFFORT,
    price: claudePrice(5, 25),
  },
  'claude-opus-4-6': {
    provider: 'anthropic',
    routes: {
      bedrock: 'global.anthropic.claude-opus-4-6-v1',
      'bedrock-mantle': 'anthropic.claude-opus-4-6-v1',
      vertex: 'claude-opus-4-6',
    },
    primaryRoute: 'bedrock',
    efforts: EFFORTS_BEFORE_XHIGH,
    price: claudePrice(5, 25),
  },
  'claude-opus-4-5': {
    provider: 'anthropic',
    efforts: ['low', 'medium', 'high'],
    price: claudePrice(5, 25),
  },
  'claude-sonnet-5-6': {
    provider: 'anthropic',
    // Not served on Mantle.
    routes: {
      bedrock: 'global.anthropic.claude-sonnet-5-6',
      vertex: 'claude-sonnet-5-6',
    },
    primaryRoute: 'bedrock',
    efforts: EVERY_EFFORT,
    price: claudePrice(2, 10, 0.1),
  },
  'claude-sonnet-5-5': {
    provider: 'anthropic',
    // Mantle's id names Sonnet 5, so the chain starts on Bedrock Runtime and
    // reaches Mantle only for a thread fixed there.
    routes: {
      bedrock: 'global.anthropic.claude-sonnet-5-5',
      'bedrock-mantle': 'anthropic.claude-sonnet-5',
      vertex: 'claude-sonnet-5-5',
    },
    primaryRoute: 'bedrock',
    efforts: EVERY_EFFORT,
    price: claudePrice(2, 10, 0.1),
  },
  'claude-sonnet-5': {
    provider: 'anthropic',
    efforts: EVERY_EFFORT,
    price: claudePrice(2, 10),
  },
  'claude-sonnet-4-6': {
    provider: 'anthropic',
    routes: {
      bedrock: 'global.anthropic.claude-sonnet-4-6',
      'bedrock-mantle': 'anthropic.claude-sonnet-4-6',
      vertex: 'claude-sonnet-4-6',
    },
    primaryRoute: 'bedrock',
    efforts: EFFORTS_BEFORE_XHIGH,
    price: claudePrice(3, 15),
  },
  'claude-sonnet-4-5': {
    provider: 'anthropic',
    efforts: [],
    price: claudePrice(3, 15),
  },
  'claude-haiku-5-5': {
    provider: 'anthropic',
    routes: {
      bedrock: 'global.anthropic.claude-haiku-5-5',
      'bedrock-mantle': 'anthropic.claude-haiku-5-5',
      vertex: 'claude-haiku-5-5',
    },
    primaryRoute: 'bedrock-mantle',
    efforts: EVERY_EFFORT,
    // The rate for prompts up to 100K tokens; longer prompts cost 5x.
    price: claudePrice(0.1, 0.5),
  },
  'claude-haiku-4-5': {
    provider: 'anthropic',
    efforts: [],
    price: claudePrice(1, 5),
  },
  // Mantle addresses the bare id; Bedrock Runtime only a cross-region
  // inference profile.
  'gpt-6-astra': {
    provider: 'openai',
    routes: {
      bedrock: 'global.openai.gpt-6-astra',
      'bedrock-mantle': 'openai.gpt-6-astra',
    },
  },
  'gemini-4-neon': {
    provider: 'google',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    // Prompts over 200K tokens cost the same.
    price: geminiPrice(3, 15, 0.15),
  },
  'gemini-3.8-flash': {
    provider: 'google',
    // The standard price from 2027-01-01; until then it is billed at half.
    price: geminiPrice(1.5, 7.5, 0.15),
  },
} as const satisfies Record<string, ModelEntry>;

export type ModelId = keyof typeof MODELS;

export const MODEL_PRICES: ModelPriceTable = Object.fromEntries(
  Object.entries(MODELS as Record<string, ModelEntry>).flatMap(([id, entry]) =>
    entry.price ? [[id, entry.price]] : [],
  ),
);

export function isModelId(id: string): id is ModelId {
  return Object.hasOwn(MODELS, id);
}

/** @throws for an id missing from {@link MODELS}, which is a defect. */
export function modelEntry(id: string): ModelEntry {
  if (!isModelId(id)) throw new Error(`Model "${id}" is not in the registry`);
  return MODELS[id];
}

export interface AnthropicModelRoute {
  /** One id per route, as `resolveAnthropicModel` takes it. */
  model: Partial<Record<AnthropicProvider, string>>;
  primaryRoute: AnthropicPrimaryRoute;
}

/** @throws for a model with no Claude routes, which is a defect. */
export function anthropicModel(id: string): AnthropicModelRoute {
  const entry = modelEntry(id);
  if (entry.provider !== 'anthropic' || !entry.routes || !entry.primaryRoute) {
    throw new Error(`Model "${id}" has no Claude routes`);
  }
  return { model: { ...entry.routes }, primaryRoute: entry.primaryRoute };
}

/** @throws for a model with no OpenAI routes, which is a defect. */
export function openAiModel(
  id: string,
): Partial<Record<OpenAiProvider, string>> {
  const entry = modelEntry(id);
  if (entry.provider !== 'openai') {
    throw new Error(`Model "${id}" has no OpenAI routes`);
  }
  return { ...entry.routes };
}
