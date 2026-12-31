/**
 * A fixture agent with its live stream on, for the stream and run-reader
 * tests. It stays open after its session until `release` arrives, so a test
 * can subscribe while the workflow still answers polls.
 */

import { proxyAnthropicThreadOps } from '../../../adapters/thread/anthropic/proxy.ts';
import {
  createAgentStateManager,
  createSession,
  defineTool,
  defineWorkflow,
  proxyRunAgent,
  type SessionExitReason,
} from '../../../workflow.ts';

import type Anthropic from '@anthropic-ai/sdk';
import { condition, defineSignal, setHandler } from '@temporalio/workflow';
import { z } from 'zod';

export const releaseSignal = defineSignal('release');

export interface StreamAgentInput {
  prompt: string;
}

export interface StreamAgentResult {
  threadId: string;
  exitReason: SessionExitReason;
}

export const StreamAgent = defineWorkflow(
  { name: 'StreamAgent' },
  async (input: StreamAgentInput, sessionInput): Promise<StreamAgentResult> => {
    let released = false;
    setHandler(releaseSignal, () => {
      released = true;
    });

    const stateManager = createAgentStateManager({
      stream: true,
    });

    let rewound = false;
    const session = await createSession({
      systemPrompt: 'You are a streaming fixture agent.',
      ...sessionInput,
      maxTurns: 5,
      actionLog: {
        kinds: [
          'session.start',
          'session.end',
          'turn.start',
          'turn.end',
          'tool.start',
          'tool.end',
        ],
      },
      threadOps: proxyAnthropicThreadOps(),
      runAgent: proxyRunAgent<Anthropic.Messages.Message>(),
      buildContextMessage: () => [
        { type: 'text' as const, text: input.prompt },
      ],
      tools: {
        Mark: defineTool({
          name: 'Mark' as const,
          description: 'Acknowledge a value.',
          schema: z.object({ value: z.string() }),
          handler: async (args: { value: string }) => ({
            toolResponse: `marked ${args.value}`,
            data: null,
          }),
        }),
        Rewind: defineTool({
          name: 'Rewind' as const,
          description: 'Rewinds the turn the first time it is called.',
          schema: z.object({}),
          handler: async () => {
            if (rewound) return { toolResponse: 'ok', data: null };
            rewound = true;
            return { toolResponse: 'rewinding', data: null, rewind: true };
          },
        }),
      },
    });

    const result = await session.runSession({ stateManager });
    await condition(() => released);
    return { threadId: result.threadId, exitReason: result.exitReason };
  },
);

export interface HostTopicAgentInput extends StreamAgentInput {
  maxItemChars: number;
}

export interface EditsItem {
  toolCallId: string;
  cells: string[];
}

export const HostTopicAgent = defineWorkflow(
  { name: 'HostTopicAgent' },
  async (
    input: HostTopicAgentInput,
    sessionInput,
  ): Promise<StreamAgentResult> => {
    let released = false;
    setHandler(releaseSignal, () => {
      released = true;
    });

    const stateManager = createAgentStateManager({
      stream: {
        hostTopics: [{ name: 'edits', maxItemChars: input.maxItemChars }],
        topics: { actionLog: false },
      },
    });

    const session = await createSession({
      systemPrompt: 'You are a host topic fixture agent.',
      ...sessionInput,
      maxTurns: 5,
      threadOps: proxyAnthropicThreadOps(),
      runAgent: proxyRunAgent<Anthropic.Messages.Message>(),
      buildContextMessage: () => [
        { type: 'text' as const, text: input.prompt },
      ],
      hooks: {
        onPostToolUseSuccess: ({ toolCall, result: toolResult }) => {
          if (toolCall.name !== 'Edit') return;
          stateManager.stream?.publish('edits', {
            toolCallId: toolCall.id,
            cells: toolResult.data.cells,
          } satisfies EditsItem);
        },
      },
      tools: {
        Edit: defineTool({
          name: 'Edit' as const,
          description: 'Write cells.',
          schema: z.object({ cells: z.array(z.string()) }),
          handler: async (args: { cells: string[] }) => ({
            toolResponse: `wrote ${args.cells.length}`,
            data: { cells: args.cells },
          }),
        }),
      },
    });

    const result = await session.runSession({ stateManager });
    await condition(() => released);
    return { threadId: result.threadId, exitReason: result.exitReason };
  },
);

export * from './streaming-workflows.ts';
