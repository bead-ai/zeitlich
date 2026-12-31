import type { ModelEffortType } from '../../../lib/model/settings.ts';

import { ThinkingLevel } from '@google/genai';

const THINKING_LEVELS: Partial<Record<ModelEffortType, ThinkingLevel>> = {
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
  xhigh: ThinkingLevel.XHIGH,
};

/** The thinking level an effort is sent to Gemini as. Gemini has no `max`. */
export function geminiThinkingLevel(effort: ModelEffortType): ThinkingLevel {
  const level = THINKING_LEVELS[effort];
  if (!level) throw new Error(`Gemini has no "${effort}" thinking level`);
  return level;
}
