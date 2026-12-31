/**
 * Enumerates every failure variant `shared/errors` exports and pins the
 * invariants the core and worker barrels already enforce on theirs: a unique,
 * well-formed tag, a V1 envelope the schema accepts, and user-facing copy on
 * every business variant.
 *
 * Nothing walked this barrel before, so a duplicate tag here was invisible —
 * `llm.truncated` was declared twice in two packages, with opposite retry
 * decisions, and no test could see it.
 *
 * The Temporal wire contract is deliberately absent: asserting it needs
 * `toApplicationFailure`, and `errors-temporal` depends on this package.
 * It lives in that package's own suite instead.
 */

import * as errors from '../index.ts';
import {
  encodeFailureEnvelope,
  type Failure,
  FailureEnvelopeV1Schema,
  isFailure,
  sourceOf,
  TAG_PATTERN,
} from '../index.ts';

import { describe, expect, it } from 'vitest';

type VariantClass = new (...args: never[]) => Failure;

/**
 * Constructor arguments for the variants a bare message does not satisfy.
 * The classifier's variants take their `source` first, and a block carries the
 * provider's own reason.
 */
const SAMPLE_ARGS: Readonly<Record<string, readonly unknown[]>> = {
  LlmBlocked: ['gemini', 'SAFETY'],
  LlmContextExceeded: ['anthropic'],
  LlmDeadlineExceeded: ['gemini'],
  LlmEmptyResponse: ['gemini'],
  LlmOverloaded: ['anthropic'],
  LlmRateLimited: ['anthropic'],
  LlmRequestTimeout: ['gemini'],
  NetworkTransient: ['s3'],
  ProviderThrottled: ['s3'],
  ProviderTimeout: ['s3'],
  ProviderUnavailable: ['s3'],
};

/**
 * `UnknownDefect` is a carrier, not a report: every boundary tool throws its
 * `cause` before doing anything else, so it never reaches an envelope and
 * cannot be enumerated with the variants that do.
 */
const CARRIERS = new Set(['UnknownDefect']);

/**
 * The barrel's only constructables are the variant classes. Their kind base
 * comes from a factory, so the chain is walked without constructing anything.
 */
function isVariantClass(value: unknown): value is VariantClass {
  return (
    typeof value === 'function' &&
    isFailure(Object.create(value.prototype as object))
  );
}

const variants = Object.entries(errors as Record<string, unknown>)
  .filter(
    (entry): entry is [string, VariantClass] =>
      isVariantClass(entry[1]) && !CARRIERS.has(entry[0]),
  )
  .map(([name, Variant]) => ({
    name,
    failure: new Variant(...((SAMPLE_ARGS[name] ?? ['m']) as never[])),
  }));

describe('shared failure variants', () => {
  it('carry unique, well-formed tags', () => {
    const tags = variants.map(({ failure }) => failure.tag);
    expect(new Set(tags).size).toBe(tags.length);
    for (const tag of tags) expect(tag, tag).toMatch(TAG_PATTERN);
  });

  it.each(variants.map(({ name, failure }) => [name, failure] as const))(
    '%s encodes as a valid envelope carrying its tag',
    (_name, failure) => {
      const envelope = encodeFailureEnvelope(failure);
      expect(FailureEnvelopeV1Schema.safeParse(envelope).success).toBe(true);
      expect(envelope.tag).toBe(failure.tag);
    },
  );

  it('every business variant owns its user-facing copy', () => {
    const missing = variants
      .filter(
        ({ failure }) =>
          failure.kind === 'business' &&
          !('userMessage' in failure && failure.userMessage),
      )
      .map(({ name }) => name);
    expect(missing).toEqual([]);
  });

  it('attributes every provider-observed llm failure to its provider', () => {
    // `sourceOf` falls back to the tag's first segment, so a variant that
    // forgot its `source` would report the domain name `llm` and land beside
    // the caller's verdicts on the by-source panels. The four caller verdicts
    // carry no provider on purpose and are excluded by the same filter.
    const providerObserved = variants.filter(
      ({ name }) => name.startsWith('Llm') && SAMPLE_ARGS[name] !== undefined,
    );
    for (const { name, failure } of providerObserved) {
      expect(sourceOf(failure), name).not.toBe('llm');
    }
  });
});
