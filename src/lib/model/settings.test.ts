import type { BaseAgentState } from '../types.ts';
import {
  createModelSettingsInvoker,
  type ModelSettingsType,
} from './settings.ts';
import type { ModelInvokerConfig } from './types.ts';

import { describe, expect, it, vi } from 'vitest';

function config(modelSettings?: ModelSettingsType): ModelInvokerConfig {
  return {
    threadId: 'thread-1',
    agentName: 'Agent',
    state: {} as BaseAgentState,
    assistantMessageId: 'asst-1',
    ...(modelSettings && { modelSettings }),
  };
}

describe('createModelSettingsInvoker', () => {
  it('serves each call from the invoker built for its settings, building each once', async () => {
    const build = vi.fn(
      (settings: ModelSettingsType | undefined) => async () => ({
        message: settings ? `${settings.model}/${settings.effort}` : 'default',
        rawToolCalls: [],
      }),
    );
    const invoker = createModelSettingsInvoker(build);
    const neon: ModelSettingsType = {
      provider: 'google',
      model: 'gemini-4-neon',
      effort: 'high',
    };

    const answers = [
      await invoker(config()),
      await invoker(config(neon)),
      await invoker(config({ ...neon, effort: 'low' })),
      await invoker(config({ ...neon })),
    ].map((response) => response.message);

    expect(answers).toEqual([
      'default',
      'gemini-4-neon/high',
      'gemini-4-neon/low',
      'gemini-4-neon/high',
    ]);
    expect(build).toHaveBeenCalledTimes(3);
  });
});
