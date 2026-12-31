import { canonicalModelId } from '../pricing.ts';
import {
  anthropicModel,
  MODEL_PRICES,
  MODELS,
  type ModelEntry,
} from './registry.ts';

import { describe, expect, it } from 'vitest';

const ENTRIES = Object.entries(MODELS as Record<string, ModelEntry>);

describe('MODELS', () => {
  it.each(
    ENTRIES.flatMap(([id, entry]) =>
      'routes' in entry && entry.routes
        ? Object.entries(entry.routes).map(([route, routeId]) => ({
            id,
            route,
            routeId,
          }))
        : [],
    ),
  )('prices $id on $route under a model it lists', ({ route, routeId }) => {
    expect(MODELS).toHaveProperty([canonicalModelId(`${route}:${routeId}`)]);
  });

  it('starts every routed Claude model on a route it has', () => {
    for (const [id, entry] of ENTRIES) {
      if (entry.provider !== 'anthropic' || !entry.routes) continue;
      const { model, primaryRoute } = anthropicModel(id);
      expect(model[primaryRoute], id).toBeTruthy();
    }
  });

  it('prices exactly the models that carry a price', () => {
    expect(Object.keys(MODEL_PRICES).sort()).toEqual(
      ENTRIES.filter(([, entry]) => entry.price)
        .map(([id]) => id)
        .sort(),
    );
    expect(MODEL_PRICES).not.toHaveProperty(['gpt-6-astra']);
  });
});

describe('anthropicModel', () => {
  it('refuses a model with no Claude routes', () => {
    expect(() => anthropicModel('claude-fable-5-2')).toThrow(
      /no Claude routes/,
    );
    expect(() => anthropicModel('gemini-4-neon')).toThrow(/no Claude routes/);
    expect(() => anthropicModel('claude-nope')).toThrow(/not in the registry/);
  });
});
