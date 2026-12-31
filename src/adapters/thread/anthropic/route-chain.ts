/**
 * The order Claude's routes are tried in when a thread's first call keeps
 * failing. Dependency-free: activities switch route by it and workflows size
 * their retry policy by it, so the two cannot drift apart.
 */

/** Where a thread's first call goes before any fallback. */
export type AnthropicPrimaryRoute = 'bedrock-mantle' | 'bedrock';

/** Persisted with each thread; renaming one strands the threads fixed to it. */
export const BEDROCK_ROUTE = 'bedrock';
/**
 * Named `fallback` because threads that fell back from Mantle before the
 * Bedrock route existed are persisted under that name, and they must stay on
 * Vertex.
 */
export const VERTEX_ROUTE = 'fallback';

/** Attempts each route gets on a thread's first call before the next takes over. */
const ATTEMPTS_PER_ROUTE = 2;
/** Attempts the last route gets, since nothing comes after it. */
const LAST_ROUTE_ATTEMPTS = 3;

/** Mantle first, then Bedrock Runtime, then Vertex. */
export const MANTLE_FALLBACK_THRESHOLDS = {
  bedrock: ATTEMPTS_PER_ROUTE,
  vertex: 2 * ATTEMPTS_PER_ROUTE,
} as const;

export const RUN_AGENT_WITH_MANTLE_FALLBACK_MAX_ATTEMPTS =
  MANTLE_FALLBACK_THRESHOLDS.vertex + LAST_ROUTE_ATTEMPTS;

/** Bedrock Runtime first, then Vertex. */
export const BEDROCK_FALLBACK_THRESHOLDS = {
  vertex: ATTEMPTS_PER_ROUTE,
} as const;

export const RUN_AGENT_WITH_BEDROCK_FALLBACK_MAX_ATTEMPTS =
  BEDROCK_FALLBACK_THRESHOLDS.vertex + LAST_ROUTE_ATTEMPTS;

/** The retry policy's `maximumAttempts` that reaches every route of a chain. */
export const ANTHROPIC_ROUTE_CHAIN_MAX_ATTEMPTS: Readonly<
  Record<AnthropicPrimaryRoute, number>
> = {
  'bedrock-mantle': RUN_AGENT_WITH_MANTLE_FALLBACK_MAX_ATTEMPTS,
  bedrock: RUN_AGENT_WITH_BEDROCK_FALLBACK_MAX_ATTEMPTS,
};
