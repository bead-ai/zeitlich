/**
 * The failure model: what an activity throws (`toApplicationFailure`), what a
 * workflow reads back (`decodeFailure`), and the failure classes themselves.
 * Safe to import in workflow code.
 */
export * from './errors-temporal/index.ts';
// Both modules have an `unwrap`; the activity-boundary one keeps the name.
export { unwrap } from './errors-temporal/index.ts';
export * from './shared/errors/index.ts';
export { unwrap as unwrapResult } from './shared/errors/index.ts';
