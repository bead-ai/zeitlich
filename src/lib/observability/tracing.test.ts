import { toApplicationFailure } from '../../errors-temporal/index.ts';
import { OperationalFailure } from '../../shared/errors/index.ts';

import { withSpan } from './tracing.ts';

import { SpanStatusCode, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { CancelledFailure } from '@temporalio/common';
import { afterEach, describe, expect, it } from 'vitest';

describe('withSpan', () => {
  afterEach(() => {
    trace.disable();
  });

  it('is a transparent pass-through when no tracer provider is registered', async () => {
    await expect(withSpan('double', async () => 42)).resolves.toBe(42);
    await expect(
      withSpan('boom', async () => {
        throw new Error('original error');
      }),
    ).rejects.toThrow('original error');
  });

  it('emits a span per call with the given name', async () => {
    const exporter = new InMemorySpanExporter();
    trace.setGlobalTracerProvider(
      new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
      }),
    );

    await withSpan('tool:Double', async () => 2);
    await withSpan('tool:Double', async () => 4);

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(2);
    expect(spans.every((s) => s.name === 'tool:Double')).toBe(true);
  });

  it('marks the span as errored and rethrows when the function throws', async () => {
    const exporter = new InMemorySpanExporter();
    trace.setGlobalTracerProvider(
      new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
      }),
    );

    await expect(
      withSpan('tool:Fail', async () => {
        throw new Error('handler exploded');
      }),
    ).rejects.toThrow('handler exploded');

    const [span] = exporter.getFinishedSpans();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.status.message).toBe('handler exploded');
  });
});

describe('withSpan span lane', () => {
  afterEach(() => {
    trace.disable();
  });

  function collect() {
    const exporter = new InMemorySpanExporter();
    trace.setGlobalTracerProvider(
      new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
      }),
    );
    return exporter;
  }

  class SampleUnavailable extends OperationalFailure('sample.unavailable') {
    constructor() {
      super('sample unavailable', { retryHint: 'transient' });
    }
  }

  it('leaves the status unset for a handled failure, and names it', async () => {
    const exporter = collect();
    const failure = new SampleUnavailable();

    await expect(
      withSpan('tool:Fetch', async () => {
        throw toApplicationFailure(failure);
      }),
    ).rejects.toThrow();

    const [span] = exporter.getFinishedSpans();
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
    expect(span.attributes).toMatchObject({
      'failure.tag': 'sample.unavailable',
      'failure.kind': 'operational',
      errorId: failure.errorId,
    });
  });

  it('leaves the status unset for a cancellation', async () => {
    const exporter = collect();

    await expect(
      withSpan('tool:Fetch', async () => {
        throw new CancelledFailure('cancelled');
      }),
    ).rejects.toThrow();

    expect(exporter.getFinishedSpans()[0].status.code).toBe(
      SpanStatusCode.UNSET,
    );
  });

  it('still marks a defect, which is what Error Tracking exists to raise', async () => {
    const exporter = collect();

    await expect(
      withSpan('tool:Fetch', async () => {
        throw new TypeError('undefined is not a function');
      }),
    ).rejects.toThrow();

    const [span] = exporter.getFinishedSpans();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes).not.toHaveProperty('failure.tag');
  });
});
