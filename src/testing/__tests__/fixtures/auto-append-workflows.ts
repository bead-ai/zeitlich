import { proxyAnthropicThreadOps } from '../../../adapters/thread/anthropic/proxy.ts';
import type {
  RouterContext,
  ToolHandlerResponse,
} from '../../../lib/tool-router/types.ts';
import {
  createAgentStateManager,
  createSession,
  defineTool,
  defineWorkflow,
  proxyRunAgent,
} from '../../../workflow.ts';

import type Anthropic from '@anthropic-ai/sdk';
import { proxyActivities } from '@temporalio/workflow';
import { z } from 'zod';

export interface AutoAppendActivities {
  waitForSlowStart(): Promise<void>;
  slow(
    args: Record<string, never>,
    context: RouterContext,
  ): Promise<ToolHandlerResponse<null, string>>;
  echo(
    args: { text: string },
    context: RouterContext,
  ): Promise<ToolHandlerResponse<{ text: string }, string>>;
}

export interface AutoAppendInput {
  parallel: boolean;
  replacement?: string;
}

export interface AutoAppendResult {
  threadId: string;
  hookCalls: number;
  finalText: string | null;
  echoText?: string | null;
}

const RETRY_OPTIONS = {
  startToCloseTimeout: '10s' as const,
  retry: {
    maximumAttempts: 2,
    initialInterval: '1ms' as const,
    backoffCoefficient: 1,
  },
};
const activities = proxyActivities<AutoAppendActivities>(RETRY_OPTIONS);

export const AutoAppendAgent = defineWorkflow(
  { name: 'AutoAppendAgent' },
  async (input: AutoAppendInput, sessionInput): Promise<AutoAppendResult> => {
    let hookCalls = 0;
    const stateManager = createAgentStateManager<{ lastEcho: string | null }>({
      initialState: { lastEcho: null },
    });
    const session = await createSession({
      systemPrompt: 'You are a test agent.',
      ...sessionInput,
      maxTurns: 3,
      processToolsInParallel: input.parallel,
      threadOps: proxyAnthropicThreadOps(undefined, RETRY_OPTIONS),
      runAgent: proxyRunAgent<Anthropic.Messages.Message>(
        undefined,
        RETRY_OPTIONS,
      ),
      buildContextMessage: () => 'Echo the text, then finish.',
      tools: {
        Echo: defineTool({
          name: 'Echo',
          description: 'Echo the supplied text.',
          schema: z.object({ text: z.string() }),
          handler: activities.echo,
        }),
      },
      hooks: {
        onPostToolUseSuccess: () => {
          hookCalls++;
          if (input.replacement !== undefined)
            return { modifiedContent: input.replacement };
          return undefined;
        },
      },
    });
    const result = await session.runSession({
      stateManager,
    });
    const text = result.finalMessage?.content.find(
      (block) => block.type === 'text',
    );
    return {
      threadId: result.threadId,
      hookCalls,
      echoText: stateManager.get('lastEcho'),
      finalText: text?.type === 'text' ? text.text : null,
    };
  },
);

const cancellableActivities = proxyActivities<AutoAppendActivities>({
  ...RETRY_OPTIONS,
  heartbeatTimeout: '100ms',
});

export const AutoAppendRewindAgent = defineWorkflow(
  { name: 'AutoAppendRewindAgent' },
  async (
    _input: Record<string, never>,
    sessionInput,
  ): Promise<AutoAppendResult> => {
    const session = await createSession({
      systemPrompt: 'You are a test agent.',
      ...sessionInput,
      maxTurns: 3,
      processToolsInParallel: true,
      threadOps: proxyAnthropicThreadOps(undefined, RETRY_OPTIONS),
      runAgent: proxyRunAgent<Anthropic.Messages.Message>(
        undefined,
        RETRY_OPTIONS,
      ),
      buildContextMessage: () =>
        'Rewind while a sibling tool is still running.',
      tools: {
        Slow: defineTool({
          name: 'Slow',
          description: 'A tool that ignores cancellation.',
          schema: z.object({}),
          handler: cancellableActivities.slow,
        }),
        Rewind: defineTool({
          name: 'Rewind',
          description: 'Rewind after the slow tool started.',
          schema: z.object({}),
          handler: async () => {
            await activities.waitForSlowStart();
            return { toolResponse: 'rewind', data: null, rewind: true };
          },
        }),
      },
    });
    const result = await session.runSession({
      stateManager: createAgentStateManager({}),
    });
    const text = result.finalMessage?.content.find(
      (block) => block.type === 'text',
    );
    return {
      threadId: result.threadId,
      hookCalls: 0,
      finalText: text?.type === 'text' ? text.text : null,
    };
  },
);
