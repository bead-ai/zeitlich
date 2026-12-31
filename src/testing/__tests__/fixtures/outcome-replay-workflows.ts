import { proxyAnthropicThreadOps } from '../../../adapters/thread/anthropic/proxy.ts';
import {
  createAgentStateManager,
  createSession,
  defineTool,
  defineWorkflow,
  proxyRunAgent,
} from '../../../workflow.ts';

import { proxyActivities } from '@temporalio/workflow';
import { z } from 'zod';

const { recordReplayRun } = proxyActivities<{
  recordReplayRun(): Promise<void>;
}>({ startToCloseTimeout: '10s' });

export const OutcomeReplayAgent = defineWorkflow(
  { name: 'OutcomeReplayAgent', onRunComplete: async () => recordReplayRun() },
  async (_input: unknown, sessionInput) => {
    const stateManager = createAgentStateManager({});
    const session = await createSession({
      systemPrompt: 'Exercise turn-limit replay.',
      ...sessionInput,
      maxTurns: 1,
      threadOps: proxyAnthropicThreadOps(),
      runAgent: proxyRunAgent(),
      buildContextMessage: () => [{ type: 'text' as const, text: 'work' }],
      tools: {
        Work: defineTool({
          name: 'Work',
          description: 'work',
          schema: z.object({}),
          handler: () => ({ toolResponse: 'partial work', data: null }),
        }),
      },
    });
    const result = await session.runSession({ stateManager });
    return result;
  },
);
