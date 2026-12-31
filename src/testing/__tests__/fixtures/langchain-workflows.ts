import { proxyLangChainThreadOps } from '../../../adapters/thread/langchain/proxy.ts';
import {
  createAgentStateManager,
  createSession,
  defineTool,
  defineWorkflow,
  proxyRunAgent,
  type SessionExitReason,
  type TokenUsage,
} from '../../../workflow.ts';

import type { StoredMessage } from '@langchain/core/messages';
import { z } from 'zod';

export interface LangChainAgentResult {
  exitReason: SessionExitReason;
  finalText: string | null;
  threadId: string;
  usage: TokenUsage & { turns: number };
}

/** An agent on the LangChain adapter, with one tool it handles in the workflow. */
export const LangChainAgent = defineWorkflow(
  { name: 'LangChainAgent' },
  async (
    input: { prompt: string },
    sessionInput,
  ): Promise<LangChainAgentResult> => {
    const stateManager = createAgentStateManager({});
    const session = await createSession({
      ...sessionInput,
      systemPrompt: 'You answer with the Double tool.',
      maxTurns: 3,
      threadOps: proxyLangChainThreadOps(),
      runAgent: proxyRunAgent<StoredMessage>(),
      buildContextMessage: () => input.prompt,
      tools: {
        Double: defineTool({
          name: 'Double',
          description: 'Doubles a number.',
          schema: z.object({ value: z.number() }),
          handler: async ({ value }) => ({
            toolResponse: String(value * 2),
            data: null,
          }),
        }),
      },
    });
    const result = await session.runSession({ stateManager });
    const content = result.finalMessage?.data.content;
    return {
      exitReason: result.exitReason,
      finalText: content ?? null,
      threadId: result.threadId,
      usage: result.usage,
    };
  },
);
