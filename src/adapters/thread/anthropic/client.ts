/**
 * Provider selection for the Anthropic adapter.
 *
 * Claude is reachable over Bedrock Runtime, Bedrock Mantle, or Vertex, each
 * with its own SDK subclass of `BaseAnthropic`, credential mechanism, and
 * model-id namespace. This module builds the client from one config and
 * resolves the model id for whichever route is active.
 */

import type { ClientOptions as BedrockClientOptions } from '@anthropic-ai/bedrock-sdk';
import {
  AnthropicBedrock,
  AnthropicBedrockMantle,
} from '@anthropic-ai/bedrock-sdk';
import Anthropic from '@anthropic-ai/sdk';
import type { ClientOptions as VertexClientOptions } from '@anthropic-ai/vertex-sdk';
import { AnthropicVertex } from '@anthropic-ai/vertex-sdk';

export const ANTHROPIC_PROVIDERS = [
  'anthropic',
  'bedrock',
  'bedrock-mantle',
  'vertex',
] as const;

/** Route Claude is invoked through: Anthropic's own API, or a cloud's. */
export type AnthropicProvider = (typeof ANTHROPIC_PROVIDERS)[number];

/** Route used when nothing selects one explicitly. */
export const DEFAULT_ANTHROPIC_PROVIDER =
  'bedrock' as const satisfies AnthropicProvider;

/** Environment variable {@link resolveAnthropicProvider} reads. */
export const ANTHROPIC_PROVIDER_ENV_VAR = 'ANTHROPIC_PROVIDER';

/**
 * The slice of an Anthropic client the adapter actually uses.
 *
 * `Anthropic` itself cannot be the contract: both managed subclasses drop
 * resources the direct-API class declares (Vertex omits `messages.batches`,
 * Bedrock omits `messages.batches` and `messages.countTokens`), so neither
 * is assignable to it.
 */
export interface AnthropicMessagesClient {
  messages: Pick<Anthropic['messages'], 'stream'>;
  /** Needed only by an invoker configured with `contextManagement`. */
  beta?: { messages: Pick<Anthropic['beta']['messages'], 'stream'> };
}

/**
 * `fetch` implementation override, shared by both provider SDKs. Useful for
 * routing calls through a proxy, and for asserting the wire shape a provider
 * produces without a network round trip.
 */
type FetchOverride = VertexClientOptions['fetch'];

export interface AnthropicBedrockClientConfig {
  /**
   * Region whose Bedrock runtime endpoint is called. Falls back to the
   * SDK's own `AWS_REGION` lookup when omitted. Cross-region inference
   * profiles (`global.anthropic.*`) are servable from any region.
   */
  awsRegion?: string;
  /**
   * Resolver for the AWS credentials requests are signed with. Pass one to sign
   * as a role other than this workload's own — invoking another account's
   * Bedrock quota, for instance. Omit for the SDK's own credential chain.
   */
  providerChainResolver?: NonNullable<
    BedrockClientOptions['providerChainResolver']
  >;
  apiVersion?: string;
  fetch?: FetchOverride;
}

export interface AnthropicBedrockMantleClientConfig
  extends AnthropicBedrockClientConfig {
  /**
   * Bedrock Mantle project id (`proj_...`) requests are made under, sent as
   * `anthropic-workspace-id`. Omitted, Mantle attributes them to the account's
   * `default` project, whose data retention always follows the account.
   */
  workspaceId?: string;
}

export interface AnthropicVertexClientConfig {
  /** Vertex AI location, e.g. `us-east5`, or `global` for the global endpoint. */
  region: string;
  /** GCP project that owns the Vertex AI quota. */
  projectId: string;
  /**
   * Pre-built `google-auth-library` client. Pass the same workload-identity
   * -federation client used for Gemini so a single AWS→GCP credential
   * exchange serves both. Omit to fall back to Google's default
   * application-credentials flow.
   */
  authClient?: NonNullable<VertexClientOptions['authClient']>;
  fetch?: FetchOverride;
}

export interface AnthropicApiClientConfig {
  /** Falls back to the SDK's own `ANTHROPIC_API_KEY` lookup when omitted. */
  apiKey?: string;
  baseURL?: string;
  fetch?: FetchOverride;
}

export type AnthropicClientConfig =
  | ({ provider: 'anthropic' } & AnthropicApiClientConfig)
  | ({ provider: 'bedrock' } & AnthropicBedrockClientConfig)
  | ({ provider: 'bedrock-mantle' } & AnthropicBedrockMantleClientConfig)
  | ({ provider: 'vertex' } & AnthropicVertexClientConfig);

/**
 * Reads the active provider from the environment.
 *
 * @throws if the variable is set to anything other than a known provider —
 *   a typo silently falling back to the default would route production
 *   traffic at the wrong vendor.
 */
export function resolveAnthropicProvider(
  env: Record<string, string | undefined> = process.env,
): AnthropicProvider {
  const raw = env[ANTHROPIC_PROVIDER_ENV_VAR];
  if (raw === undefined || raw === '') return DEFAULT_ANTHROPIC_PROVIDER;

  const provider = ANTHROPIC_PROVIDERS.find((candidate) => candidate === raw);
  if (!provider) {
    throw new Error(
      `Unknown ${ANTHROPIC_PROVIDER_ENV_VAR} "${raw}". Expected one of: ${ANTHROPIC_PROVIDERS.join(', ')}.`,
    );
  }
  return provider;
}

/**
 * Builds the Anthropic client for a route.
 *
 * Only Anthropic's own API takes a key: Bedrock signs with the ambient AWS
 * credential chain, and Vertex authenticates with Google credentials.
 *
 * @example
 * ```typescript
 * const client = createAnthropicClient({
 *   provider: 'vertex',
 *   region: 'global',
 *   projectId: 'my-gcp-project',
 *   authClient,
 * });
 * ```
 */
export function createAnthropicClient(
  config: AnthropicClientConfig,
): Anthropic | AnthropicBedrock | AnthropicBedrockMantle | AnthropicVertex {
  switch (config.provider) {
    case 'anthropic':
      return new Anthropic({
        ...(config.apiKey !== undefined && { apiKey: config.apiKey }),
        ...(config.baseURL !== undefined && { baseURL: config.baseURL }),
        ...(config.fetch !== undefined && { fetch: config.fetch }),
      });
    case 'bedrock-mantle':
      return new AnthropicBedrockMantle({
        ...(config.awsRegion !== undefined && { awsRegion: config.awsRegion }),
        ...(config.providerChainResolver !== undefined && {
          providerChainResolver: config.providerChainResolver,
        }),
        ...(config.workspaceId !== undefined && {
          defaultHeaders: { 'anthropic-workspace-id': config.workspaceId },
        }),
        ...(config.fetch !== undefined && { fetch: config.fetch }),
      });
    case 'bedrock':
      // Inline literal rather than a pre-typed local: the constructor is
      // overloaded on static-credential presence, and only a literal narrows
      // to the "resolve from the credential chain" overload.
      return new AnthropicBedrock({
        ...(config.awsRegion !== undefined && { awsRegion: config.awsRegion }),
        ...(config.providerChainResolver !== undefined && {
          providerChainResolver: config.providerChainResolver,
        }),
        ...(config.apiVersion !== undefined && {
          defaultHeaders: { 'anthropic-version': config.apiVersion },
        }),
        ...(config.fetch !== undefined && { fetch: config.fetch }),
      });
    case 'vertex': {
      const options: VertexClientOptions = {
        region: config.region,
        projectId: config.projectId,
        ...(config.authClient !== undefined && {
          authClient: config.authClient,
        }),
        ...(config.fetch !== undefined && { fetch: config.fetch }),
      };
      return new AnthropicVertex(options);
    }
  }
}

/**
 * Model id, either verbatim or per provider.
 *
 * The routes do not share a model namespace and one id is not derivable
 * from another — Bedrock Runtime addresses inference profiles
 * (`global.anthropic.claude-sonnet-4-6`), Bedrock Mantle addresses the
 * Messages-API ids (`anthropic.claude-sonnet-4-6`), and Vertex addresses
 * publisher models (`claude-sonnet-4-6@20260115`) — so a switchable
 * deployment has to state each route it might run on.
 */
export type AnthropicModelSpec =
  string | Partial<Record<AnthropicProvider, string>>;

/**
 * Picks the model id for the active provider.
 *
 * @throws if a per-provider spec has no entry for `provider`, so a
 *   half-configured model surfaces here rather than as an opaque 404 from
 *   the provider on the first invocation.
 */
export function resolveAnthropicModel(
  spec: AnthropicModelSpec,
  provider: AnthropicProvider,
): string {
  if (typeof spec === 'string') return spec;

  const model = spec[provider];
  if (!model) {
    const configured = Object.keys(spec);
    throw new Error(
      `No "${provider}" model id configured for the Anthropic adapter. ` +
        `Configured providers: ${configured.length > 0 ? configured.join(', ') : '(none)'}.`,
    );
  }
  return model;
}
