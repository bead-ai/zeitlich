/** @module Typed business and operational failure primitives. */

export type FailureKind = 'business' | 'operational';

export type RetryHint = 'transient' | 'permanent';

export type PublicDetailValue = string | number | boolean;

/** `<source>.<condition>`, for example `s3.not_found` or `report_run.run_not_found`. */
export const TAG_PATTERN = /^[a-z0-9]+(?:_[a-z0-9]+)*\.[a-z0-9_]+$/;

/**
 * The service or subsystem a failure speaks for: the `source` its raiser
 * declared, else the `<source>` segment of its tag.
 *
 * The fallback is what makes this the only reader. A variant owned by one
 * module already names that module in its tag (`s3.not_found`), while the
 * classifier variants are shared and carry fixed `provider.*` tags, so they
 * state the calling service explicitly instead.
 */
export function sourceOf(failure: {
  readonly tag: string;
  readonly source?: string;
}): string {
  if (failure.source) return failure.source;
  const dot = failure.tag.indexOf('.');
  return dot === -1 ? '' : failure.tag.slice(0, dot);
}

/**
 * The `<condition>` segment of a tag. Reads a condition that means the same
 * thing across domains, so a caller can answer every `*.not_found` alike
 * without naming each variant.
 */
export function conditionOf(failure: { readonly tag: string }): string {
  return failure.tag.slice(failure.tag.indexOf('.') + 1);
}

/** One rejected field of a multi-field validation, zod-aligned (`path` is dot-joined). */
export interface FieldIssue {
  readonly path: string;
  readonly message: string;
}

export interface FailureOptions {
  readonly errorId?: string;
  /** Explicitly consumer-eligible structured data. Never inferred from fields. */
  readonly publicDetails?: Readonly<Record<string, PublicDetailValue>>;
  /**
   * Local provenance only. Stripped at every serialization boundary. Typed
   * `unknown` because a throw need not be an `Error`.
   */
  readonly cause?: unknown;
  /**
   * The service or subsystem raising this failure, when its tag does not
   * already name one. Stable and low-cardinality — never an id or a message.
   */
  readonly source?: string;
}

export interface BusinessFailureOptions extends FailureOptions {
  /** Consumer-safe copy. `message` is internal and never shown to consumers. */
  readonly userMessage?: string;
  /** Form-field path, single-field validation only. */
  readonly field?: string;
  readonly issues?: readonly FieldIssue[];
}

export interface OperationalFailureOptions extends FailureOptions {
  /** What the provider signal suggests. Never authorizes a retry by itself. */
  readonly retryHint?: RetryHint;
  readonly retryAfterMs?: number;
  /** Diagnostic provider identifier, for example `ThrottlingException` or `503`. */
  readonly providerCode?: string;
}

/** State both kinds carry, and the single `instanceof` target of `isFailure`. */
abstract class FailureBase {
  readonly message: string;
  readonly publicDetails?: Readonly<Record<string, PublicDetailValue>>;
  readonly errorId?: string;
  readonly cause?: unknown;
  readonly source?: string;

  constructor(message: string, options: FailureOptions = {}) {
    this.message = message;
    this.publicDetails = options.publicDetails;
    this.errorId = options.errorId;
    this.cause = options.cause;
    this.source = options.source;
  }
}

abstract class BusinessFailureBase<Tag extends string> extends FailureBase {
  readonly kind = 'business' as const;
  readonly tag: Tag;
  /**
   * Consumer-safe copy, and the only thing a caller reads when the outcome is
   * business. Pass static copy via `BusinessFailure(tag, { userMessage })` and
   * interpolated copy via `super()`. Never combine `override readonly
   * userMessage = '…'` with constructor options — a field initialiser runs
   * after this constructor and shadows what the instance was given.
   */
  readonly userMessage?: string;
  readonly field?: string;
  readonly issues?: readonly FieldIssue[];

  constructor(tag: Tag, message: string, options: BusinessFailureOptions = {}) {
    super(message, options);
    this.tag = tag;
    this.userMessage = options.userMessage;
    this.field = options.field;
    this.issues = options.issues;
  }
}

abstract class OperationalFailureBase<Tag extends string> extends FailureBase {
  readonly kind = 'operational' as const;
  readonly tag: Tag;
  readonly retryHint?: RetryHint;
  readonly retryAfterMs?: number;
  readonly providerCode?: string;

  constructor(
    tag: Tag,
    message: string,
    options: OperationalFailureOptions = {},
  ) {
    super(message, options);
    this.tag = tag;
    this.retryHint = options.retryHint;
    this.retryAfterMs = options.retryAfterMs;
    this.providerCode = options.providerCode;
  }
}

/** An expected domain outcome. Never retried; logged at `info` by a terminal sink. */
export interface BusinessFailure<Tag extends string = string>
  extends BusinessFailureBase<Tag> {}

/** Infrastructure or provider trouble. Retried only with explicit authorization; logged at `warn`. */
export interface OperationalFailure<Tag extends string = string>
  extends OperationalFailureBase<Tag> {}

export type BusinessFailureConstructor<Tag extends string> = abstract new (
  message: string,
  options?: BusinessFailureOptions,
) => BusinessFailure<Tag>;

export type BusinessFailureDefaultMessageConstructor<Tag extends string> =
  abstract new (
    options?: BusinessFailureOptions,
  ) => BusinessFailure<Tag>;

export type OperationalFailureConstructor<Tag extends string> = abstract new (
  message: string,
  options?: OperationalFailureOptions,
) => OperationalFailure<Tag>;

export type OperationalFailureDefaultMessageConstructor<Tag extends string> =
  abstract new (
    options?: OperationalFailureOptions,
  ) => OperationalFailure<Tag>;

function mergeOptions<T extends FailureOptions>(
  defaults: T,
  overrides: T | undefined,
): T {
  if (!overrides || typeof overrides !== 'object') return defaults;
  const defined: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) defined[key] = value;
  }
  return Object.assign({}, defaults, defined);
}

/**
 * Base class of one business variant, carrying its tag and optional static
 * defaults:
 *
 * ```ts
 * class ProjectArchived extends BusinessFailure('project.archived', {
 *   message: 'This project is archived. Unarchive it before editing.',
 *   userMessage: 'This project is archived. Unarchive it before editing.',
 * }) {}
 * ```
 *
 * The tag is stated once and cannot disagree with the instance's type. An API
 * boundary publishes it as `failureTag`, so nothing else has to be declared
 * for the failure to be answerable to a consumer.
 */
export function BusinessFailure<const Tag extends string>(
  tag: Tag,
  defaults: BusinessFailureOptions & { readonly message: string },
): BusinessFailureDefaultMessageConstructor<Tag>;
export function BusinessFailure<const Tag extends string>(
  tag: Tag,
  defaults?: BusinessFailureOptions,
): BusinessFailureConstructor<Tag>;
export function BusinessFailure<const Tag extends string>(
  tag: Tag,
  defaults?: BusinessFailureOptions & { readonly message?: string },
):
  | BusinessFailureConstructor<Tag>
  | BusinessFailureDefaultMessageConstructor<Tag> {
  if (defaults?.message !== undefined) {
    const { message: defaultMessage, ...defaultOptions } = defaults;
    abstract class TaggedWithDefaultMessage extends BusinessFailureBase<Tag> {
      constructor(options?: BusinessFailureOptions) {
        super(tag, defaultMessage, mergeOptions(defaultOptions, options));
      }
    }
    return TaggedWithDefaultMessage;
  }
  abstract class Tagged extends BusinessFailureBase<Tag> {
    constructor(message: string, options?: BusinessFailureOptions) {
      super(tag, message, defaults ? mergeOptions(defaults, options) : options);
    }
  }
  return Tagged;
}

/**
 * Base class of one operational variant. See `BusinessFailure`.
 *
 * There is no `userMessage` and nothing a consumer reads by name. What an
 * operational failure tells a caller is the same whatever went wrong — try
 * again shortly — because its tag names a provider or a piece of our
 * infrastructure, which is not something the caller asked about.
 */
export function OperationalFailure<const Tag extends string>(
  tag: Tag,
  defaults: OperationalFailureOptions & { readonly message: string },
): OperationalFailureDefaultMessageConstructor<Tag>;
export function OperationalFailure<const Tag extends string>(
  tag: Tag,
  defaults?: OperationalFailureOptions,
): OperationalFailureConstructor<Tag>;
export function OperationalFailure<const Tag extends string>(
  tag: Tag,
  defaults?: OperationalFailureOptions & { readonly message?: string },
):
  | OperationalFailureConstructor<Tag>
  | OperationalFailureDefaultMessageConstructor<Tag> {
  if (defaults?.message !== undefined) {
    const { message: defaultMessage, ...defaultOptions } = defaults;
    abstract class TaggedWithDefaultMessage extends OperationalFailureBase<Tag> {
      constructor(options?: OperationalFailureOptions) {
        super(tag, defaultMessage, mergeOptions(defaultOptions, options));
      }
    }
    return TaggedWithDefaultMessage;
  }
  abstract class Tagged extends OperationalFailureBase<Tag> {
    constructor(message: string, options?: OperationalFailureOptions) {
      super(tag, message, defaults ? mergeOptions(defaults, options) : options);
    }
  }
  return Tagged;
}

export type Failure<Tag extends string = string> =
  BusinessFailure<Tag> | OperationalFailure<Tag>;

export function isFailure(value: unknown): value is Failure {
  return value instanceof FailureBase;
}
