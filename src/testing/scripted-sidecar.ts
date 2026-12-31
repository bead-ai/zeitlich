/**
 * Stand-in for the `sidecar<Scope>` activity.
 *
 * The session sends the sidecar one call per committed turn and one final
 * call, each with an instruction and, for the final one, `withMap`. A scripted
 * sidecar answers from an ordered queue, then from a responder, then from a
 * default that writes a note from the thread and a parseable final analysis.
 * With `withMap` it compiles the map from the recorder's transcript, as the
 * Anthropic invoker does from the stored thread, so a test can check what the
 * session persists end to end.
 */

import {
  createSidecarActivity,
  queryParentWorkflowState,
} from '../lib/activity.ts';
import type {
  SidecarActivity,
  SidecarActivityInput,
  SidecarResponse,
} from '../lib/model/sidecar.ts';
import { compileRunMap } from '../lib/run-map/compile.ts';
import { capText } from '../lib/run-timeline/entry-text.ts';
import { compileRunTimeline } from '../lib/run-timeline/timeline.ts';
import { SIDECAR_ANALYSIS_TOOL } from '../lib/sidecar/tools.ts';
import {
  MAX_SUMMARY_ABSTRACT_CHARS,
  MAX_SUMMARY_OUTCOME_CHARS,
} from '../lib/sidecar/types.ts';
import type { BaseAgentState } from '../lib/types.ts';
import {
  RECORDER_ADAPTER_ID,
  recorderTranscriptReader,
} from './run-timeline.ts';
import { SCRIPT_EXHAUSTED_TYPE } from './scripted-model.ts';
import {
  DEFAULT_THREAD_KEY,
  type ThreadRecorder,
  type TranscriptEntry,
} from './thread-recorder.ts';

import type { WorkflowClient } from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';

export interface ScriptedSidecarContext<
  S extends BaseAgentState = BaseAgentState,
> {
  input: SidecarActivityInput;
  /** The parent workflow's state, when `createActivities` was given a client. */
  state?: S;
  /** 1-based call number for this scope. */
  call: number;
  /** The thread as the recorder holds it when the call arrives, cut through `throughMessageId`; empty without a recorder. */
  transcript: TranscriptEntry[];
  /** Assistant messages in the transcript: what the response reports as `turns`. */
  turns: number;
  /** The instruction asks for the final analysis rather than a turn note. */
  final: boolean;
}

/** A plain text answer, or the whole response but for the map, which `withMap` adds. */
export type ScriptedSidecarAnswer =
  string | Omit<SidecarResponse, 'map' | 'counts' | 'turns'>;

export type ScriptedSidecarResponder<
  S extends BaseAgentState = BaseAgentState,
> = (
  context: ScriptedSidecarContext<S>,
) =>
  | ScriptedSidecarAnswer
  | undefined
  | Promise<ScriptedSidecarAnswer | undefined>;

export interface ScriptedSidecarCall<
  S extends BaseAgentState = BaseAgentState,
> extends ScriptedSidecarContext<S> {
  scope: string;
  response: SidecarResponse;
}

export interface ScriptedSidecarOptions<
  S extends BaseAgentState = BaseAgentState,
> {
  /** Consumed in order; a function entry is called like `respond` for that one call. */
  answers?: Array<ScriptedSidecarAnswer | ScriptedSidecarResponder<S>>;
  /** Consulted once `answers` is exhausted; `undefined` hands over to the default. */
  respond?: ScriptedSidecarResponder<S>;
  /**
   * Without a default, a call nothing is scripted for fails the activity;
   * the session logs that and the run goes on without the entry.
   */
  defaultAnswers?: boolean;
  /** The recorder the workflow's thread activities write to; the map is compiled from it. */
  threads?: ThreadRecorder;
}

export interface ScriptedSidecar<S extends BaseAgentState = BaseAgentState> {
  /** Every call in order, with the response it returned. */
  readonly calls: readonly ScriptedSidecarCall<S>[];
  enqueue(
    ...answers: Array<ScriptedSidecarAnswer | ScriptedSidecarResponder<S>>
  ): void;
  /**
   * `{ sidecar<Scope>: activity }`. With `client` the activity is wrapped by
   * `createSidecarActivity`, as the real registration is, and the parent's
   * whole state is queried before each call.
   */
  createActivities(
    scope: string,
    options?: { client?: WorkflowClient },
  ): Record<string, SidecarActivity>;
  /** Drops queued answers and recorded calls. */
  reset(): void;
}

const capitalize = (s: string): string =>
  s.charAt(0).toUpperCase() + s.slice(1);

const lastAgentText = (transcript: readonly TranscriptEntry[]): string => {
  for (let index = transcript.length - 1; index >= 0; index--) {
    const entry = transcript[index];
    if (entry?.kind !== 'agent') continue;
    const message = entry.message as { content?: unknown } | undefined;
    const blocks = Array.isArray(message?.content) ? message.content : [];
    for (const block of blocks) {
      if (
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string'
      ) {
        return (block as { text: string }).text;
      }
    }
    return '(no text)';
  }
  return '(no assistant message yet)';
};

/**
 * The transcript through the named agent entry and the tool results after
 * it, as the Anthropic invoker cuts the stored thread; whole when the id is
 * not there.
 */
function cutTranscriptThrough(
  entries: readonly TranscriptEntry[],
  throughMessageId: string | undefined,
): TranscriptEntry[] {
  const at =
    throughMessageId === undefined
      ? -1
      : entries.findIndex(
          (entry) => entry.kind === 'agent' && entry.id === throughMessageId,
        );
  if (at === -1) return [...entries];
  let end = at + 1;
  while (end < entries.length && entries[end]?.kind !== 'agent') end++;
  return entries.slice(0, end);
}

/** Agent entries from the one `fromId` names (all of them when it is not there), as the invoker counts turns. */
function countTranscriptTurns(
  entries: readonly TranscriptEntry[],
  fromId: string | undefined,
): number {
  const start =
    fromId === undefined
      ? -1
      : entries.findIndex(
          (entry) => entry.kind === 'agent' && entry.id === fromId,
        );
  return entries
    .slice(Math.max(0, start))
    .filter((entry) => entry.kind === 'agent').length;
}

/** A note from the thread's last assistant message, or a final analysis that parses. */
const defaultSidecarResponder: ScriptedSidecarResponder = ({
  transcript,
  final,
}) => {
  const turns = transcript.filter((entry) => entry.kind === 'agent').length;
  if (!final) return `The agent said: ${lastAgentText(transcript)}`;
  return JSON.stringify({
    summary: {
      abstract: capText(
        `A scripted run of ${turns} turn(s).`,
        MAX_SUMMARY_ABSTRACT_CHARS,
      ),
      outcome: capText(
        `It ended saying: ${lastAgentText(transcript)}`,
        MAX_SUMMARY_OUTCOME_CHARS,
      ),
      phases:
        turns > 0
          ? [{ kind: 'act', fromTurn: 1, toTurn: turns, text: 'Did the work.' }]
          : [],
    },
    findings: [],
  });
};

export function createScriptedSidecar<
  S extends BaseAgentState = BaseAgentState,
>(options: ScriptedSidecarOptions<S> = {}): ScriptedSidecar<S> {
  const queue = [...(options.answers ?? [])];
  const calls: ScriptedSidecarCall<S>[] = [];
  const callsByScope = new Map<string, number>();

  const transcriptOf = (input: SidecarActivityInput): TranscriptEntry[] => {
    if (!options.threads) return [];
    let entries: TranscriptEntry[];
    try {
      entries = options.threads.transcript(
        input.threadId,
        input.threadKey,
      ).entries;
    } catch {
      return [];
    }
    return cutTranscriptThrough(entries, input.throughMessageId);
  };

  const mapOf = (
    input: SidecarActivityInput,
    transcript: TranscriptEntry[],
  ) => {
    const full = compileRunTimeline(
      [
        {
          threadKey: input.threadKey ?? DEFAULT_THREAD_KEY,
          threadId: input.threadId,
          source: 'hot',
          adapter: RECORDER_ADAPTER_ID,
          messages: transcript,
          ...(input.scope && { assistantMessageIds: input.scope }),
        },
      ],
      { readers: [recorderTranscriptReader] },
    );
    return { map: compileRunMap(full), counts: full.counts };
  };

  const run = async (
    scope: string,
    input: SidecarActivityInput,
    state: S | undefined,
  ): Promise<SidecarResponse> => {
    const call = (callsByScope.get(scope) ?? 0) + 1;
    callsByScope.set(scope, call);
    const transcript = transcriptOf(input);
    const context: ScriptedSidecarContext<S> = {
      input,
      ...(state !== undefined && { state }),
      call,
      transcript,
      turns: countTranscriptTurns(transcript, input.scope?.first),
      final: input.instruction.includes(SIDECAR_ANALYSIS_TOOL),
    };

    const next = queue.shift();
    let answer =
      typeof next === 'function'
        ? await next(context)
        : (next ?? (await options.respond?.(context)));
    if (answer === undefined && options.defaultAnswers !== false) {
      answer = await defaultSidecarResponder(context);
    }
    if (answer === undefined) {
      throw ApplicationFailure.nonRetryable(
        `Scripted sidecar "${input.agentName}" (sidecar${capitalize(scope)}) has nothing for call #${call} on thread ${input.threadId}`,
        SCRIPT_EXHAUSTED_TYPE,
        { agentName: input.agentName, scope, call, threadId: input.threadId },
      );
    }
    const response: SidecarResponse = {
      ...(typeof answer === 'string' ? { text: answer } : answer),
      turns: context.turns,
      ...(input.withMap && mapOf(input, transcript)),
    };
    calls.push({ ...context, scope, response });
    return response;
  };

  return {
    calls,
    enqueue: (...answers) => {
      queue.push(...answers);
    },
    createActivities(scope, activityOptions) {
      const client = activityOptions?.client;
      if (client) {
        return createSidecarActivity(
          client,
          async ({ state: _requestState, ...input }) =>
            run(scope, input, await queryParentWorkflowState<S>(client)),
          scope,
        );
      }
      return {
        [`sidecar${capitalize(scope)}`]: (input) =>
          run(scope, input, undefined),
      };
    },
    reset() {
      queue.length = 0;
      calls.length = 0;
      callsByScope.clear();
    },
  };
}
