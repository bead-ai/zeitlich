import type { ThreadInit } from '../lifecycle.ts';
import type {
  MessageDelivery,
  SendMessageOptions,
  SessionResult,
  StopOptions,
} from '../session/types.ts';
import type {
  AgentStateManager,
  JsonSerializable,
  LocalStateSelectors,
  StateUpdateResolvers,
} from '../state/types.ts';
import type { StreamingWorkflowInput } from '../stream/streaming-workflow.ts';
import type { ModelOnly } from '../thread/model-only.ts';

/** A message the conversation answers: a person's, or the run's own when `modelOnly`. */
export interface ConversationTurnMessage {
  text: string;
  /** Set when the run wrote it, so no reader of the thread is shown it. */
  modelOnly?: ModelOnly;
}

export interface ConversationInput extends StreamingWorkflowInput {
  /** Messages to answer first, in order. Usually one. A string is a person's. */
  messages: (string | ConversationTurnMessage)[];
  /** True when the conversation's thread already exists: a resumed run. */
  resume: boolean;
  /** The thread an earlier run of the conversation opened, which this run continues. */
  threadId?: string;
}

/** The argument of the send-message update. */
export interface ConversationMessage extends ConversationTurnMessage {
  /** Defaults to `queue`. */
  delivery?: MessageDelivery;
}

export interface ConversationSendResult {
  /** Messages waiting, this one included. */
  queued: number;
}

export interface ConversationStopResult {
  /**
   * False when no answer was in progress to stop, which includes the moment
   * one has ended and the next message is being taken up.
   */
  stopping: boolean;
}

/** What the state query reports, before the host's own fields. */
export interface ConversationState {
  threadId: string;
  /** An open run is always answering: it ends rather than wait. */
  status: 'ANSWERING';
  pendingMessages: number;
  messagesAnswered: number;
}

export interface ConversationOutcome {
  threadId: string;
  /** User messages answered by this run. */
  messagesAnswered: number;
  /**
   * `answered`: nothing was left to answer. `rolled_over`: the conversation
   * carries on in a new run, which the workflow continues as once the body
   * returns.
   */
  endReason: 'answered' | 'rolled_over';
  lastAnswer?: string;
}

/**
 * The fields of one message's session, to spread into `createSession`.
 * Turns accumulate on the conversation's state manager across messages, so
 * `maxTurns` is the turns so far plus the cap for one message.
 */
export interface ConversationSessionFields {
  thread: ThreadInit;
  maxTurns: number;
  turnsPerMessage: number;
}

export interface ConversationSession<
  M,
  TCustom extends JsonSerializable<TCustom> = Record<string, never>,
> {
  sendMessage(message: string, options: SendMessageOptions): boolean;
  pendingMessages(): number;
  stop(options?: StopOptions): boolean;
  runSession(args: {
    stateManager: AgentStateManager<TCustom>;
  }): Promise<
    Pick<
      SessionResult<M, TCustom>,
      'answerText' | 'exitReason' | 'undeliveredMessages'
    >
  >;
}

export interface ConversationRunOptions<
  M,
  TCustom extends JsonSerializable<TCustom> = Record<string, never>,
> {
  /** `message` opens the session; the host marks it as `modelOnly` says. */
  openSession: (
    message: ConversationTurnMessage,
    fields: ConversationSessionFields,
  ) => Promise<ConversationSession<M, TCustom>>;
}

export interface Conversation<
  TCustom extends JsonSerializable<TCustom> = Record<string, never>,
> {
  /**
   * Holds the run's turns, live stream and the host's own state across every
   * session it opens.
   */
  readonly stateManager: AgentStateManager<TCustom>;
  /**
   * Whether a stop arrived for the answer whose session is still being
   * opened, so a wait inside `openSession` can end early.
   */
  stopRequested(): boolean;
  /**
   * Whether an answer was stopped since this was last asked, on this run or
   * the one before. Ask it once, as a session builds its opening message.
   */
  takeStopped(): boolean;
  /**
   * Answers the messages the run holds and those sent while it answers, one
   * session per message, on one thread. Call it once; it closes the
   * streaming run before it returns.
   */
  run<M>(
    options: ConversationRunOptions<M, TCustom>,
  ): Promise<ConversationOutcome>;
}

/**
 * The host's own state on the conversation's state manager. A later run that
 * resumes the thread starts from what the thread saved, not from
 * `initialState`.
 */
export interface ConversationCustomState<
  TCustom extends JsonSerializable<TCustom>,
> {
  initialState: TCustom;
  stateUpdateResolvers?: StateUpdateResolvers<TCustom>;
  localState?: LocalStateSelectors<TCustom>;
}

export interface ConversationConfig<
  TState extends object = Record<never, never>,
  TCustom extends JsonSerializable<TCustom> = Record<string, never>,
> {
  /** Name of the update a message is sent through. */
  sendMessageUpdate: string;
  /**
   * Name of the update that stops the answer in progress, when the host
   * offers one. The session parks with every finished tool call's result in
   * the thread, and what it had running in the background is cancelled.
   * Messages still waiting are answered next.
   */
  stopUpdate?: string;
  /** Name of the query answering {@link ConversationState}. */
  stateQuery: string;
  /** Longest message the update accepts. */
  maxMessageChars: number;
  /** Turn cap for each message; one that hits it ends `max_turns`. */
  maxTurnsPerMessage: number;
  /** The thread the conversation lives on, the same in every run. */
  threadId: string;
  /** Fields the state query reports alongside {@link ConversationState}. */
  state?: (stateManager: AgentStateManager<TCustom>) => TState;
  customState?: ConversationCustomState<TCustom>;
  /**
   * Fields of the host's own input the run continued as new starts with,
   * read as it rolls over. The rest of the input carries on as it was.
   */
  rollOverInput?: () => Record<string, unknown>;
}
