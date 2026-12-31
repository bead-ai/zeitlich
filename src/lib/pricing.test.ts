import { canonicalModelId, costBreakdown, estimateCost } from './pricing.ts';

import { describe, expect, it } from 'vitest';

describe('canonicalModelId', () => {
  it.each([
    ['bedrock:global.anthropic.claude-opus-4-6-v1', 'claude-opus-4-6'],
    ['bedrock-mantle:anthropic.claude-opus-4-6-v1', 'claude-opus-4-6'],
    ['vertex:claude-opus-4-6@20260115', 'claude-opus-4-6'],
    [
      'bedrock:us.anthropic.claude-sonnet-4-5-20250929-v1:0',
      'claude-sonnet-4-5',
    ],
    ['bedrock-mantle:anthropic.claude-sonnet-5-5', 'claude-sonnet-5-5'],
    ['bedrock-mantle:openai.gpt-6-astra', 'gpt-6-astra'],
    ['unknown', 'unknown'],
  ])('maps %s to %s', (key, expected) => {
    expect(canonicalModelId(key)).toBe(expected);
  });
});

describe('estimateCost', () => {
  const table = {
    'claude-opus-4-6': {
      inputPerMTok: 5,
      outputPerMTok: 25,
      cacheReadPerMTok: 0.5,
      cacheWritePerMTok: 6.25,
      cacheWrite1hPerMTok: 10,
    },
  };

  it('prices every kind of token, the 1-hour writes at their own rate', () => {
    const estimate = estimateCost(
      {
        'bedrock:global.anthropic.claude-opus-4-6-v1': {
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cachedReadTokens: 2_000_000,
          cachedWriteTokens: 300_000,
          cachedWrite1hTokens: 100_000,
          reasonTokens: 50_000,
        },
      },
      table,
    );

    // 5 + 2.5 + 1 + 0.2 × 6.25 + 0.1 × 10; reasoning is inside output.
    expect(estimate.totalUsd).toBeCloseTo(10.75, 10);
    expect(estimate.unpriced).toEqual([]);
  });

  it('adds up the routes of one model and lists what it cannot price', () => {
    const estimate = estimateCost(
      {
        'bedrock-mantle:anthropic.claude-opus-4-6-v1': {
          inputTokens: 1_000_000,
        },
        'vertex:claude-opus-4-6@20260115': { outputTokens: 1_000_000 },
        'bedrock-mantle:openai.gpt-6-astra': { inputTokens: 1_000_000 },
      },
      table,
    );

    expect(estimate.totalUsd).toBeCloseTo(30, 10);
    expect(Object.keys(estimate.byModel)).toHaveLength(2);
    expect(estimate.unpriced).toEqual(['bedrock-mantle:openai.gpt-6-astra']);
  });
});

describe('costBreakdown', () => {
  const table = {
    'claude-opus-4-6': {
      inputPerMTok: 5,
      outputPerMTok: 25,
      cacheReadPerMTok: 0.5,
      cacheWritePerMTok: 6.25,
      cacheWrite1hPerMTok: 10,
    },
  };

  it("splits the cost by kind of token and merges a model's routes", () => {
    const breakdown = costBreakdown(
      {
        'bedrock:global.anthropic.claude-opus-4-6-v1': {
          inputTokens: 1_000_000,
          cachedWriteTokens: 300_000,
          cachedWrite1hTokens: 100_000,
        },
        'vertex:claude-opus-4-6@20260115': {
          outputTokens: 100_000,
          cachedReadTokens: 2_000_000,
        },
        'google-genai:gemini-3-pro': { inputTokens: 1_000_000 },
      },
      table,
    );

    expect(breakdown.inputUsd).toBeCloseTo(5, 10);
    expect(breakdown.cacheWriteUsd).toBeCloseTo(1.25, 10);
    expect(breakdown.cacheWrite1hUsd).toBeCloseTo(1, 10);
    expect(breakdown.cacheReadUsd).toBeCloseTo(1, 10);
    expect(breakdown.outputUsd).toBeCloseTo(2.5, 10);
    expect(breakdown.totalUsd).toBeCloseTo(10.75, 10);
    expect(breakdown.unpriced).toEqual(['google-genai:gemini-3-pro']);
    expect(Object.keys(breakdown.byModel)).toEqual(['claude-opus-4-6']);
    expect(breakdown.byModel['claude-opus-4-6'].totalUsd).toBeCloseTo(
      10.75,
      10,
    );
  });
});
