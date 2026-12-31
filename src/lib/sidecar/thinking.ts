import {
  MAX_NOTE_THINKING_TOPICS,
  type RunThinkingAggregate,
  type RunThinkingBreakdown,
  type SidecarEntry,
  type SidecarThinkingShare,
} from './types.ts';

const SHARE = /^([a-z][a-z0-9_]*)\s*[:=]?\s*(\d{1,3}(?:\.\d+)?)?\s*%?$/i;

const rounded = (value: number): number => Math.round(value * 1000) / 1000;

/**
 * Reads a note's `thinking` text, `"<topic> <percent>; …"`, into shares that
 * sum to 1. A topic outside `topics` is dropped; one written without a
 * percent weighs as the others' mean, or equally when none has one. Past
 * {@link MAX_NOTE_THINKING_TOPICS}, the smallest go.
 */
export function readThinkingShares(
  text: string | undefined,
  topics: readonly string[] | undefined,
): SidecarThinkingShare[] {
  if (!text || !topics || topics.length === 0) return [];
  const known = new Set(topics);
  const weights = new Map<string, number | undefined>();
  for (const part of text.split(/[;,\n]/)) {
    const match = SHARE.exec(part.trim());
    const topic = match?.[1]?.toLowerCase();
    if (!topic || !known.has(topic)) continue;
    const weight = match?.[2] === undefined ? undefined : Number(match[2]);
    const before = weights.get(topic);
    weights.set(
      topic,
      weight === undefined ? before : (before ?? 0) + Math.max(0, weight),
    );
  }
  const given = [...weights.values()].filter(
    (weight): weight is number => weight !== undefined,
  );
  const fallback =
    given.length === 0
      ? 1
      : given.reduce((sum, weight) => sum + weight, 0) / given.length;
  const kept = [...weights.entries()]
    .map(([topic, weight]) => ({ topic, weight: weight ?? fallback }))
    .filter(({ weight }) => weight > 0)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, MAX_NOTE_THINKING_TOPICS);
  const total = kept.reduce((sum, { weight }) => sum + weight, 0);
  if (total === 0) return [];
  return kept.map(({ topic, weight }) => ({
    topic,
    share: rounded(weight / total),
  }));
}

/**
 * The notes' reasoning by topic, weighed by how much of it each note's turns
 * carried, added to `earlier` when given.
 */
export function thinkingBreakdown(
  entries: readonly SidecarEntry[],
  earlier?: RunThinkingBreakdown,
): RunThinkingBreakdown | undefined {
  const byTopic = new Map<string, number>(
    earlier?.topics.map(({ topic, chars }) => [topic, chars]),
  );
  let unlabelledChars = earlier?.unlabelledChars ?? 0;
  for (const entry of entries) {
    const chars = entry.thinkingChars ?? 0;
    if (chars === 0) continue;
    if (!entry.thinking || entry.thinking.length === 0) {
      unlabelledChars += chars;
      continue;
    }
    for (const { topic, share } of entry.thinking) {
      byTopic.set(topic, (byTopic.get(topic) ?? 0) + chars * share);
    }
  }
  if (byTopic.size === 0) return undefined;
  return {
    topics: [...byTopic.entries()]
      .map(([topic, chars]) => ({ topic, chars: Math.round(chars) }))
      .sort((a, b) => b.chars - a.chars),
    unlabelledChars,
  };
}

/** `runs` counts every breakdown given, missing ones included. */
export function aggregateThinking(
  breakdowns: readonly (RunThinkingBreakdown | null | undefined)[],
  options: { capped?: boolean } = {},
): RunThinkingAggregate {
  const byTopic = new Map<
    string,
    { chars: number; shareSum: number; runs: number }
  >();
  let runsWithThinking = 0;
  let labelledChars = 0;
  let unlabelledChars = 0;
  for (const breakdown of breakdowns) {
    if (!breakdown || breakdown.topics.length === 0) continue;
    const runChars = breakdown.topics.reduce(
      (sum, { chars }) => sum + chars,
      0,
    );
    if (runChars === 0) continue;
    runsWithThinking += 1;
    labelledChars += runChars;
    unlabelledChars += breakdown.unlabelledChars;
    for (const { topic, chars } of breakdown.topics) {
      const total = byTopic.get(topic) ?? { chars: 0, shareSum: 0, runs: 0 };
      byTopic.set(topic, {
        chars: total.chars + chars,
        shareSum: total.shareSum + chars / runChars,
        runs: total.runs + 1,
      });
    }
  }
  return {
    runs: breakdowns.length,
    runsWithThinking,
    topics: [...byTopic.entries()]
      .map(([topic, total]) => ({
        topic,
        chars: total.chars,
        share: rounded(total.chars / labelledChars),
        meanRunShare: rounded(total.shareSum / runsWithThinking),
        runs: total.runs,
      }))
      .sort((a, b) => b.chars - a.chars),
    unlabelledChars,
    ...(options.capped && { capped: true }),
  };
}
