/** @module Public Temporal adapters for shared error management. */

export {
  type ToApplicationFailureOptions,
  toApplicationDefect,
  toApplicationFailure,
  unwrap,
} from './application-failure.ts';
export {
  DEFECT_TAG,
  type DecodedFailure,
  type DecodedTemporalFailure,
  decodeFailure,
  SERVER_FAILURE_TAG,
  TIMEOUT_TAG,
  throwSiteOf,
} from './decode.ts';
export {
  handledTemporalFailure,
  type UntaggedTemporalSwallow,
} from './handled.ts';
