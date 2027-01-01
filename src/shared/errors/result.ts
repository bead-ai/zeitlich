/** @module Result-boundary helpers for typed failures. */

import { isUnknownDefect, type UnknownDefect } from './defect.ts';
import { stampErrorId } from './error-id.ts';
import { type Failure, isFailure } from './failure.ts';

import type {
  Err as ErrType,
  Ok as OkType,
  Result as ResultType,
} from 'ts-results';
import * as tsResults from 'ts-results';

/**
 * ts-results@3 ships a UMD `main` and a named-only ESM `module`, and the two
 * resolvers disagree: Node ESM detects only the UMD default, so a named import
 * throws, while webpack — the Temporal workflow sandbox — picks the ESM build,
 * which has no default. Read whichever one the resolver gave us: a plain
 * default import leaves the workflow bundle reading `undefined.Ok` as soon as
 * it loads this module.
 *
 * Its UMD build also requires `tslib` without declaring it, which is why
 * `package.json` lists `tslib` as a dependency.
 *
 * The key is held in a variable so webpack cannot link the probe statically and
 * warn about the export it is deliberately testing for.
 */
const DEFAULT_EXPORT = 'default';
const namespace = tsResults as unknown as Record<string, unknown>;
const runtime = (namespace[DEFAULT_EXPORT] ?? namespace) as typeof tsResults;

export const Ok = runtime.Ok;
export type Ok<T> = OkType<T>;

export const Err = runtime.Err;
export type Err<E> = ErrType<E>;

export type Result<T, E> = ResultType<T, E>;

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
