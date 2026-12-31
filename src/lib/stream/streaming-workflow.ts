import { toApplicationDefect } from '../../errors-temporal/index.ts';

import {
  defineWorkflow,
  type WorkflowConfig,
  type WorkflowInput,
  type WorkflowSessionInput,
} from '../workflow.ts';
import { type AgentStream, createAgentStream } from './agent-stream.ts';
import type { AgentStreamOptions } from './types.ts';

import {
  allHandlersFinished,
  condition,
  makeContinueAsNewFunc,
  workflowInfo,
} from '@temporalio/workflow';
import type { WorkflowStreamState } from '@temporalio/workflow-streams/workflow';

/** The field every streaming workflow's input carries. */
export interface StreamingWorkflowInput {
  /**
   * The stream's position, handed on at a continue-as-new so readers keep
   * their offsets. Absent on a fresh start.
   */
  streamState?: WorkflowStreamState;
}

export interface StreamingWorkflowConfig<
  TResult,
> extends WorkflowConfig<TResult> {
  /** The stream's options; `priorState` comes from the input. */
  stream?: Omit<AgentStreamOptions, 'priorState'>;
}

/** What a streaming workflow's body holds for the run. */
export interface StreamingRun<TInput> {
  /**
   * The run's live stream. Publish host topics to it directly, and pass it as
   * `createAgentStateManager({ stream })` for the action log and thread.
   */
  readonly stream: AgentStream;
  /**
   * Releases the stream's readers, so they follow the run's successor, and
   * waits for every handler to finish. A reader's poll waits in the run as an
   * update, so until then the run cannot end. Idempotent; the workflow calls
   * it after the body returns if the body did not.
   */
  close(): Promise<void>;
  /**
   * Continues as new once the body returns, with the run's input changed by
   * `changes` and the stream's state.
   */
  continueAsNew(changes: Partial<Omit<TInput, 'streamState'>>): void;
}

export type StreamingWorkflowHandler<TInput, TResult> = (
  input: TInput,
  sessionInput: WorkflowSessionInput,
  streaming: StreamingRun<TInput>,
) => Promise<TResult>;

export type StreamingWorkflow<TInput, TResult> = (
  input: TInput,
  workflowInput?: WorkflowInput,
) => Promise<TResult>;

/**
 * `defineWorkflow` with a live stream that readers follow across runs: any
 * agent can publish its thread, its action log or topics of its own, such as
 * status updates, and a reader keeps its offset through continue-as-new.
 *
 * Continue-as-new happens here, after `defineWorkflow` has returned, because
 * it throws: thrown inside, it would be recorded as a failed run. The next run
 * keeps this one's memo and search attributes.
 */
export function defineStreamingWorkflow<
  TInput extends StreamingWorkflowInput,
  TResult,
>(
  { stream: streamOptions, ...config }: StreamingWorkflowConfig<TResult>,
  fn: StreamingWorkflowHandler<TInput, TResult>,
): StreamingWorkflow<TInput, TResult> {
  const workflow: StreamingWorkflow<TInput, TResult> = async (
    input,
    workflowInput,
  ) => {
    let continueWith: TInput | undefined;
    const result = await defineWorkflow<TInput, TResult>(
      config,
      async (runInput, sessionInput) => {
        const stream = createAgentStream({
          ...streamOptions,
          ...(runInput.streamState && { priorState: runInput.streamState }),
        });
        let closed: Promise<WorkflowStreamState> | undefined;
        const close = () => {
          closed ??= (async () => {
            const state = stream.stateForContinueAsNew();
            await condition(allHandlersFinished);
            return state;
          })();
          return closed;
        };
        let changes: Partial<Omit<TInput, 'streamState'>> | undefined;

        const answered = await fn(runInput, sessionInput, {
          stream,
          close: async () => {
            await close();
          },
          continueAsNew: (next) => {
            if (changes) {
              throw toApplicationDefect(
                new Error('continueAsNew was already called in this run'),
              );
            }
            changes = next;
          },
        });

        const streamState = await close();
        if (changes) {
          const { streamState: _previous, ...rest } = runInput;
          continueWith = { ...rest, ...changes, streamState } as TInput;
        }
        return answered;
      },
    )(input, workflowInput);

    if (continueWith) {
      const { memo, typedSearchAttributes } = workflowInfo();
      // Who the run is and which group it belongs to carry over; how its
      // thread and sandbox began does not, since the next run continues them.
      const carried: WorkflowInput = {
        ...(workflowInput?.revision && { revision: true }),
        ...(workflowInput?.lineage && { lineage: workflowInput.lineage }),
      };
      await makeContinueAsNewFunc<StreamingWorkflow<TInput, TResult>>({
        memo,
        typedSearchAttributes,
      })(continueWith, carried);
    }
    return result;
  };

  Object.defineProperty(workflow, 'name', { value: config.name });
  return workflow;
}
