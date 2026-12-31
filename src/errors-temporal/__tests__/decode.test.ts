import { BusinessFailure, classifyThrow } from '../../shared/errors/index.ts';

import { decodeFailure, toApplicationFailure } from '../index.ts';

import {
  ActivityFailure,
  ApplicationFailure,
  CancelledFailure,
  ChildWorkflowFailure,
  RetryState,
  ServerFailure,
  TerminatedFailure,
  TimeoutFailure,
  TimeoutType,
} from '@temporalio/common';
import { describe, expect, it } from 'vitest';

class SamplePasswordProtected extends BusinessFailure(
  'spreadsheet.password_protected',
) {
  readonly sheetCount: number;

  constructor(sheetCount: number) {
    super('workbook is encrypted', {
      errorId: 'e-1',
      publicDetails: { sheetCount },
    });
    this.sheetCount = sheetCount;
  }
}

const activityFailure = (cause: Error) =>
  new ActivityFailure(
    'Activity task failed',
    'unpackSpreadsheet',
    '1',
    RetryState.NON_RETRYABLE_FAILURE,
    'worker-1',
    cause,
  );

const childFailure = (cause: Error) =>
  new ChildWorkflowFailure(
    'default',
    { workflowId: 'w', runId: 'r' },
    'childUnpack',
    RetryState.NON_RETRYABLE_FAILURE,
    cause,
  );

describe('decodeFailure', () => {
  it('reads a V1 payload through ActivityFailure and ChildWorkflowFailure', () => {
    const thrown = toApplicationFailure(new SamplePasswordProtected(3));
    const outcome = decodeFailure(childFailure(activityFailure(thrown)));
    expect(outcome).toEqual({
      tag: 'Application',
      failure: {
        tag: 'spreadsheet.password_protected',
        kind: 'business',
        errorId: 'e-1',
        diagnostics: {
          message: 'workbook is encrypted',
          source: 'spreadsheet',
        },
        public: { details: { sheetCount: 3 } },
      },
    });
  });

  it('decodes internal source outside consumer-safe details', () => {
    const classified = classifyThrow(
      Object.assign(new Error('throttled'), { code: 'ThrottlingException' }),
      { source: 'bedrock' },
    );
    expect(classified).toBeDefined();
    if (!classified) return;

    const outcome = decodeFailure(
      activityFailure(toApplicationFailure(classified)),
    );
    expect(outcome).toMatchObject({
      tag: 'Application',
      failure: {
        tag: 'provider.throttled',
        diagnostics: {
          message: 'provider throttled the request',
          source: 'bedrock',
          providerCode: 'ThrottlingException',
        },
      },
    });
    if (outcome.tag === 'Application') {
      expect(outcome.failure.public).toBeUndefined();
    }
  });

  it('reads an ApplicationFailure with no envelope as Unknown', () => {
    // The envelope is the only thing a tag is read from, so the original
    // error goes out whole and a sink reports it with its own stack.
    const noEnvelope = ApplicationFailure.create({
      message: 'File not found',
      type: 'not_found',
      nonRetryable: true,
    });
    const wrapped = activityFailure(noEnvelope);
    expect(decodeFailure(wrapped)).toEqual({ tag: 'Unknown', error: wrapped });
  });

  it('decodes system outcomes explicitly', () => {
    expect(
      decodeFailure(activityFailure(new CancelledFailure('cancelled'))),
    ).toEqual({ tag: 'Cancelled' });
    expect(
      decodeFailure(
        activityFailure(
          new TimeoutFailure(
            'timed out',
            undefined,
            TimeoutType.START_TO_CLOSE,
          ),
        ),
      ),
    ).toEqual({ tag: 'Timeout', timeoutType: 'START_TO_CLOSE' });
    expect(
      decodeFailure(childFailure(new TerminatedFailure('terminated'))),
    ).toEqual({ tag: 'Terminated' });
    expect(decodeFailure(new ServerFailure('server broke', false))).toEqual({
      tag: 'Server',
      message: 'server broke',
    });
  });

  it('recognizes Temporal failures by name when instanceof fails', () => {
    const foreign = Object.assign(new Error('cancelled'), {
      name: 'CancelledFailure',
    });
    expect(decodeFailure(foreign)).toEqual({ tag: 'Cancelled' });
  });

  it('treats a defect thrown from an activity as Unknown', () => {
    const defect = ApplicationFailure.create({
      message: "Cannot read properties of undefined (reading 'x')",
      type: 'TypeError',
    });
    const thrown = activityFailure(defect);
    expect(decodeFailure(thrown)).toEqual({ tag: 'Unknown', error: thrown });
  });

  it('treats a plain error and a malformed payload as Unknown', () => {
    const plain = new Error('boom');
    expect(decodeFailure(plain)).toEqual({ tag: 'Unknown', error: plain });

    const tampered = ApplicationFailure.create({
      message: 'x',
      type: 'not_found',
      details: [
        {
          _type: 'zeitlich.failure',
          version: 1,
          tag: 'sample.not_found',
          kind: 'defect',
        },
      ],
    });
    expect(decodeFailure(tampered).tag).toBe('Unknown');
  });

  it('bounds the cause walk on a self-referential chain', () => {
    const loop = new Error('loop') as Error & { cause?: unknown };
    loop.cause = loop;
    expect(decodeFailure(loop).tag).toBe('Unknown');
  });

  it('ignores non-object throws', () => {
    expect(decodeFailure('boom')).toEqual({ tag: 'Unknown', error: 'boom' });
    expect(decodeFailure(undefined)).toEqual({
      tag: 'Unknown',
      error: undefined,
    });
  });
});
