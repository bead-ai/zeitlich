import { z } from 'zod';

/** The thread adapter a model is reached through. */
export const ModelProvider = z.enum(['anthropic', 'google', 'openai']);

export type ModelProviderType = z.infer<typeof ModelProvider>;

/**
 * How hard the model thinks. Each adapter maps it onto its own control:
 * Anthropic's effort, Gemini's thinking level, OpenAI's reasoning effort.
 */
export const ModelEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

export type ModelEffortType = z.infer<typeof ModelEffort>;

/** The model a session's calls go to, chosen by its host rather than its code. */
export const ModelSettings = z.object({
  provider: ModelProvider,
  model: z.string().min(1),
  effort: ModelEffort.optional(),
});

export type ModelSettingsType = z.infer<typeof ModelSettings>;

/**
 * An invoker (a model or a sidecar one) that hands each call to the one
 * `build` makes for the call's `modelSettings`, building each once per
 * distinct settings. A call without settings gets `build(undefined)`, the
 * host's default.
 */
export function createModelSettingsInvoker<
  C extends { modelSettings?: ModelSettingsType },
  R,
>(
  build: (settings: ModelSettingsType | undefined) => (config: C) => R,
): (config: C) => R {
  const built = new Map<string, (config: C) => R>();
  return (config: C) => {
    const settings = config.modelSettings;
    const key = settings
      ? `${settings.provider}:${settings.model}:${settings.effort ?? ''}`
      : '';
    let invoker = built.get(key);
    if (!invoker) {
      invoker = build(settings);
      built.set(key, invoker);
    }
    return invoker(config);
  };
}
