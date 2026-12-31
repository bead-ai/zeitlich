import { modelProviderForAdapter, runAgentScope } from './provider.ts';

import { describe, expect, it } from 'vitest';

describe('runAgentScope', () => {
  it('prefixes the scope with its provider, as the recorded activity names are', () => {
    expect(runAgentScope('anthropic', 'researchAgent')).toBe(
      'anthropicResearchAgent',
    );
    expect(runAgentScope('openai', 'TestingPlan')).toBe('openaiTestingPlan');
    expect(runAgentScope('google', 'researchAgent')).toBe(
      'googleResearchAgent',
    );
  });
});

describe('modelProviderForAdapter', () => {
  it('reads a thread back on the provider whose adapter wrote it', () => {
    expect(modelProviderForAdapter('anthropic')).toBe('anthropic');
    expect(modelProviderForAdapter('openai')).toBe('openai');
    expect(modelProviderForAdapter('googleGenAI')).toBe('google');
    expect(modelProviderForAdapter('langChain')).toBeUndefined();
  });
});
