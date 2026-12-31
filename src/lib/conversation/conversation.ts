import { toApplicationFailure } from '../../errors-temporal/index.ts';
import { BusinessFailure } from '../../shared/errors/index.ts';

import type { MessageDelivery } from '../session/types.ts';
import { createAgentStateManager } from '../state/manager.ts';
import type { JsonSerializable } from '../state/types.ts';
import type { StreamingRun } from '../stream/streaming-workflow.ts';
import type { ModelOnly } from '../thread/model-only.ts';
import type {
  Conversation,
  ConversationConfig,
  ConversationInput,
  ConversationMessage,
  ConversationOutcome,
  ConversationSendResult,
  ConversationSession,
  ConversationState,
  ConversationStopResult,
} from './types.ts';

import {
  defineQuery,
  defineUpdate,
  log,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';

const MESSAGE_DELIVERIES: readonly MessageDelivery[] = ['queue', 'interrupt'];

interface PendingMessage {
  text: string;
  delivery: MessageDelivery;
  modelOnly?: ModelOnly;
}

const isModelOnly = (value: unknown): value is ModelOnly =>
  value === true ||
  (typeof value === 'object' &&
    value !== null &&
    typeof (value as { notice?: unknown }).notice === 'string');

export const CONVERSATION_CLOSED_TAG = 'conversation.closed';

/**
 * A message sent once the run has taken its last. A client reads it as no
 * run open, and starts the next one.
 */
export class ConversationClosed extends BusinessFailure(
  CONVERSATION_CLOSED_TAG,
) {
  constructor() {
    super('The run takes no more messages');
  }
}

function messageValidator(maxMessageChars: number, closed: () => boolean) {
  return ({ text, delivery, modelOnly }: ConversationMessage): void => {
    if (closed()) throw toApplicationFailure(new ConversationClosed());
    // Thrown from a validator, a plain Error rejects the update without
    // touching the run: it never reaches history.
    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error('Message is empty');
    }
    if (text.length > maxMessageChars) {
      throw new Error(`Message is longer than ${maxMessageChars} characters`);
    }
    if (delivery !== undefined && !MESSAGE_DELIVERIES.includes(delivery)) {
      throw new Error(`Unknown delivery "${String(delivery)}"`);
    }
    if (modelOnly !== undefined && !isModelOnly(modelOnly)) {
      throw new Error('modelOnly is neither true nor a notice');
    }
  };
}

/**
 * Takes messages for a streaming run and answers them, one session per
 * message on one thread. A message sent mid-answer arrives through
 * `sendMessageUpdate` and goes to the open session: queued, it is answered
 * once the answer in progress is finished; sent to interrupt, the model call
 * in progress is made again with it.
 *
 * The run answers what it holds and ends: it never waits on the person. Their
 * next message starts a new run with `resume: true`. When history grows long
 * the conversation rolls over between messages, continuing as new with the
 * messages still waiting.
 *
 * Registers the update and query, so call it once per run, before anything
 * is awaited: a message sent as the run starts is then taken rather than
 * refused for want of a handler.
 */
export function createConversation<
  TState extends object,
  TCustom extends JsonSerializable<TCustom> = Record<string, never>,
>(
  input: ConversationInput,
  streaming: StreamingRun<ConversationInput>,
  config: ConversationConfig<TState, TCustom>,
): Conversation<TCustom> {
  const { threadId } = config;
  const { maxTurnsPerMessage } = config;
  // Waiting for the next session: the run's own messages, and those sent
  // while no session was open to take them.
  const pending: PendingMessage[] = input.messages
    .map((message) =>
      typeof message === 'string' ? { text: message } : message,
    )
    .filter(({ text }) => text.trim() !== '')
    .map(({ text, modelOnly }) => ({
      text,
      delivery: 'queue',
      ...(modelOnly && { modelOnly }),
    }));
  let threadExists = input.resume;
  let messagesAnswered = 0;
  // The session answering now, once it can take messages, and how many it
  // took.
  let session: ConversationSession<unknown, TCustom> | undefined;
  let messagesTaken = 0;
  // Set once what is waiting has been answered or carried over. Whatever the
  // run still awaits before it ends, such as recording itself, a message
  // accepted then would reach no one.
  let closed = false;
  // From a message being taken up until its session has ended.
  let answering = false;
  // Kept for a session still being set up, which takes it once it exists.
  let stopRequested = false;
  const waitingMessages = () =>
    pending.length + (session?.pendingMessages() ?? 0);
  const stateManager = createAgentStateManager<TCustom>({
    ...config.customState,
    stream: streaming.stream,
  });
  // Saved with the thread beside the host's own state, so the run that takes
  // the next message reads it.
  const stopFlag = stateManager as unknown as {
    get(key: 'stopped'): boolean | undefined;
    set(key: 'stopped', value: boolean): void;
  };
  let answerStopped = false;
  const stopSession = (
    stopping: ConversationSession<unknown, TCustom>,
  ): boolean => {
    if (!stopping.stop({ cancelBackground: true })) return false;
    answerStopped = true;
    stopFlag.set('stopped', true);
    return true;
  };

  setHandler(
    defineUpdate<ConversationSendResult, [ConversationMessage]>(
      config.sendMessageUpdate,
    ),
    ({ text, delivery = 'queue', modelOnly }) => {
      // Near the history limit the open session takes nothing more: it
      // finishes its answer and the run rolls over between sessions, with
      // this message waiting for the next run.
      if (
        !workflowInfo().continueAsNewSuggested &&
        session?.sendMessage(text, { delivery, modelOnly })
      ) {
        messagesTaken += 1;
      } else {
        pending.push({ text, delivery, ...(modelOnly && { modelOnly }) });
      }
      return { queued: waitingMessages() };
    },
    { validator: messageValidator(config.maxMessageChars, () => closed) },
  );
  if (config.stopUpdate !== undefined) {
    setHandler(
      defineUpdate<ConversationStopResult>(config.stopUpdate),
      (): ConversationStopResult => {
        if (!answering) return { stopping: false };
        if (!session) {
          stopRequested = true;
          return { stopping: true };
        }
        return { stopping: stopSession(session) };
      },
    );
  }
  setHandler(
    defineQuery<ConversationState & TState>(config.stateQuery),
    () => ({
      ...(config.state?.(stateManager) as TState),
      threadId,
      status: 'ANSWERING',
      pendingMessages: waitingMessages(),
      messagesAnswered,
    }),
  );

  const outcome = (
    endReason: ConversationOutcome['endReason'],
    lastAnswer: string | undefined,
  ): ConversationOutcome => ({
    threadId,
    messagesAnswered,
    endReason,
    ...(lastAnswer !== undefined && { lastAnswer }),
  });

  // Messages accepted while the stream closed are among those taken last.
  const close = async () => {
    await streaming.close();
    closed = true;
  };

  const rollOver = async (
    lastAnswer: string | undefined,
  ): Promise<ConversationOutcome> => {
    await close();
    streaming.continueAsNew({
      ...config.rollOverInput?.(),
      messages: pending
        .splice(0)
        .map(({ text, modelOnly }) => (modelOnly ? { text, modelOnly } : text)),
      resume: threadExists,
      threadId,
    });
    return outcome('rolled_over', lastAnswer);
  };

  return {
    stateManager,

    stopRequested: () => stopRequested,

    takeStopped() {
      const stopped = stopFlag.get('stopped') === true;
      // A stop that came before the session loaded the thread's saved state
      // was written over by it, and is for the message after this one.
      stopFlag.set('stopped', answerStopped);
      return stopped;
    },

    async run({ openSession }) {
      let lastAnswer: string | undefined;

      while (pending.length > 0) {
        // Between messages is the one point where nothing is in flight, so
        // the conversation can move to a fresh history here without losing
        // a turn.
        if (workflowInfo().continueAsNewSuggested) {
          return rollOver(lastAnswer);
        }

        const { delivery: _delivery, ...opening } =
          pending.shift() as PendingMessage;
        answering = true;
        answerStopped = false;
        stateManager.run();

        const created = await openSession(opening, {
          thread: threadExists
            ? { mode: 'continue', threadId }
            : { mode: 'new', threadId },
          maxTurns: stateManager.getTurns() + maxTurnsPerMessage,
          turnsPerMessage: maxTurnsPerMessage,
        });
        threadExists = true;
        session = created;
        if (stopRequested) stopSession(created);
        // What arrived while the session was set up joins it, as sent.
        for (const message of pending.splice(0)) {
          created.sendMessage(message.text, {
            delivery: message.delivery,
            modelOnly: message.modelOnly,
          });
          messagesTaken += 1;
        }

        const result = await created.runSession({ stateManager });
        lastAnswer = result.answerText ?? lastAnswer;
        session = undefined;
        answering = false;
        stopRequested = false;
        messagesAnswered +=
          1 + messagesTaken - result.undeliveredMessages.length;
        messagesTaken = 0;
        // Taken but never delivered: the next session answers them first.
        // Only text went in, so a string is what comes back.
        pending.unshift(
          ...result.undeliveredMessages.map(
            ({ message, modelOnly }): PendingMessage => ({
              text: String(message),
              delivery: 'queue',
              ...(modelOnly && { modelOnly }),
            }),
          ),
        );
        if (result.exitReason === 'max_turns') {
          // Not a failure of the conversation: the person can say "carry
          // on", and the next message continues the same thread.
          log.warn('Conversation message hit its turn cap', {
            threadId,
            maxTurnsPerMessage,
          });
        }
      }

      // A message accepted just as the run decided to end has to be answered
      // by someone: hand it to a new run rather than dropping it.
      await close();
      if (pending.length > 0) return rollOver(lastAnswer);
      return outcome('answered', lastAnswer);
    },
  };
}
