/**
 * Agents on `defineStreamingWorkflow`: one that only publishes its status and
 * continues as new between steps, and one that takes messages through
 * `createConversation`. Real streaming, conversation and session code; the
 * model and thread are doubled.
 */
import { proxyAnthropicThreadOps } from '../../../adapters/thread/anthropic/proxy.ts';
import {
  type ConversationInput,
  type ConversationOutcome,
  createConversation,
  createSession,
  defineStreamingWorkflow,
  defineTool,
  proxyRunAgent,
  type StreamingWorkflowHandler,
  type StreamingWorkflowInput,
} from '../../../workflow.ts';

import type Anthropic from '@anthropic-ai/sdk';
import {
  condition,
  defineQuery,
  defineSignal,
  setHandler,
} from '@temporalio/workflow';
import { z } from 'zod';

export const STATUS_TOPIC = 'status';
export const ADVANCE_SIGNAL = 'advance';

export interface StatusAgentInput extends StreamingWorkflowInput {
  step: number;
  steps: number;
}

export interface StatusItem {
  step: number;
}

export interface StatusAgentResult extends StatusItem {
  revision: true | undefined;
}

/** Publishes its step, waits to be told to go on, then continues as new. */
export const StatusAgent = defineStreamingWorkflow<
  StatusAgentInput,
  StatusAgentResult
>(
  {
    name: 'StatusAgent',
    stream: {
      topics: { actionLog: false, thread: false },
      hostTopics: [{ name: STATUS_TOPIC, maxItemChars: 200 }],
    },
  },
  async ({ step, steps }, sessionInput, streaming) => {
    let advanced = false;
    setHandler(defineSignal(ADVANCE_SIGNAL), () => {
      advanced = true;
    });
    streaming.stream.publish(STATUS_TOPIC, { step } satisfies StatusItem);
    await condition(() => advanced);
    if (step < steps) streaming.continueAsNew({ step: step + 1 });
    return { step, revision: sessionInput.revision };
  },
);

export const SEND_MESSAGE_UPDATE = 'sendMessage';
export const STOP_UPDATE = 'stop';
export const STATE_QUERY = 'conversation';
export const MAX_MESSAGE_CHARS = 40;
export const STOPPED_NOTE = 'The last answer was stopped.';

export interface ConversationAgentInput extends ConversationInput {
  threadId: string;
  topic: string;
}

const answerConversation: StreamingWorkflowHandler<
  ConversationAgentInput,
  ConversationOutcome
> = async (input, sessionInput, streaming) => {
  const conversation = createConversation(input, streaming, {
    sendMessageUpdate: SEND_MESSAGE_UPDATE,
    stopUpdate: STOP_UPDATE,
    stateQuery: STATE_QUERY,
    maxMessageChars: MAX_MESSAGE_CHARS,
    maxTurnsPerMessage: 3,
    threadId: input.threadId,
    state: () => ({ topic: input.topic }),
  });
  return conversation.run({
    openSession: (message, fields) =>
      createSession({
        ...sessionInput,
        ...fields,
        appendSystemPrompt: false,
        systemPrompt: 'Answer the person.',
        threadOps: proxyAnthropicThreadOps(),
        runAgent: proxyRunAgent<Anthropic.Messages.Message>(),
        buildContextMessage: () => [
          ...(conversation.takeStopped()
            ? [{ type: 'text' as const, text: STOPPED_NOTE }]
            : []),
          { type: 'text' as const, text: message.text },
        ],
      }),
  });
};

export const ConversationAgent = defineStreamingWorkflow<
  ConversationAgentInput,
  ConversationOutcome
>({ name: 'ConversationAgent' }, answerConversation);

export const RECORDING_QUERY = 'recording';
export const RECORDED_SIGNAL = 'recorded';

/** Holds the run in `onRunComplete`, as recording an agent run does. */
export const RecordingConversationAgent = defineStreamingWorkflow<
  ConversationAgentInput,
  ConversationOutcome
>(
  {
    name: 'RecordingConversationAgent',
    onRunComplete: async () => {
      let recorded = false;
      setHandler(defineQuery<boolean>(RECORDING_QUERY), () => true);
      setHandler(defineSignal(RECORDED_SIGNAL), () => {
        recorded = true;
      });
      await condition(() => recorded);
    },
  },
  answerConversation,
);

export interface NotingConversationOutcome extends ConversationOutcome {
  notes: string[];
}

/** Keeps the notes its tool records as the host's own state. */
export const NotingConversationAgent = defineStreamingWorkflow<
  ConversationAgentInput,
  NotingConversationOutcome
>(
  { name: 'NotingConversationAgent' },
  async (input, sessionInput, streaming) => {
    const conversation = createConversation(input, streaming, {
      sendMessageUpdate: SEND_MESSAGE_UPDATE,
      stateQuery: STATE_QUERY,
      maxMessageChars: MAX_MESSAGE_CHARS,
      maxTurnsPerMessage: 3,
      threadId: input.threadId,
      state: (stateManager) => ({ notes: stateManager.get('notes') }),
      customState: {
        initialState: { notes: [] as string[] },
        stateUpdateResolvers: {
          notes: (current, incoming) => [...current, ...incoming],
        },
      },
    });
    const outcome = await conversation.run({
      openSession: (message, fields) =>
        createSession({
          ...sessionInput,
          ...fields,
          appendSystemPrompt: false,
          systemPrompt: 'Answer the person.',
          threadOps: proxyAnthropicThreadOps(),
          runAgent: proxyRunAgent<Anthropic.Messages.Message>(),
          buildContextMessage: () => [
            { type: 'text' as const, text: message.text },
          ],
          tools: {
            Note: defineTool({
              name: 'Note' as const,
              description: 'Record a note.',
              schema: z.object({ text: z.string() }),
              handler: async (args: { text: string }) => ({
                toolResponse: 'noted',
                data: null,
                stateUpdate: { notes: [args.text] },
              }),
            }),
          },
        }),
    });
    return { ...outcome, notes: conversation.stateManager.get('notes') };
  },
);
