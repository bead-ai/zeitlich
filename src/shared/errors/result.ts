/** @module Result-boundary helpers for typed failures. */

import { isUnknownDefect, type UnknownDefect } from './defect.ts';
import { stampErrorId } from './error-id.ts';
import { type Failure, isFailure } from './failure.ts';

/** A success. `ok` and `err` tell it apart from an `Err`. */
class OkResult<T> {
  readonly ok = true;
  readonly err = false;
  readonly val: T;

  constructor(val: T) {
    this.val = val;
  }

  /** The value, or a throw for an `Err`. Prefer checking `err` first. */
  unwrap(): T {
    return this.val;
  }

  /** `unwrap`, with your own message for the throw. */
  expect(_message: string): T {
    return this.val;
  }

  unwrapOr(_fallback: unknown): T {
    return this.val;
  }

  map<U>(mapper: (val: T) => U): Ok<U> {
    return Ok(mapper(this.val));
  }

  mapErr(_mapper: unknown): Ok<T> {
    return this;
  }

  /** Continues with another operation that may fail. */
  andThen<R extends Result<unknown, unknown>>(mapper: (val: T) => R): R {
    return mapper(this.val);
  }

  /**
   * `unwrap` for a result that cannot be an `Err`: it stops compiling once the
   * result can be one.
   *
   * Keep this on `Ok` alone, and `safeUnwrapErr` on `Err` alone. TypeScript
   * mixes up the two when it infers, unless each has a member the other lacks:
   * `return Err({ reason: 'x' })` would then infer `reason` as `string`, which
   * does not fit a union of reasons.
   */
  safeUnwrap(): T {
    return this.val;
  }
}

/** A failure. */
class ErrResult<E> {
  readonly ok = false;
  readonly err = true;
  readonly val: E;

  constructor(val: E) {
    this.val = val;
  }

  unwrap(): never {
    return this.expect('Tried to unwrap an Err');
  }

  expect(message: string): never {
    throw new Error(`${message}: ${describe(this.val)}`, { cause: this.val });
  }

  unwrapOr<U>(fallback: U): U {
    return fallback;
  }

  map(_mapper: unknown): Err<E> {
    return this;
  }

  mapErr<F>(mapper: (val: E) => F): Err<F> {
    return Err(mapper(this.val));
  }

  andThen(_mapper: unknown): Err<E> {
    return this;
  }

  /** The value of a result that cannot be an `Ok`. See `safeUnwrap`. */
  safeUnwrapErr(): E {
    return this.val;
  }
}

function describe(val: unknown): string {
  if (val instanceof Error) return val.message;
  try {
    return JSON.stringify(val) ?? String(val);
  } catch {
    return String(val);
  }
}

export type Ok<T> = OkResult<T>;
export function Ok<T>(val: T): Ok<T> {
  return new OkResult(val);
}

export type Err<E> = ErrResult<E>;
export function Err<E>(val: E): Err<E> {
  return new ErrResult(val);
}

export type Result<T, E> = Ok<T> | Err<E>;

/**
 * What a controller method or a service call answers with: the value, the
 * failures the method itself raises, or the carrier for a throw it could not
 * classify.
 *
 * The carrier is folded in, so `E` never names it, and a consumer answers it
 * in a `case 'defect.unknown'` arm like any other member. A controller body
 * names `E`; the one-argument form is for code that only passes a result on.
 */
export type Outcome<T, E extends Failure = Failure> = Result<
  T,
  E | UnknownDefect
>;

/** The failure-carrier `Error`: how a failure travels through a throwing boundary. */
export class ResultError extends Error {
  readonly failure: Failure;
  /**
   * The occurrence's id. Held here as well as on the failure because
   * `stampErrorId` cannot attach one to a non-extensible failure, and the
   * surfaces that report this throw still have to name the same occurrence.
   */
  readonly errorId: string;

  constructor(failure: Failure) {
    super(failure.message);
    // A `ResultError` answers for a failure the code anticipated. A defect is
    // not one: it carries its own error, and a sink must see that error's own
    // name and stack rather than this wrapper's. Throwing here means no
    // `ResultError` can ever hold an `UnknownDefect`.
    if (isUnknownDefect(failure)) throw failure.cause;
    this.name = 'ResultError';
    this.failure = failure;
    // Stamped at the boundary, so the tracer hooks this throw passes through
    // can put the same id on the span that `formatError` gives the client.
    this.errorId = stampErrorId(failure);
    if (failure.cause !== undefined) {
      // Same shape as the native `{ cause }` option, without needing the
      // es2022 lib in every consumer that compiles this source.
      Object.defineProperty(this, 'cause', {
        value: failure.cause,
        enumerable: false,
        writable: true,
        configurable: true,
      });
    }
  }
}

/**
 * Terminal-boundary tool (query resolvers, MCP handlers): returns the value or
 * throws the failure wrapped in `ResultError`. `map` swaps the throwable.
 * Never unwrap inside controllers or services — failures stay in the `Result`
 * channel there.
 */
export function unwrap<T, E extends Failure = Failure>(
  result: Result<T, E>,
  map?: (failure: E) => unknown,
): T {
  if (result.err) {
    if (isUnknownDefect(result.val)) throw result.val.cause;
    throw map ? map(result.val) : new ResultError(result.val);
  }
  return result.val;
}

/**
 * The `default` arm of a `switch` over a narrowed failure union.
 *
 * It accepts nothing, so the arm compiles only once every tag the union names
 * has a case of its own — including `'defect.unknown'`. Forget one and the
 * argument no longer narrows to `never`. That is the exhaustiveness check a
 * consumer gets from narrowing `E`.
 *
 * A failure that reaches it at runtime, from a union that left its tag out, is
 * thrown the way `unwrap` would, so the sink reports its real tag.
 */
export function unreachable(value: never): never {
  const unnamed: unknown = value;
  if (isFailure(unnamed)) {
    if (isUnknownDefect(unnamed)) throw unnamed.cause;
    throw new ResultError(unnamed);
  }
  throw new Error(`Unreachable value: ${JSON.stringify(unnamed)}`);
}
