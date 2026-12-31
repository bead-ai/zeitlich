import { parseTurnNote } from './schema.ts';
import {
  aggregateThinking,
  readThinkingShares,
  thinkingBreakdown,
} from './thinking.ts';
import type { SidecarEntry } from './types.ts';

import { describe, expect, it } from 'vitest';

const TOPICS: [string, ...string[]] = [
  'evidence',
  'conclusions',
  'layout',
  'tools',
];

describe('readThinkingShares', () => {
  it('reads percents into shares that sum to 1, dropping topics it was not given', () => {
    expect(
      readThinkingShares('evidence 60%; conclusions 30; guessing 10', TOPICS),
    ).toEqual([
      { topic: 'evidence', share: 0.667 },
      { topic: 'conclusions', share: 0.333 },
    ]);
  });

  it('weighs a topic with no percent as the mean of the others, or equally', () => {
    expect(readThinkingShares('evidence 60, layout', TOPICS)).toEqual([
      { topic: 'evidence', share: 0.5 },
      { topic: 'layout', share: 0.5 },
    ]);
    expect(readThinkingShares('evidence; tools', TOPICS)).toEqual([
      { topic: 'evidence', share: 0.5 },
      { topic: 'tools', share: 0.5 },
    ]);
  });

  it('keeps the three largest and adds up a topic written twice', () => {
    expect(
      readThinkingShares(
        'evidence 10; conclusions 20; layout 30; tools 40; evidence 15',
        TOPICS,
      ).map(({ topic }) => topic),
    ).toEqual(['tools', 'layout', 'evidence']);
  });

  it('gives nothing for an empty text or no topics', () => {
    expect(readThinkingShares('', TOPICS)).toEqual([]);
    expect(readThinkingShares('evidence 100', undefined)).toEqual([]);
    expect(readThinkingShares('evidence 0', TOPICS)).toEqual([]);
  });
});

describe('parseTurnNote', () => {
  const input = {
    text: 'Read the access log.',
    kind: 'explore',
    tools: [],
    refs: [],
    found: '',
    problems: [],
    thinking: 'evidence 80; layout 20',
  };

  it('keeps the split when the agent declares topics', () => {
    expect(
      parseTurnNote({ text: '', input }, undefined, undefined, {
        thinkingTopics: TOPICS,
      }).thinking,
    ).toEqual([
      { topic: 'evidence', share: 0.8 },
      { topic: 'layout', share: 0.2 },
    ]);
  });

  it('keeps none when it declares none', () => {
    expect(parseTurnNote({ text: '', input }).thinking).toBeUndefined();
  });
});

const entry = (
  fields: Pick<SidecarEntry, 'thinking' | 'thinkingChars'>,
): SidecarEntry => ({
  fromTurn: 1,
  toTurn: 1,
  text: 'note',
  at: '2026-01-01T00:00:00.000Z',
  ...fields,
});

describe('thinkingBreakdown', () => {
  it('weighs each note by the reasoning its turns carried', () => {
    expect(
      thinkingBreakdown([
        entry({
          thinking: [
            { topic: 'evidence', share: 0.75 },
            { topic: 'layout', share: 0.25 },
          ],
          thinkingChars: 4_000,
        }),
        entry({
          thinking: [{ topic: 'layout', share: 1 }],
          thinkingChars: 500,
        }),
        entry({ thinkingChars: 300 }),
        entry({ thinking: [{ topic: 'tools', share: 1 }] }),
      ]),
    ).toEqual({
      topics: [
        { topic: 'evidence', chars: 3_000 },
        { topic: 'layout', chars: 1_500 },
      ],
      unlabelledChars: 300,
    });
  });

  it('gives none when no note split its reasoning', () => {
    expect(thinkingBreakdown([entry({ thinkingChars: 300 })])).toBeUndefined();
  });
});

describe('aggregateThinking', () => {
  it('pools the reasoning and averages each run’s own share', () => {
    expect(
      aggregateThinking(
        [
          {
            topics: [
              { topic: 'evidence', chars: 9_000 },
              { topic: 'layout', chars: 1_000 },
            ],
            unlabelledChars: 100,
          },
          { topics: [{ topic: 'layout', chars: 1_000 }], unlabelledChars: 0 },
          null,
        ],
        { capped: true },
      ),
    ).toEqual({
      runs: 3,
      runsWithThinking: 2,
      topics: [
        {
          topic: 'evidence',
          chars: 9_000,
          share: 0.818,
          meanRunShare: 0.45,
          runs: 1,
        },
        {
          topic: 'layout',
          chars: 2_000,
          share: 0.182,
          meanRunShare: 0.55,
          runs: 2,
        },
      ],
      unlabelledChars: 100,
      capped: true,
    });
  });

  it('counts runs with no breakdown and reports no topics', () => {
    expect(aggregateThinking([null, undefined])).toEqual({
      runs: 2,
      runsWithThinking: 0,
      topics: [],
      unlabelledChars: 0,
    });
  });
});
