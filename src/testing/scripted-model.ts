/**
 * Stand-in for the `run<Scope>` model activity.
 *
 * The session calls one activity per turn with a `RunAgentConfig` and expects
 * `{ message, rawToolCalls, usage }` back; everything provider-specific sits
 * behind that boundary. A scripted model answers from an ordered queue of
 * turns, then from a responder that sees what the real model would (the
 * thread so far, the parent's state), and fails the run on the first call it
 * has no answer for. Failing fast matters: `proxyRunAgent` retries three
 * times from ten seconds, so a retryable throw would hide a mis-scripted test
 * for most of a minute.
 */

import {
  createRunAgentActivity,
  queryParentWorkflowState,
} from '../lib/activity.ts';
import type { AgentResponse, RunAgentActivity } from '../lib/model/types.ts';
import type {
  BaseAgentState,
  ModelRoute,
  RunAgentConfig,
  TokenUsage,
} from '../lib/types.ts';
import {
  type AnthropicMessage,
  anthropicMessage,
  type ScriptedContent,
  type ScriptedToolCall,
  toRawToolCalls,
} from './messages.ts';
import type { ThreadRecorder, TranscriptEntry } from './thread-recorder.ts';

import type { WorkflowClient } from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';

/** `ApplicationFailure.type` of the failure thrown when nothing is scripted for a call. */
export const SCRIPT_EXHAUSTED_TYPE = 'testing.script_exhausted';

export interface ScriptedTurn {
  /** Assistant text; omitted means no text block. */
  text?: string;
  /** Tool calls the session will route. None means the session completes on this turn. */
  toolCalls?: ScriptedToolCall[];
  /** Defaults to zero tokens so usage totals are literal. */
  usage?: TokenUsage;
  /** Route reported back as `AgentResponse.modelRoute`. */
  modelRoute?: ModelRoute;
  /** Reported back as `AgentResponse.model`, which keys the usage per model. */
  model?: string;
  /** Overrides the message built from `text` and `toolCalls`. */
  message?: AnthropicMessage;
}

export interface ScriptedModelContext<
  S extends BaseAgentState = BaseAgentState,
> {
  config: RunAgentConfig;
  /** The parent workflow's `getAgentState`, when `createActivities` was given a client. */
  state?: S;
  /** 1-based call number for this scope. */
  turn: number;
  /** The thread as the recorder holds it when the call arrives; empty without a recorder. */
  transcript: TranscriptEntry[];
}

export type ScriptedResponder<S extends BaseAgentState = BaseAgentState> = (
  context: ScriptedModelContext<S>,
) => ScriptedTurn | undefined | Promise<ScriptedTurn | undefined>;

export interface ScriptedModelCall<S extends BaseAgentState = BaseAgentState> {
  scope: string;
  turn: number;
  config: RunAgentConfig;
  state?: S;
  response: AgentResponse<AnthropicMessage>;
}

export interface ScriptedModelOptions<
  S extends BaseAgentState = BaseAgentState,
> {
  /** Consumed in order; a function entry is called like `respond` for that one turn. */
  turns?: Array<ScriptedTurn | ScriptedResponder<S>>;
  /** Consulted once `turns` is exhausted; returning `undefined` fails the run. */
  respond?: ScriptedResponder<S>;
  /**
   * The recorder the workflow's thread activities write to. On entry each
   * call truncates the thread from `assistantMessageId`, as the real invokers
   * do, so a rewind retry wipes the previous attempt here too; and the
   * responder gets the transcript.
   */
  threads?: ThreadRecorder;
}

export interface ScriptedModel<S extends BaseAgentState = BaseAgentState> {
  /** Every call in order, with the response it returned. */
  readonly calls: readonly ScriptedModelCall<S>[];
  enqueue(...turns: Array<ScriptedTurn | ScriptedResponder<S>>): void;
  remaining(): number;
  /**
   * `{ run<Scope>: activity }`. With `client` the activity is wrapped by
   * `createRunAgentActivity`, and the parent's whole state is queried before
   * each call so the responder can branch on it.
   */
  createActivities(
    scope: string,
    options?: { client?: WorkflowClient },
  ): Record<string, RunAgentActivity<AnthropicMessage>>;
  /** Drops queued turns and recorded calls. */
  reset(): void;
}

const capitalize = (s: string): string =>
  s.charAt(0).toUpperCase() + s.slice(1);

/** The text blocks of a scripted message, joined as the Anthropic invoker joins them. */
function messageText(message: AnthropicMessage): string | undefined {
  const texts = (message.content ?? []).flatMap((block) =>
    block.type === 'text' ? [block.text] : [],
  );
  return texts.length > 0 ? texts.join('') : undefined;
}

export function createScriptedModel<S extends BaseAgentState = BaseAgentState>(
  options: ScriptedModelOptions<S> = {},
): ScriptedModel<S> {
  const queue = [...(options.turns ?? [])];
  const calls: ScriptedModelCall<S>[] = [];
  const turnsByScope = new Map<string, number>();

  const transcriptOf = (config: RunAgentConfig): TranscriptEntry[] => {
    if (!options.threads) return [];
    try {
      return options.threads.transcript(config.threadId, config.threadKey)
        .entries;
    } catch {
      return [];
    }
  };

  const run = async (
    scope: string,
    config: RunAgentConfig,
    state: S | undefined,
  ): Promise<AgentResponse<AnthropicMessage>> => {
    const turn = (turnsByScope.get(scope) ?? 0) + 1;
    turnsByScope.set(scope, turn);

    await options.threads?.ops.truncateThread(
      config.threadId,
      config.assistantMessageId,
      config.threadKey,
    );

    const context: ScriptedModelContext<S> = {
      config,
      ...(state !== undefined && { state }),
      turn,
      transcript: transcriptOf(config),
    };

    const next = queue.shift();
    const scripted =
      typeof next === 'function'
        ? await next(context)
        : (next ?? (await options.respond?.(context)));

    if (!scripted) {
      throw ApplicationFailure.nonRetryable(
        `Scripted model "${config.agentName}" (run${capitalize(scope)}) has nothing for call #${turn} on thread ${config.threadId}: ${calls.length} earlier call(s) answered, the queue is empty and no responder answered`,
        SCRIPT_EXHAUSTED_TYPE,
        { agentName: config.agentName, scope, turn, threadId: config.threadId },
      );
    }

    const toolCalls = (scripted.toolCalls ?? []).map((call, index) => ({
      ...call,
      id: call.id ?? `toolu_${turn}_${index + 1}`,
    }));
    const usage = scripted.usage ?? { inputTokens: 0, outputTokens: 0 };
    const content: ScriptedContent = {
      ...(scripted.text !== undefined && { text: scripted.text }),
      toolCalls,
      usage,
    };
    const message = scripted.message ?? anthropicMessage(content);
    const text = scripted.text ?? messageText(message);
    const response: AgentResponse<AnthropicMessage> = {
      message,
      ...(text !== undefined && { text }),
      rawToolCalls: toRawToolCalls(toolCalls),
      usage,
      ...(scripted.modelRoute !== undefined && {
        modelRoute: scripted.modelRoute,
      }),
      ...(scripted.model !== undefined && { model: scripted.model }),
    };
    calls.push({
      scope,
      turn,
      config,
      ...(state !== undefined && { state }),
      response,
    });
    return response;
  };

  return {
    calls,
    enqueue: (...turns) => {
      queue.push(...turns);
    },
    remaining: () => queue.length,
    createActivities(scope, activityOptions) {
      const client = activityOptions?.client;
      if (client) {
        return createRunAgentActivity<AgentResponse<AnthropicMessage>>(
          client,
          async ({ state: _requestState, ...config }) =>
            run(scope, config, await queryParentWorkflowState<S>(client)),
          scope,
        );
      }
      return {
        [`run${capitalize(scope)}`]: (config) => run(scope, config, undefined),
      };
    },
    reset() {
      queue.length = 0;
      calls.length = 0;
      turnsByScope.clear();
    },
  };
}
