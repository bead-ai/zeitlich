import type {
  StepFunction,
  StepFunctionWithOptions,
} from '../../runtime/workflow.ts';

/**
 * Wraps an activity proxy so `after` runs with the call's arguments once the
 * activity has completed, through either the plain call or
 * `executeWithOptions`. A failed call skips `after`. Adds no commands: the
 * wrapper only observes the proxy it delegates to.
 */
export function afterEachCall<F extends StepFunction>(
  fn: StepFunctionWithOptions<F>,
  after: (args: Parameters<F>) => void,
  before?: (args: Parameters<F>) => readonly [...Parameters<F>],
): StepFunctionWithOptions<F> {
  const call = async (...args: Parameters<F>) => {
    const next = (before ? before(args) : args) as Parameters<F>;
    const result = await fn(...next);
    after(next);
    return result;
  };
  return Object.assign(call, {
    executeWithOptions: async (
      options: Parameters<StepFunctionWithOptions<F>['executeWithOptions']>[0],
      args: Parameters<F>,
    ) => {
      const next = (before ? before(args) : args) as Parameters<F>;
      const result = await fn.executeWithOptions(options, next);
      after(next);
      return result;
    },
  }) as unknown as StepFunctionWithOptions<F>;
}
