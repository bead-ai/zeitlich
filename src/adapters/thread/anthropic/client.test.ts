import {
  ANTHROPIC_PROVIDER_ENV_VAR,
  ANTHROPIC_PROVIDERS,
  type AnthropicClientConfig,
  type AnthropicMessagesClient,
  createAnthropicClient,
  DEFAULT_ANTHROPIC_PROVIDER,
  resolveAnthropicModel,
  resolveAnthropicProvider,
} from './client.ts';
import { createAnthropicTextModel } from './text-model.ts';

import {
  AnthropicBedrock,
  AnthropicBedrockMantle,
} from '@anthropic-ai/bedrock-sdk';
import type Anthropic from '@anthropic-ai/sdk';
import { AnthropicVertex } from '@anthropic-ai/vertex-sdk';
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

const BEDROCK_MODEL = 'global.anthropic.claude-sonnet-4-6';
// An application inference profile is addressed by ARN, so the path segment
// carries both `:` and `/` — the two characters the SDK's path builder treats
// differently.
const BEDROCK_PROFILE_ARN =
  'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123def456';
// The `@` separator is the point of the per-provider spec: it is not derivable
// from the Bedrock id, and it has to survive into the request path unescaped.
const VERTEX_MODEL = 'claude-sonnet-4-6@20260115';
const MANTLE_MODEL = 'anthropic.claude-sonnet-4-6';

describe('resolveAnthropicProvider', () => {
  it('defaults to Bedrock when the variable is unset or blank', () => {
    expect(resolveAnthropicProvider({})).toBe(DEFAULT_ANTHROPIC_PROVIDER);
    expect(resolveAnthropicProvider({ [ANTHROPIC_PROVIDER_ENV_VAR]: '' })).toBe(
      'bedrock',
    );
  });

  it('reads an explicit provider', () => {
    expect(
      resolveAnthropicProvider({ [ANTHROPIC_PROVIDER_ENV_VAR]: 'vertex' }),
    ).toBe('vertex');
    expect(
      resolveAnthropicProvider({ [ANTHROPIC_PROVIDER_ENV_VAR]: 'bedrock' }),
    ).toBe('bedrock');
    expect(
      resolveAnthropicProvider({
        [ANTHROPIC_PROVIDER_ENV_VAR]: 'bedrock-mantle',
      }),
    ).toBe('bedrock-mantle');
  });

  // A typo silently falling back to the default would point production
  // traffic at the wrong vendor.
  it('throws on an unrecognised provider rather than falling back', () => {
    expect(() =>
      resolveAnthropicProvider({ [ANTHROPIC_PROVIDER_ENV_VAR]: 'Vertex' }),
    ).toThrow(
      `Unknown ANTHROPIC_PROVIDER "Vertex". Expected one of: ${ANTHROPIC_PROVIDERS.join(', ')}.`,
    );
  });

  it('reads process.env when no environment is passed', () => {
    vi.stubEnv(ANTHROPIC_PROVIDER_ENV_VAR, 'vertex');
    expect(resolveAnthropicProvider()).toBe('vertex');
    vi.unstubAllEnvs();
  });
});

describe('resolveAnthropicModel', () => {
  it('uses a bare string id verbatim for either provider', () => {
    expect(resolveAnthropicModel(BEDROCK_MODEL, 'bedrock')).toBe(BEDROCK_MODEL);
    expect(resolveAnthropicModel(BEDROCK_MODEL, 'vertex')).toBe(BEDROCK_MODEL);
    expect(resolveAnthropicModel(BEDROCK_MODEL, 'bedrock-mantle')).toBe(
      BEDROCK_MODEL,
    );
  });

  it('picks the active provider entry from a per-provider spec', () => {
    const spec = {
      bedrock: BEDROCK_MODEL,
      'bedrock-mantle': MANTLE_MODEL,
      vertex: VERTEX_MODEL,
    };
    expect(resolveAnthropicModel(spec, 'bedrock')).toBe(BEDROCK_MODEL);
    expect(resolveAnthropicModel(spec, 'bedrock-mantle')).toBe(MANTLE_MODEL);
    expect(resolveAnthropicModel(spec, 'vertex')).toBe(VERTEX_MODEL);
  });

  it('throws naming the missing provider and the configured ones', () => {
    expect(() =>
      resolveAnthropicModel({ bedrock: BEDROCK_MODEL }, 'vertex'),
    ).toThrow(
      /No "vertex" model id configured.*Configured providers: bedrock/s,
    );
    expect(() =>
      resolveAnthropicModel({ bedrock: BEDROCK_MODEL }, 'bedrock-mantle'),
    ).toThrow(
      /No "bedrock-mantle" model id configured.*Configured providers: bedrock/s,
    );
  });

  it('throws on an empty spec', () => {
    expect(() => resolveAnthropicModel({}, 'bedrock')).toThrow(
      /Configured providers: \(none\)/,
    );
  });
});

describe('createAnthropicClient', () => {
  it("builds a client for Anthropic's own API with the given key", () => {
    const client = createAnthropicClient({
      provider: 'anthropic',
      apiKey: 'test-key',
    });

    expect(client.baseURL).toBe('https://api.anthropic.com');
    expect(client).toHaveProperty('apiKey', 'test-key');
  });

  it('builds a Mantle client pointed at the given region', () => {
    const client = createAnthropicClient({
      provider: 'bedrock-mantle',
      awsRegion: 'us-east-1',
    });

    expect(client).toBeInstanceOf(AnthropicBedrockMantle);
    expect((client as AnthropicBedrockMantle).awsRegion).toBe('us-east-1');
    expect(client.baseURL).toBe(
      'https://bedrock-mantle.us-east-1.api.aws/anthropic',
    );
  });

  it('builds a Bedrock client pointed at the given region', () => {
    const client = createAnthropicClient({
      provider: 'bedrock',
      awsRegion: 'us-east-1',
    });

    expect(client).toBeInstanceOf(AnthropicBedrock);
    expect((client as AnthropicBedrock).awsRegion).toBe('us-east-1');
    expect(client.baseURL).toBe(
      'https://bedrock-runtime.us-east-1.amazonaws.com',
    );
  });

  it('builds a Vertex client pointed at a regional endpoint', () => {
    const client = createAnthropicClient({
      provider: 'vertex',
      region: 'us-east5',
      projectId: 'example-project',
      authClient: createStubAuthClient(),
    });

    expect(client).toBeInstanceOf(AnthropicVertex);
    expect((client as AnthropicVertex).region).toBe('us-east5');
    expect((client as AnthropicVertex).projectId).toBe('example-project');
    expect(client.baseURL).toBe(
      'https://us-east5-aiplatform.googleapis.com/v1',
    );
  });

  // `global` is the location our WIF setup uses, and it does not follow the
  // `{region}-aiplatform` host pattern.
  it('builds a Vertex client pointed at the global endpoint', () => {
    const client = createAnthropicClient({
      provider: 'vertex',
      region: 'global',
      projectId: 'example-project',
      authClient: createStubAuthClient(),
    });

    expect(client.baseURL).toBe('https://aiplatform.googleapis.com/v1');
  });

  it('passes the supplied auth client through to Vertex', async () => {
    const { requests, fetch } = createTransportStub();

    const client = createAnthropicClient({
      provider: 'vertex',
      region: 'global',
      projectId: 'example-project',
      authClient: createStubAuthClient(),
      fetch,
    });

    // The SDK stores the auth client behind a private promise, so assert on
    // the observable effect instead: the stub's headers reach the request.
    await streamOnce(client, VERTEX_MODEL);

    expect(requests[0]?.headers.authorization).toBe('Bearer stub-gcp-token');
  });

  it('satisfies the adapter client contract for both providers', () => {
    expectTypeOf<AnthropicBedrock>().toExtend<AnthropicMessagesClient>();
    expectTypeOf<AnthropicBedrockMantle>().toExtend<AnthropicMessagesClient>();
    expectTypeOf<AnthropicVertex>().toExtend<AnthropicMessagesClient>();
  });
});

// These assert on the request each provider SDK actually puts on the wire.
// Both rewrite the canonical `POST /v1/messages` into a provider-specific
// path built from the model id, which is the part a per-provider model spec
// exists to get right.
describe('provider wire shape', () => {
  beforeEach(() => {
    // The Bedrock signer resolves credentials through the AWS provider chain;
    // env credentials keep it off IMDS and off the shared config file.
    vi.stubEnv('AWS_PROFILE', undefined);
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIAEXAMPLE');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret');
    vi.stubEnv('AWS_SESSION_TOKEN', undefined);
    return () => vi.unstubAllEnvs();
  });

  it('addresses a Bedrock inference profile on the streaming endpoint', async () => {
    const { requests, fetch } = createTransportStub();
    const client = createAnthropicClient({
      provider: 'bedrock',
      awsRegion: 'us-east-1',
      fetch,
    });

    await streamOnce(client, BEDROCK_MODEL);

    const request = requests[0];
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe(
      `https://bedrock-runtime.us-east-1.amazonaws.com/model/${BEDROCK_MODEL}/invoke-with-response-stream`,
    );
    // Bedrock takes the model and the streaming flag from the path, not the body.
    // The provider SDK copies the Messages API version header into the body.
    expect(request?.body).not.toHaveProperty('model');
    expect(request?.body).not.toHaveProperty('stream');
    expect(request?.body?.anthropic_version).toBe('2026-10-21');
    expect(request?.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/\d{8}\/us-east-1\/bedrock\/aws4_request/,
    );
  });

  it('sends the API version it is given on Bedrock', async () => {
    const { requests, fetch } = createTransportStub();
    const client = createAnthropicClient({
      provider: 'bedrock',
      awsRegion: 'us-east-1',
      apiVersion: 'bedrock-2023-05-31',
      fetch,
    });

    await streamOnce(client, BEDROCK_MODEL);

    expect(requests[0]?.body?.anthropic_version).toBe('bedrock-2023-05-31');
  });

  it('addresses a Bedrock application inference profile by ARN', async () => {
    const { requests, fetch } = createTransportStub();
    const client = createAnthropicClient({
      provider: 'bedrock',
      awsRegion: 'us-east-1',
      fetch,
    });

    await streamOnce(client, BEDROCK_PROFILE_ARN);

    // The ARN's colons stay literal and only its slash is escaped, which is
    // what Bedrock expects for a non-greedy model-id path segment.
    expect(requests[0]?.url).toBe(
      'https://bedrock-runtime.us-east-1.amazonaws.com/model/arn:aws:bedrock:us-east-1:123456789012:application-inference-profile%2Fabc123def456/invoke-with-response-stream',
    );
  });

  it('signs with the credentials the supplied resolver returns', async () => {
    const { requests, fetch } = createTransportStub();
    const client = createAnthropicClient({
      provider: 'bedrock',
      awsRegion: 'us-east-1',
      providerChainResolver: () =>
        Promise.resolve(async () => ({
          accessKeyId: 'AKIAASSUMEDROLE',
          secretAccessKey: 'assumed-secret',
        })),
      fetch,
    });

    await streamOnce(client, BEDROCK_PROFILE_ARN);

    // Not the AKIAEXAMPLE the ambient environment credentials would give.
    expect(requests[0]?.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAASSUMEDROLE\/\d{8}\/us-east-1\/bedrock\/aws4_request/,
    );
  });

  it('addresses a Mantle model on the Anthropic Messages endpoint', async () => {
    const { requests, fetch } = createTransportStub();
    const client = createAnthropicClient({
      provider: 'bedrock-mantle',
      awsRegion: 'us-east-1',
      fetch,
    });

    await streamOnce(client, MANTLE_MODEL);

    const request = requests[0];
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe(
      'https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages',
    );
    expect(request?.body).toMatchObject({
      model: MANTLE_MODEL,
      stream: true,
    });
    expect(request?.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/\d{8}\/us-east-1\/bedrock-mantle\/aws4_request/,
    );
    expect(request?.headers).not.toHaveProperty('anthropic-workspace-id');
  });

  // Without the header Mantle bills and retains under the account's `default`
  // project, whose retention follows the account rather than the project's.
  it('names the Mantle project as a signed workspace header', async () => {
    const { requests, fetch } = createTransportStub();
    const client = createAnthropicClient({
      provider: 'bedrock-mantle',
      awsRegion: 'us-east-1',
      workspaceId: 'proj_abc123',
      fetch,
    });

    await streamOnce(client, MANTLE_MODEL);

    const headers = requests[0]?.headers;
    expect(headers?.['anthropic-workspace-id']).toBe('proj_abc123');
    expect(headers?.authorization).toMatch(
      /SignedHeaders=[^,]*anthropic-workspace-id/,
    );
  });

  it('addresses a Vertex publisher model on the streaming endpoint', async () => {
    const { requests, fetch } = createTransportStub();
    const client = createAnthropicClient({
      provider: 'vertex',
      region: 'global',
      projectId: 'example-project',
      authClient: createStubAuthClient(),
      fetch,
    });

    await streamOnce(client, VERTEX_MODEL);

    const request = requests[0];
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe(
      `https://aiplatform.googleapis.com/v1/projects/example-project/locations/global/publishers/anthropic/models/${VERTEX_MODEL}:streamRawPredict`,
    );
    // Vertex takes the model from the path but keeps `stream` in the body.
    expect(request?.body).not.toHaveProperty('model');
    expect(request?.body?.stream).toBe(true);
    expect(request?.body?.anthropic_version).toBe('2026-10-21');
  });
});

interface CapturedRequest {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

/**
 * Transport that records the request and replays a fixed assistant turn, so a
 * real streaming call completes without leaving the process.
 */
function createTransportStub(): {
  requests: CapturedRequest[];
  fetch: NonNullable<AnthropicClientConfig['fetch']>;
} {
  const requests: CapturedRequest[] = [];

  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(input),
      method: init?.method?.toUpperCase(),
      headers: Object.fromEntries(headers.entries()),
      body:
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined,
    });
    return new Response(ASSISTANT_TURN_SSE, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };

  return { requests, fetch };
}

async function streamOnce(
  client: AnthropicMessagesClient,
  model: string,
): Promise<Anthropic.Messages.Message> {
  const stream = client.messages.stream({
    model,
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hello' }],
  });
  return stream.finalMessage();
}

/** Minimal `AuthClient` stand-in — the SDK only calls `getRequestHeaders`. */
function createStubAuthClient() {
  return {
    projectId: 'example-project',
    getRequestHeaders: async () =>
      new Headers({ authorization: 'Bearer stub-gcp-token' }),
  } as never;
}

const ASSISTANT_TURN_SSE = [
  `event: message_start\ndata: ${JSON.stringify({
    type: 'message_start',
    message: {
      id: 'msg-wire',
      type: 'message',
      role: 'assistant',
      model: 'claude-test',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 0 },
    },
  })}`,
  `event: content_block_start\ndata: ${JSON.stringify({
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  })}`,
  `event: content_block_delta\ndata: ${JSON.stringify({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'ok' },
  })}`,
  `event: content_block_stop\ndata: ${JSON.stringify({
    type: 'content_block_stop',
    index: 0,
  })}`,
  `event: message_delta\ndata: ${JSON.stringify({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 1 },
  })}`,
  `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}`,
  '',
].join('\n\n');

describe('createAnthropicTextModel', () => {
  function createMockClient(content: Anthropic.Messages.ContentBlock[]) {
    const finalMessage: Anthropic.Messages.Message = {
      id: 'msg',
      type: 'message',
      role: 'assistant',
      container: null,
      diagnostics: null,
      model: 'claude-served',
      content,
      stop_details: null,
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        cache_creation: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        inference_geo: null,
        input_tokens: 12,
        output_tokens: 3,
        server_tool_use: null,
        service_tier: null,
        output_tokens_details: null,
        speed: null,
      },
    };
    const stream = {
      async *[Symbol.asyncIterator]() {
        // No stream events: the response comes from `finalMessage`.
      },
      finalMessage: vi.fn().mockResolvedValue(finalMessage),
    };
    return {
      client: { messages: { stream: vi.fn().mockReturnValue(stream) } },
      stream,
    };
  }

  it('sends one user message with the system prompt and joins the text blocks', async () => {
    const { client } = createMockClient([
      { type: 'text', text: 'Hello ', citations: null },
      { type: 'text', text: 'world', citations: null },
    ]);
    const model = createAnthropicTextModel({
      client: client,
      model: { bedrock: 'claude-b', vertex: 'claude-v' },
      provider: 'vertex',
      maxTokens: 100,
    });

    const response = await model.complete({
      system: 'Be brief.',
      prompt: 'Say hello.',
    });

    expect(response).toEqual({
      text: 'Hello world',
      model: 'vertex:claude-served',
      usage: expect.objectContaining({ inputTokens: 12, outputTokens: 3 }),
    });
    expect(client.messages.stream).toHaveBeenCalledWith(
      {
        model: 'claude-v',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'Say hello.' }],
        system: 'Be brief.',
        stream: true,
      },
      {},
    );
  });

  it('lets a request raise the token cap and pass a signal', async () => {
    const { client } = createMockClient([
      { type: 'text', text: 'ok', citations: null },
    ]);
    const model = createAnthropicTextModel({
      client: client,
      model: 'claude-b',
    });
    const controller = new AbortController();
    await model.complete({
      prompt: 'p',
      maxTokens: 9_000,
      signal: controller.signal,
    });
    expect(client.messages.stream).toHaveBeenCalledWith(
      expect.objectContaining({ max_tokens: 9_000, model: 'claude-b' }),
      { signal: controller.signal },
    );
  });

  it('throws the classified failure when the provider throws', async () => {
    const { client } = createMockClient([]);
    const thrown = Object.assign(new Error('rate limited'), { status: 429 });
    client.messages.stream.mockImplementation(() => {
      throw thrown;
    });
    const model = createAnthropicTextModel({
      client: client,
      model: 'claude-b',
    });
    await expect(model.complete({ prompt: 'p' })).rejects.toMatchObject({
      kind: expect.any(String),
    });
  });
});
