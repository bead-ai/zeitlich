export type Falsy = null | undefined | false | '';

/** A nested array is a sub-list of the item just before it, and is dropped with it. */
export type ListItem = string | Falsy | readonly ListItem[];

export type Scalar = string | number | boolean | null | undefined;

/**
 * Text for a tag. An array is joined with nothing between its items; null,
 * undefined, empty text and `{}` are dropped. A boolean renders as `True` or
 * `False`.
 */
export type Renderable = Scalar | readonly Scalar[];

export type PromptContent<I> = Renderable | ((input: I) => Renderable);

/** Content with a tag is wrapped in it; content without one is rendered as is. */
export type PromptSection<I> =
  PromptContent<I> | { tag: string; content: PromptContent<I> };

/** Renders its sections in order, or null when every one is empty. */
export type Prompt<I> = (input: I) => string | null;

export type CacheTtl = '5m' | '1h';

/** The Bedrock Converse block shape; `ttl` is read by the Anthropic invoker. */
export type PromptBlock =
  | { type: 'text'; text: string }
  | { type: 'cachePoint'; cachePoint: { type: 'default'; ttl?: CacheTtl } };

/** The tag the cached prefix ends after, and optionally how long it lives. */
export type CacheAfter<S extends string> =
  S | (string & {}) | { tag: S | (string & {}); ttl: CacheTtl };

export type InsertedSection<S extends string> = {
  tag: string;
  content: Renderable;
} & ({ after: S; before?: never } | { before: S; after?: never });

export type SectionValues<S extends string> = {
  readonly [K in S]?: Renderable;
} & {
  /** Sections outside the order, each anchored to a tag in it. */
  insert?: readonly InsertedSection<S>[];
};

export interface PromptSections<S extends string> {
  readonly order: readonly S[];
  /** With `cacheAfter`, a cache point ends the prefix after that tag. */
  render(
    values: SectionValues<S> & { cacheAfter: CacheAfter<S> },
  ): PromptBlock[];
  render(values: SectionValues<S> & { cacheAfter?: undefined }): string;
}
