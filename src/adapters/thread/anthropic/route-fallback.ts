import { createFallbackModelInvoker } from '../../../lib/model/fallback.ts';
import type { SidecarInvoker } from '../../../lib/model/sidecar.ts';
import type { ModelInvoker } from '../../../lib/model/types.ts';
import type {
  AnthropicMessagesClient,
  AnthropicModelSpec,
  AnthropicProvider,
} from './client.ts';
import {
  type AnthropicModelInvokerConfig,
  createAnthropicModelInvoker,
} from './model-invoker.ts';
import {
  type AnthropicPrimaryRoute,
  BEDROCK_FALLBACK_THRESHOLDS,
  BEDROCK_ROUTE,
  MANTLE_FALLBACK_THRESHOLDS,
  VERTEX_ROUTE,
} from './route-chain.ts';
import {
  type AnthropicSidecarInvokerConfig,
  createAnthropicSidecarInvoker,
} from './sidecar.ts';

import type Anthropic from '@anthropic-ai/sdk';

/** A client and the model id namespace it speaks, for one route. */
export interface AnthropicRoute {
  readonly client: AnthropicMessagesClient;
  readonly model: AnthropicModelSpec;
  readonly provider: AnthropicProvider;
}

/** Picks the client for `provider`, or for the deployment's own route when unset. */
export type AnthropicRouteResolver = (
  model: AnthropicModelSpec,
  provider?: AnthropicProvider,
) => AnthropicRoute;

type InvokerSettings = Omit<
  AnthropicModelInvokerConfig,
  'client' | 'model' | 'provider'
>;

/**
 * Built per call, because resolving a route can throw: Vertex where the GCP
 * credential is a placeholder (local dev, e2e), Bedrock for a model the
 * route has no inference profile for. At construction either would stop the
 * worker from starting.
 */
function invokerOn(
  route: AnthropicRouteResolver,
  model: AnthropicModelSpec,
  provider: AnthropicProvider,
  settings: InvokerSettings,
): ModelInvoker<Anthropic.Messages.Message> {
  return (config) =>
    createAnthropicModelInvoker({ ...settings, ...route(model, provider) })(
      config,
    );
}

export interface AnthropicFallbackInvokerConfig extends InvokerSettings {
  route: AnthropicRouteResolver;
  model: AnthropicModelSpec;
  /**
   * Where a thread's first call goes. The activity's retry policy must allow
   * `ANTHROPIC_ROUTE_CHAIN_MAX_ATTEMPTS[primaryRoute]` attempts, or it gives
   * up before every route is tried.
   */
  primaryRoute: AnthropicPrimaryRoute;
}

/**
 * Moves a thread to the next route when its first call keeps failing: Mantle
 * falls back to Bedrock Runtime, then Vertex; Bedrock Runtime to Vertex. A
 * thread stays on the route that served its first call, so its prompt cache
 * is never split.
 */
export function createAnthropicFallbackInvoker({
  route,
  model,
  primaryRoute,
  ...settings
}: AnthropicFallbackInvokerConfig): ModelInvoker<Anthropic.Messages.Message> {
  if (primaryRoute === 'bedrock-mantle') {
    return createFallbackModelInvoker({
      primary: invokerOn(route, model, 'bedrock-mantle', settings),
      fallbacks: [
        {
          route: BEDROCK_ROUTE,
          invoker: invokerOn(route, model, 'bedrock', settings),
          afterAttempts: MANTLE_FALLBACK_THRESHOLDS.bedrock,
        },
        {
          route: VERTEX_ROUTE,
          invoker: invokerOn(route, model, 'vertex', settings),
          afterAttempts: MANTLE_FALLBACK_THRESHOLDS.vertex,
        },
      ],
    });
  }
  const invoke = createFallbackModelInvoker({
    primary: invokerOn(route, model, 'bedrock', settings),
    fallbacks: [
      {
        route: VERTEX_ROUTE,
        invoker: invokerOn(route, model, 'vertex', settings),
        afterAttempts: BEDROCK_FALLBACK_THRESHOLDS.vertex,
      },
    ],
  });
  // A fork may start from any thread the caller names, including one the
  // Mantle chain fixed to Bedrock, which this chain serves as its primary.
  return (config) =>
    invoke(
      config.modelRoute === BEDROCK_ROUTE
        ? { ...config, modelRoute: 'primary' }
        : config,
    );
}

export interface AnthropicRoutedSidecarInvokerConfig extends Omit<
  AnthropicSidecarInvokerConfig,
  'client' | 'model' | 'provider'
> {
  route: AnthropicRouteResolver;
  model: AnthropicModelSpec;
}

/** On the deployment's own route, built per call as {@link invokerOn} is. */
export function createAnthropicRoutedSidecarInvoker({
  route,
  model,
  ...settings
}: AnthropicRoutedSidecarInvokerConfig): SidecarInvoker {
  return (request) =>
    createAnthropicSidecarInvoker({ ...settings, ...route(model) })(request);
}
