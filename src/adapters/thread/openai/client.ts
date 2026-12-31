/**
 * Provider selection for the OpenAI adapter.
 *
 * GPT is reachable over OpenAI's own API (`openai`) and two AWS surfaces. All
 * speak the OpenAI Responses API, the AWS ones under an `/openai/v1` base path: Bedrock Mantle
 * (`bedrock-mantle`, us-west-2 only) and Bedrock Runtime (`bedrock`, which
 * addresses cross-region inference profiles). Each has its own IAM service
 * name and model-id namespace, so this module builds the client from one
 * config and resolves the model id for whichever route is active.
 */

import { Sha256 } from '@aws-crypto/sha256-js';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import type {
  AwsCredentialIdentity,
  HttpRequest as IHttpRequest,
  Provider,
} from '@aws-sdk/types';
import { SignatureV4 } from '@smithy/signature-v4';
import OpenAI from 'openai';

export const OPENAI_PROVIDERS = [
  'openai',
  'bedrock',
  'bedrock-mantle',
] as const;

/** Route GPT is invoked through: OpenAI's own API, or a cloud's. */
export type OpenAiProvider = (typeof OPENAI_PROVIDERS)[number];

/** The routes that sign with AWS credentials instead of taking an API key. */
type AwsProvider = Exclude<OpenAiProvider, 'openai'>;

/** Route used when nothing selects one explicitly. */
export const DEFAULT_OPENAI_PROVIDER =
  'bedrock-mantle' as const satisfies OpenAiProvider;

/** Environment variable {@link resolveOpenAiProvider} reads. */
export const OPENAI_PROVIDER_ENV_VAR = 'OPENAI_PROVIDER';

/**
 * Mantle serves one region only, so its region is not the workload's. Naming
 * it here keeps a worker deployed elsewhere from signing for its own region
 * and getting a signature mismatch rather than a useful error.
 */
export const MANTLE_REGION = 'us-west-2';

/**
 * The slice of an OpenAI client the adapter actually uses.
 *
 * Narrowed to the Responses API on purpose: Chat Completions is also served on
 * these routes, but only Responses supports prompt caching on Mantle, and an
 * agent thread is the case that caching exists for.
 */
export interface OpenAiResponsesClient {
  responses: Pick<OpenAI['responses'], 'create'>;
}

/** IAM service the request is signed for, which is not the provider's own name. */
function signingService(provider: AwsProvider): string {
  return provider === 'bedrock-mantle' ? 'bedrock-mantle' : 'bedrock';
}

function baseUrl(provider: AwsProvider, awsRegion: string): string {
  return provider === 'bedrock-mantle'
    ? `https://bedrock-mantle.${MANTLE_REGION}.api.aws/openai/v1`
    : `https://bedrock-runtime.${awsRegion}.amazonaws.com/openai/v1`;
}

/**
 * `fetch` that SigV4-signs each request before sending it.
 *
 * The OpenAI SDK only knows how to send a bearer token, and neither AWS route
 * takes an API key in a deployed environment — both authorize the ambient
 * credentials the same way the Bedrock SDKs do. Signing in the transport is
 * what lets the stock SDK address them: the request is built by the SDK,
 * signed here, and sent unchanged otherwise.
 *
 * The SDK still wraps a non-2xx in an `APIError` carrying `status` and the
 * error body, which is what `classifyOpenAiThrow` classifies from.
 */
function createSigningFetch(
  provider: AwsProvider,
  awsRegion: string,
  credentials: Provider<AwsCredentialIdentity>,
): typeof fetch {
  const region = provider === 'bedrock-mantle' ? MANTLE_REGION : awsRegion;
  const signer = new SignatureV4({
    service: signingService(provider),
    region,
    credentials,
    sha256: Sha256,
  });

  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = request.method === 'GET' ? undefined : await request.text();

    // `host` is signed, and a header the runtime sets itself would be signed
    // under a value the server never sees. Everything else is carried over.
    const headers: Record<string, string> = { host: url.hostname };
    request.headers.forEach((value, key) => {
      if (key.toLowerCase() === 'host') return;
      headers[key] = value;
    });

    const unsigned: IHttpRequest = {
      method: request.method,
      protocol: url.protocol,
      hostname: url.hostname,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers,
      ...(body !== undefined && body !== '' && { body }),
    };

    const signed = await signer.sign(unsigned);

    return fetch(url, {
      method: signed.method,
      headers: signed.headers,
      ...(body !== undefined && body !== '' && { body }),
      ...(request.signal && { signal: request.signal }),
    });
  };
}

export interface OpenAiApiClientConfig {
  provider: 'openai';
  /** Falls back to the SDK's own `OPENAI_API_KEY` lookup when omitted. */
  apiKey?: string;
  baseURL?: string;
  fetch?: typeof fetch;
  /** Per-request timeout in ms, passed to the SDK. */
  timeout?: number;
  maxRetries?: number;
}

export interface OpenAiAwsClientConfig {
  provider: AwsProvider;
  /**
   * Region whose Bedrock Runtime endpoint is called. Ignored on
   * `bedrock-mantle`, which is served from {@link MANTLE_REGION} alone.
   */
  awsRegion: string;
  /**
   * Bedrock Mantle project id (`proj_...`) requests are made under, sent as
   * `OpenAI-Project`. Omitted, Mantle attributes them to the account's
   * `default` project, whose data retention always follows the account.
   * Ignored on `bedrock`, which has no projects.
   */
  project?: string;
  /**
   * Resolver for the AWS credentials requests are signed with. Pass one to
   * sign as a role other than this workload's own. Omit for the SDK's own
   * credential chain.
   */
  credentials?: Provider<AwsCredentialIdentity>;
  /**
   * `fetch` override, for routing through a proxy and for asserting the wire
   * shape a route produces without a network round trip. Replaces the signing
   * transport outright, so a test that passes one signs nothing.
   */
  fetch?: typeof fetch;
  /** Per-request timeout in ms, passed to the SDK. */
  timeout?: number;
  maxRetries?: number;
}

export type OpenAiClientConfig = OpenAiApiClientConfig | OpenAiAwsClientConfig;

/**
 * Builds the OpenAI client for a route.
 *
 * Only OpenAI's own API takes a key: the AWS routes sign with the ambient AWS
 * credential chain. The SDK still requires `apiKey` to be set, so there it is
 * given a placeholder that the signing transport strips.
 *
 * @example
 * ```typescript
 * const client = createOpenAiClient({
 *   provider: 'bedrock-mantle',
 *   awsRegion: 'us-east-1',
 * });
 * ```
 */
export function createOpenAiClient(config: OpenAiClientConfig): OpenAI {
  if (config.provider === 'openai') {
    return new OpenAI({
      ...(config.apiKey !== undefined && { apiKey: config.apiKey }),
      ...(config.baseURL !== undefined && { baseURL: config.baseURL }),
      ...(config.fetch !== undefined && { fetch: config.fetch }),
      ...(config.timeout !== undefined && { timeout: config.timeout }),
      ...(config.maxRetries !== undefined && { maxRetries: config.maxRetries }),
    });
  }
  const { provider, awsRegion } = config;
  const transport =
    config.fetch ??
    createSigningFetch(
      provider,
      awsRegion,
      config.credentials ?? fromNodeProviderChain(),
    );

  return new OpenAI({
    baseURL: baseUrl(provider, awsRegion),
    // Never sent: the signing transport drops the Authorization header the SDK
    // builds from it and signs the request instead. The SDK refuses to
    // construct without one.
    apiKey: 'sigv4',
    // `null` rather than omitted, or the SDK falls back to OPENAI_PROJECT_ID.
    project: provider === 'bedrock-mantle' ? (config.project ?? null) : null,
    fetch: transport,
    ...(config.timeout !== undefined && { timeout: config.timeout }),
    ...(config.maxRetries !== undefined && { maxRetries: config.maxRetries }),
  });
}

/**
 * Reads the active provider from the environment.
 *
 * @throws if the variable is set to anything other than a known provider — a
 *   typo silently falling back to the default would route production traffic
 *   at the wrong surface.
 */
export function resolveOpenAiProvider(
  env: Record<string, string | undefined> = process.env,
): OpenAiProvider {
  const raw = env[OPENAI_PROVIDER_ENV_VAR];
  if (raw === undefined || raw === '') return DEFAULT_OPENAI_PROVIDER;

  const provider = OPENAI_PROVIDERS.find((candidate) => candidate === raw);
  if (!provider) {
    throw new Error(
      `Unknown ${OPENAI_PROVIDER_ENV_VAR} "${raw}". Expected one of: ${OPENAI_PROVIDERS.join(', ')}.`,
    );
  }
  return provider;
}

/**
 * Model id, either verbatim or per provider.
 *
 * The routes do not share a model namespace and one id is not derivable from
 * another — Mantle addresses the bare model id (`openai.gpt-6-astra`) while
 * Bedrock Runtime addresses a cross-region inference profile
 * (`global.openai.gpt-6-astra`), and the bare id is not servable there at all
 * — so a switchable deployment has to state each route it might run on.
 */
export type OpenAiModelSpec = string | Partial<Record<OpenAiProvider, string>>;

/**
 * Picks the model id for the active provider.
 *
 * @throws if a per-provider spec has no entry for `provider`, so a
 *   half-configured model surfaces here rather than as an opaque 404 from the
 *   route on the first invocation.
 */
export function resolveOpenAiModel(
  spec: OpenAiModelSpec,
  provider: OpenAiProvider,
): string {
  if (typeof spec === 'string') return spec;

  const model = spec[provider];
  if (!model) {
    const configured = Object.keys(spec);
    throw new Error(
      `No "${provider}" model id configured for the OpenAI adapter. ` +
        `Configured providers: ${configured.length > 0 ? configured.join(', ') : '(none)'}.`,
    );
  }
  return model;
}
