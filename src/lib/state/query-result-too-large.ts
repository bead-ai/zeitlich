import { OperationalFailure } from '../../shared/errors/index.ts';

import { QueryNotRegisteredError } from '@temporalio/client';

const BLOB_SIZE_LIMIT_MESSAGE = /blob data size exceeds limit/i;

// The client SDK maps every INVALID_ARGUMENT on a query to
// QueryNotRegisteredError, so the payload limit is told apart by the server's message.
export function isQueryResultTooLarge(
  error: unknown,
): error is QueryNotRegisteredError {
  return (
    error instanceof QueryNotRegisteredError &&
    BLOB_SIZE_LIMIT_MESSAGE.test(error.message)
  );
}

export function isQueryNotRegistered(
  error: unknown,
): error is QueryNotRegisteredError {
  return (
    error instanceof QueryNotRegisteredError && !isQueryResultTooLarge(error)
  );
}

export class QueryResultTooLarge extends OperationalFailure(
  'temporal.query_result_too_large',
) {
  readonly query?: string;

  constructor(options: { query?: string; cause?: unknown } = {}) {
    const { query, cause } = options;
    super(
      query === undefined
        ? 'A query answer exceeds the Temporal payload limit'
        : `The answer to query '${query}' exceeds the Temporal payload limit`,
      {
        retryHint: 'permanent',
        providerCode: 'INVALID_ARGUMENT',
        ...(query !== undefined && { publicDetails: { query } }),
        cause,
      },
    );
    this.query = query;
  }
}
