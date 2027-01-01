/**
 * The Temporal binding of the workflow-side runtime port
 * (`../workflow.ts`). Workflow-safe.
 *
 * Every Temporal export is read when a method runs, never while this module
 * loads: a test that mocks part of `@temporalio/workflow` only has to provide
 * what the code under test calls.
 */

import type { RunAttributes, Sinks, WorkflowRuntime } from '../workflow.ts';

import {
  type ActivityFunction,
  type ActivityFunctionWithOptions,
  type ActivityInterfaceFor,
  type ActivityOptions,
  isCancellation,
  log,
  proxyActivities,
  proxySinks,
  type SearchAttributes,
  upsertSearchAttributes,
  uuid4,
  workflowInfo,
} from '@temporalio/workflow';

export type TemporalStepFunction<
  // biome-ignore lint/suspicious/noExplicitAny: Temporal's own signature
  Args extends any[] = any[],
  // biome-ignore lint/suspicious/noExplicitAny: Temporal's own signature
  Result = any,
> = ActivityFunction<Args, Result>;

export type TemporalStepFunctionWithOptions<F extends ActivityFunction> =
  ActivityFunctionWithOptions<F>;

export type TemporalStepOptions = ActivityOptions;

// Read off the function so it follows the installed SDK: newer versions take
// proxy-level metadata on top of `ActivityOptions`.
export type TemporalStepProxyOptions = Parameters<typeof proxyActivities>[0];

export type TemporalStepsFor<A> = ActivityInterfaceFor<A>;

export const temporalWorkflowRuntime: WorkflowRuntime = {
  steps<A>(options: TemporalStepProxyOptions) {
    return proxyActivities<A>(
      options as Parameters<typeof proxyActivities<A>>[0],
    );
  },
  runInfo() {
    const info = workflowInfo();
    return {
      workflowId: info.workflowId,
      runId: info.runId,
      workflowType: info.workflowType,
      ...(info.parent && { parent: info.parent }),
      ...(info.root && { root: info.root }),
      attributes: info.searchAttributes,
    };
  },
  uuid4: () => uuid4(),
  // Temporal replaces the global clock inside a workflow with the run's own.
  now: () => Date.now(),
  setAttributes(attributes: RunAttributes) {
    upsertSearchAttributes(attributes as SearchAttributes);
  },
  sinks: <T extends Sinks>() => proxySinks<T>(),
  isCancellation: (error) => isCancellation(error),
  get log() {
    return log;
  },
};
