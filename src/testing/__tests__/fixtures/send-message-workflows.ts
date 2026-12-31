/**
 * A session that takes messages through `sendMessage`, and stops through
 * `stop`, as a chat workflow's own update handlers would. Real session code;
 * the model and thread are doubled.
 */
import { proxyAnthropicThreadOps } from '../../../adapters/thread/anthropic/proxy.ts';
import {
  createAgentStateManager,
  createSession,
  defineTool,
  defineWorkflow,
  type MessageDelivery,
  proxyRunAgent,
  type SessionExitReason,
} from '../../../workflow.ts';
import type { AnthropicMessage } from '../../messages.ts';

import {
  condition,
  defineQuery,
  defineSignal,
  defineUpdate,
  setHandler,
} from '@temporalio/workflow';
import { z } from 'zod';

export const SEND_MESSAGE_UPDATE = 'sendMessage';
export const STOP_UPDATE = 'stop';
export const HOLDING_QUERY = 'holding';
export const RELEASE_TOOL_SIGNAL = 'releaseTool';

export interface SendMessageInput {
  text: string;
  delivery: MessageDelivery;
}

const sendMessageUpdate = defineUpdate<{ taken: boolean }, [SendMessageInput]>(
  SEND_MESSAGE_UPDATE,
);
const stopUpdate = defineUpdate<void>(STOP_UPDATE);
const holdingQuery = defineQuery<boolean>(HOLDING_QUERY);
const releaseToolSignal = defineSignal(RELEASE_TOOL_SIGNAL);

export interface SendMessageAgentResult {
  exitReason: SessionExitReason;
  threadId: string;
  undelivered: number;
}

export const SendMessageAgent = defineWorkflow(
  { name: 'SendMessageAgent' },
  async (
    { prompt }: { prompt: string },
    sessionInput,
  ): Promise<SendMessageAgentResult> => {
    let holding = false;
    let toolReleased = false;
    setHandler(holdingQuery, () => holding);
    setHandler(releaseToolSignal, () => {
      toolReleased = true;
    });

    const stateManager = createAgentStateManager({});
    const session = await createSession({
      systemPrompt: 'Answer the person.',
      ...sessionInput,
      threadOps: proxyAnthropicThreadOps(),
      runAgent: proxyRunAgent<AnthropicMessage>(),
      buildContextMessage: () => [{ type: 'text' as const, text: prompt }],
      tools: {
        Hold: defineTool({
          name: 'Hold' as const,
          description: 'Runs until the test releases it.',
          schema: z.object({}),
          handler: async () => {
            holding = true;
            await condition(() => toolReleased);
            holding = false;
            return { toolResponse: 'held', data: null };
          },
        }),
      },
    });
    setHandler(sendMessageUpdate, ({ text, delivery }) => ({
      taken: session.sendMessage([{ type: 'text', text }], { delivery }),
    }));
    setHandler(stopUpdate, () => {
      session.stop();
    });
    const result = await session.runSession({ stateManager });
    return {
      exitReason: result.exitReason,
      threadId: result.threadId,
      undelivered: result.undeliveredMessages.length,
    };
  },
);
