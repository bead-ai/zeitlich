import { getActivityContext } from '../activity.ts';
import type { ModelRoute } from '../types.ts';
import type { ModelInvoker } from './types.ts';

export interface ModelFallback<M> {
  /**
   * The name a thread served here is fixed to. It is persisted with the
   * thread, so renaming a route strands every thread already fixed to it.
   */
  route: ModelRoute;
  invoker: ModelInvoker<M>;
  /**
   * Failed attempts, across every earlier route, before a thread's first call
   * moves here. Must exceed the previous fallback's, and the activity's retry
   * policy must allow more attempts than the last one's, or that fallback is
   * never reached.
   */
  afterAttempts: number;
}

export interface FallbackModelInvokerConfig<M> {
  primary: ModelInvoker<M>;
  /** Tried in order once the routes before each have used their attempts. */
  fallbacks: readonly ModelFallback<M>[];
}

/**
 * Serve a thread from `primary`, unless its first call keeps failing there.
 *
 * Only a thread with no fixed route (`config.modelRoute` unset) can move: on
 * attempt `afterAttempts + 1` of its first call onwards it is served by that
 * fallback, until the next one's threshold is reached. The response names the
 * route that served it, and the session fixes the thread to that route for
 * every later call, forks and continuations included, so the provider's
 * prompt cache is never split.
 */
export function createFallbackModelInvoker<M>({
  primary,
  fallbacks,
}: FallbackModelInvokerConfig<M>): ModelInvoker<M> {
  assertValidFallbacks(fallbacks);
  const invokers = new Map<ModelRoute, ModelInvoker<M>>([
    ['primary', primary],
    ...fallbacks.map(({ route, invoker }) => [route, invoker] as const),
  ]);

  return async (config) => {
    const route = config.modelRoute ?? routeForAttempt(fallbacks);
    const invoke = invokers.get(route);
    if (!invoke) {
      throw new Error(
        `Thread ${config.threadId} is fixed to model route "${route}", which this invoker does not serve`,
      );
    }
    const response = await invoke(config);
    return { ...response, modelRoute: route };
  };
}

function routeForAttempt<M>(
  fallbacks: readonly ModelFallback<M>[],
): ModelRoute {
  const { attempt } = getActivityContext();
  let route: ModelRoute = 'primary';
  for (const fallback of fallbacks) {
    if (attempt > fallback.afterAttempts) route = fallback.route;
  }
  return route;
}

function assertValidFallbacks<M>(fallbacks: readonly ModelFallback<M>[]) {
  const seen = new Set<ModelRoute>(['primary']);
  let previousAfterAttempts = 0;
  for (const { route, afterAttempts } of fallbacks) {
    if (seen.has(route)) {
      throw new Error(`Model route "${route}" is named more than once`);
    }
    if (afterAttempts <= previousAfterAttempts) {
      throw new Error(
        `Model route "${route}" must start after more than ${previousAfterAttempts} attempts, got ${afterAttempts}`,
      );
    }
    seen.add(route);
    previousAfterAttempts = afterAttempts;
  }
}
