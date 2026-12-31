import { BusinessFailure } from '../../shared/errors/index.ts';

import {
  DEFECT_TAG,
  handledTemporalFailure,
  SERVER_FAILURE_TAG,
  TIMEOUT_TAG,
  toApplicationFailure,
} from '../index.ts';

import {
  ActivityFailure,
  CancelledFailure,
  ChildWorkflowFailure,
  RetryState,
  ServerFailure,
  TerminatedFailure,
  TimeoutFailure,
  TimeoutType,
} from '@temporalio/common';
import { describe, expect, it } from 'vitest';

class SampleMissing extends BusinessFailure('sample.missing') {
  constructor() {
    super('that sample is gone');
  }
}

const SITE = 'report_agent.sample_assessment';

const childFailure = (cause: Error) =>
  new ChildWorkflowFailure(
    'default',
    { workflowId: 'w', runId: 'r' },
    'assessAttributeAgent',
    RetryState.NON_RETRYABLE_FAILURE,
    cause,
  );

const activityFailure = (cause: Error) =>
  new ActivityFailure(
    'Activity task failed',
    'assessAttribute',
    '1',
    RetryState.NON_RETRYABLE_FAILURE,
    'worker-1',
    cause,
  );

describe('handledTemporalFailure', () => {
  it('projects what `logger.swallowed` does, through the ActivityFailure wrapper', () => {
    expect(
      handledTemporalFailure(
        SITE,
        activityFailure(toApplicationFailure(new SampleMissing())),
      ),
    ).toEqual({
      site: SITE,
      failure: {
        tag: 'sample.missing',
        kind: 'business',
        message: 'that sample is gone',
      },
    });
  });

  it('reads the message off the envelope, not off the wrapper', () => {
    const { failure } = handledTemporalFailure(
      SITE,
      activityFailure(toApplicationFailure(new SampleMissing())),
    );
    expect(failure.message).not.toBe('Activity task failed');
  });

  it('tags a timeout with the tag the workflow sink reports it under', () => {
    expect(
      handledTemporalFailure(
        SITE,
        activityFailure(
          new TimeoutFailure(
            'timed out',
            undefined,
            TimeoutType.START_TO_CLOSE,
          ),
        ),
      ),
    ).toEqual({
      site: SITE,
      failure: {
        tag: TIMEOUT_TAG,
        kind: 'operational',
        message: 'timed out (START_TO_CLOSE)',
      },
    });
  });

  it('tags a server failure as operational', () => {
    expect(
      handledTemporalFailure(SITE, new ServerFailure('namespace down', true)),
    ).toEqual({
      site: SITE,
      failure: {
        tag: SERVER_FAILURE_TAG,
        kind: 'operational',
        message: 'namespace down',
      },
    });
  });

  it('names a swallowed defect as one, so the board can find the site to fix', () => {
    expect(
      handledTemporalFailure(
        SITE,
        activityFailure(new TypeError('x is not a function')),
      ),
    ).toEqual({
      site: SITE,
      failure: {
        tag: DEFECT_TAG,
        kind: 'defect',
        message: 'x is not a function',
      },
    });
  });

  it('reads a defect message off the throw site, however deeply wrapped', () => {
    const { failure } = handledTemporalFailure(
      SITE,
      childFailure(activityFailure(new RangeError('index out of range'))),
    );
    expect(failure.message).toBe('index out of range');
  });

  it('gives cancellation and termination the site and no tag — both are decided elsewhere', () => {
    for (const err of [
      new CancelledFailure('cancelled'),
      new TerminatedFailure('terminated'),
    ]) {
      const context = handledTemporalFailure(SITE, err);
      expect(context.site).toBe(SITE);
      expect(context.failure).not.toHaveProperty('tag');
      expect(context.failure).not.toHaveProperty('kind');
    }
  });

  it('sets no `surface`, which is what separates a swallow from a sink report', () => {
    expect(
      handledTemporalFailure(
        SITE,
        activityFailure(toApplicationFailure(new SampleMissing())),
      ),
    ).not.toHaveProperty('surface');
  });
});
