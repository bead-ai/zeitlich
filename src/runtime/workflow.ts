/**
 * The workflow-side runtime port: what agent code running inside a durable
 * run asks of the engine that runs it. Library code imports these instead of
 * an engine's SDK, so the engine is one binding (`./temporal/workflow.ts`
 * today) rather than an import in every file.
 *
 * Workflow-safe: no Node.js APIs, and nothing here may be reached before a
 * run exists except the types and `isCancellation`.
 */

import {
  type TemporalStepFunction,
  type TemporalStepFunctionWithOptions,
  type TemporalStepOptions,
  type TemporalStepProxyOptions,
  type TemporalStepsFor,
  temporalWorkflowRuntime,
} from './temporal/workflow.ts';

// The step types are still the binding's own: they are part of zeitlich's
// public signatures, and narrowing them to a neutral subset would reject
// options callers pass today. They become neutral with the second binding.

/** A step as the worker implements it: an async function. */
export type StepFunction<
  // biome-ignore lint/suspicious/noExplicitAny: mirrors the binding's signature
  Args extends any[] = any[],
  // biome-ignore lint/suspicious/noExplicitAny: mirrors the binding's signature
  Result = any,
> = TemporalStepFunction<Args, Result>;

/** A step as workflow code calls it, with a per-call options override. */
export type StepFunctionWithOptions<F extends StepFunction> =
  TemporalStepFunctionWithOptions<F>;

/** Timeouts and retry policy for a step. */
export type StepOptions = TemporalStepOptions;

/** What `steps()` takes: {@link StepOptions} plus proxy-level metadata. */
export type StepProxyOptions = TemporalStepProxyOptions;

/** The workflow-side view of a set of step implementations. */
export type StepsFor<A> = TemporalStepsFor<A>;

/** Steps addressed by name only. */
export type UntypedSteps = Record<string, StepFunction>;

/** Identifies one execution of a workflow. */
export interface RunRef {
  readonly workflowId: string;
  readonly runId: string;
}

export type RunAttributeValue =
  readonly string[] | readonly number[] | readonly boolean[] | readonly Date[];

/** Indexed values on a run, which a listing can filter by. */
export type RunAttributes = Record<string, RunAttributeValue | undefined>;

export interface RunInfo extends RunRef {
  /** The name the workflow function is registered under. */
  readonly workflowType: string;
  /** The run that started this one as a child, if any. */
  readonly parent?: RunRef;
  /** The top of the tree this run belongs to; the run itself at the top. */
  readonly root?: RunRef;
  readonly attributes: RunAttributes;
}

export interface RuntimeLogger {
  trace(message: string, attrs?: Record<string, unknown>): void;
  debug(message: string, attrs?: Record<string, unknown>): void;
  info(message: string, attrs?: Record<string, unknown>): void;
  warn(message: string, attrs?: Record<string, unknown>): void;
  error(message: string, attrs?: Record<string, unknown>): void;
}

// biome-ignore lint/suspicious/noExplicitAny: a sink function takes whatever its interface declares
export type SinkFunction = (...args: any[]) => void;
export type Sink = Record<string, SinkFunction>;
/** Named groups of fire-and-forget functions that run outside the workflow. */
export type Sinks = Record<string, Sink>;

/** One engine's implementation of the workflow-side primitives. */
export interface WorkflowRuntime {
  steps<A = UntypedSteps>(options: StepProxyOptions): StepsFor<A>;
  runInfo(): RunInfo;
  uuid4(): string;
  now(): number;
  setAttributes(attributes: RunAttributes): void;
  sinks<T extends Sinks>(): T;
  isCancellation(error: unknown): boolean;
  readonly log: RuntimeLogger;
}

let current: WorkflowRuntime = temporalWorkflowRuntime;

/**
 * Makes `runtime` the binding every port function delegates to, and returns
 * the one it replaces. A worker host calls this before it loads workflow
 * modules; without a call the binding is Temporal.
 */
export function installWorkflowRuntime(
  runtime: WorkflowRuntime,
): WorkflowRuntime {
  const previous = current;
  current = runtime;
  return previous;
}

/**
 * Callable stubs for the steps a worker registers. Calling one schedules the
 * step with `options` and resolves with its result.
 */
export function steps<A = UntypedSteps>(
  options: StepProxyOptions,
): StepsFor<A> {
  return current.steps<A>(options);
}

/** The run this code executes in. */
export function runInfo(): RunInfo {
  return current.runInfo();
}

/** A UUID that is the same on every replay of the run. */
export function uuid4(): string {
  return current.uuid4();
}

/**
 * Milliseconds since the epoch, the same on every replay of the run. Use it
 * instead of `Date.now()` in workflow code: only some engines patch the
 * global clock.
 */
export function now(): number {
  return current.now();
}

/** Merges `attributes` into the run's indexed attributes. */
export function setAttributes(attributes: RunAttributes): void {
  current.setAttributes(attributes);
}

/** The sinks the worker registered; an unregistered one drops its calls. */
export function sinks<T extends Sinks>(): T {
  return current.sinks<T>();
}

/** Whether `error` is the run, or a step or child it awaited, being cancelled. */
export function isCancellation(error: unknown): boolean {
  return current.isCancellation(error);
}

/** Logs through the engine, which drops what a replay would repeat. */
export const log: RuntimeLogger = {
  trace: (...args) => current.log.trace(...args),
  debug: (...args) => current.log.debug(...args),
  info: (...args) => current.log.info(...args),
  warn: (...args) => current.log.warn(...args),
  error: (...args) => current.log.error(...args),
};
