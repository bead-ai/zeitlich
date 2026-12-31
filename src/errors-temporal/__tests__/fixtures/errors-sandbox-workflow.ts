import {
  classifyThrow,
  handledFailure,
  Ok,
  stampErrorId,
  unwrap,
} from '../../../shared/errors/index.ts';

import {
  decodeFailure,
  toApplicationFailure,
  unwrap as unwrapForActivity,
} from '../../index.ts';

/**
 * Bundled by `errors-sandbox.test.ts` to prove `shared/errors` and this
 * adapter both load inside the Temporal workflow sandbox. Every import is used so
 * tree shaking cannot hide a violation.
 */
export async function errorsSandboxProbe(err: unknown): Promise<string> {
  const classified = classifyThrow(err, { source: 'sandbox-probe' });
  const outcome = decodeFailure(err);
  const wireType = classified ? toApplicationFailure(classified).type : '';
  const swallowed = classified
    ? handledFailure('sandbox.probe', classified).site
    : '';
  const value = unwrap(Ok(outcome.tag));
  const inner = unwrapForActivity(Ok('ok'));
  return [value, stampErrorId(err), wireType, swallowed, inner].join(':');
}
