import { decodeFailure } from '../../errors-temporal/index.ts';

import { context, SpanStatusCode, trace } from '@opentelemetry/api';

// Resolved lazily on every span so we pick up whichever tracer provider the
// host registered — inside a Temporal workflow that's the sandbox-global
// provider installed by the OTel workflow interceptors. With no provider
// registered (unit tests, non-workflow code) the OTel API hands back no-op
// spans, so callers never need to guard.
const tracer = () => trace.getTracer('zeitlich');

/**
 * Run `fn` inside a span. Anything that emits spans while it runs — including
 * Temporal activities, whose spans the OTel outbound interceptor parents on
 * the active context — nests under it.
 */
export async function withSpan<T>(
  name: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  const span = tracer().startSpan(name);
  try {
    return await context.with(trace.setSpan(context.active(), span), fn);
  } catch (error) {
    const decoded = decodeFailure(error);
    if (decoded.tag === 'Application') {
      span.setAttribute('failure.tag', decoded.failure.tag);
      span.setAttribute('failure.kind', decoded.failure.kind);
      if (decoded.failure.errorId !== undefined) {
        span.setAttribute('errorId', decoded.failure.errorId);
      }
    }
    // An entry span for the work it names, so it follows the same rule as the
    // GraphQL and activity lanes: only a defect or a timeout marks an error.
    if (decoded.tag !== 'Application' && decoded.tag !== 'Cancelled') {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  } finally {
    span.end();
  }
}
