import type { RouterContext } from '../../lib/tool-router/types.ts';
import { createMcpClientOps, renderMcpContent } from './client.ts';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { MockActivityEnvironment } from '@temporalio/testing';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { z } from 'zod';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const TOKEN = 'test-token';
const context = {
  threadId: 't',
  toolCallId: 'c',
  toolName: 'x',
} as RouterContext;

/** The `_meta.idempotencyKey` each `record` call arrived with, in order. */
const seenKeys: unknown[] = [];

/** A stateless MCP server, behind a bearer check. */
function buildServer(): McpServer {
  const server = new McpServer({ name: 'test', version: '1.0.0' });
  server.registerTool(
    'record',
    { description: 'Notes the idempotency key it was sent.', inputSchema: {} },
    async (_args, extra) => {
      seenKeys.push(extra._meta?.idempotencyKey);
      return { content: [{ type: 'text', text: 'recorded' }] };
    },
  );
  server.registerTool(
    'echo',
    {
      description: 'Echoes its input.',
      inputSchema: { text: z.string() },
    },
    async ({ text }) => ({
      content: [{ type: 'text', text: `echo: ${text}` }],
    }),
  );
  server.registerTool(
    'refuse',
    { description: 'Always fails.', inputSchema: {} },
    async () => ({
      content: [{ type: 'text', text: 'nope' }],
      isError: true,
    }),
  );
  return server;
}

describe('createMcpClientOps against a real server', () => {
  let http: Server;
  let url: string;
  const seenHeaders: (string | undefined)[] = [];

  beforeAll(async () => {
    http = createServer(async (req, res) => {
      seenHeaders.push(req.headers.authorization);
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401).end();
        return;
      }
      // Stateless: no server stream to open (GET), no session to end (DELETE).
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.method === 'tools/call' && body.params?.name === 'forbidden') {
        res.writeHead(403).end();
        return;
      }
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await buildServer().connect(transport);
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });

  const ops = (token = TOKEN) =>
    createMcpClientOps({
      connect: () => ({ url, headers: { authorization: `Bearer ${token}` } }),
    });

  it('lists the server tools with their JSON schemas', async () => {
    const tools = await ops().listTools({ connection: {} });

    expect(tools.map((tool) => tool.name)).toEqual([
      'record',
      'echo',
      'refuse',
    ]);
    expect(tools[1]?.inputSchema).toMatchObject({
      type: 'object',
      properties: { text: { type: 'string' } },
    });
    expect(seenHeaders[seenHeaders.length - 1]).toBe(`Bearer ${TOKEN}`);
  });

  it('hands a 403 on one tool call back to the model as a tool error', async () => {
    const result = await ops().callTool(
      { tool: 'forbidden', arguments: {}, connection: {} },
      context,
    );

    expect(result).toEqual({
      toolResponse: 'Error: the server refused this call (HTTP 403).',
      data: { tool: 'forbidden', isError: true },
    });
  });

  it('sends every request through the fetch the connection names', async () => {
    const seen: string[] = [];
    const tools = await createMcpClientOps({
      connect: () => ({
        url,
        headers: { authorization: `Bearer ${TOKEN}` },
        fetch: (input, init) => {
          seen.push(String(input));
          return fetch(input, init);
        },
      }),
    }).listTools({ connection: {} });

    expect(tools.length).toBeGreaterThan(0);
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set([url]));
  });

  it('returns a tool result as text', async () => {
    const result = await ops().callTool(
      { tool: 'echo', arguments: { text: 'hi' }, connection: {} },
      context,
    );

    expect(result).toEqual({
      toolResponse: 'echo: hi',
      data: { tool: 'echo', isError: false },
    });
  });

  it('shows onResult the whole result the server returned', async () => {
    const onResult = vi.fn(async () => undefined);
    const args = { tool: 'echo', arguments: { text: 'hi' }, connection: {} };

    await createMcpClientOps({
      connect: () => ({ url, headers: { authorization: `Bearer ${TOKEN}` } }),
      onResult,
    }).callTool(args, context);

    expect(onResult).toHaveBeenCalledWith({
      args,
      context,
      result: { content: [{ type: 'text', text: 'echo: hi' }] },
    });
  });

  it('hands a failed call to the model rather than throwing', async () => {
    const refused = await ops().callTool(
      { tool: 'refuse', arguments: {}, connection: {} },
      context,
    );
    const unknown = await ops().callTool(
      { tool: 'missing', arguments: {}, connection: {} },
      context,
    );

    expect(refused.data.isError).toBe(true);
    expect(refused.toolResponse).toBe('nope');
    expect(unknown.data.isError).toBe(true);
  });

  describe('idempotency key', () => {
    const record = (toolCallId: string) =>
      ops().callTool(
        { tool: 'record', arguments: {}, connection: {} },
        {
          ...context,
          toolCallId,
        },
      );

    /** An activity attempt of the workflow `wf-1`. */
    const attempt = (n: number) =>
      new MockActivityEnvironment({
        attempt: n,
        workflowExecution: { workflowId: 'wf-1', runId: 'run-1' },
      });

    beforeEach(() => {
      seenKeys.length = 0;
    });

    it('sends the same key on a retry of the same tool call', async () => {
      await attempt(1).run(() => record('call-1'));
      await attempt(2).run(() => record('call-1'));

      expect(seenKeys).toEqual(['wf-1/call-1', 'wf-1/call-1']);
    });

    it('sends a different key for a different tool call', async () => {
      await attempt(1).run(() => record('call-1'));
      await attempt(1).run(() => record('call-2'));

      expect(seenKeys).toEqual(['wf-1/call-1', 'wf-1/call-2']);
    });

    it('sends no key outside a workflow activity', async () => {
      await record('call-1');

      expect(seenKeys).toEqual([undefined]);
    });

    it('sends the key a custom derivation returns, or none for undefined', async () => {
      const custom = (key: string | undefined) =>
        createMcpClientOps({
          connect: () => ({
            url,
            headers: { authorization: `Bearer ${TOKEN}` },
          }),
          idempotencyKey: () => key,
        }).callTool({ tool: 'record', arguments: {}, connection: {} }, context);

      await attempt(1).run(() => custom('chosen'));
      await attempt(1).run(() => custom(undefined));

      expect(seenKeys).toEqual(['chosen', undefined]);
    });
  });

  it('fails the activity, permanently, when the credential is refused', async () => {
    await expect(
      ops('wrong').listTools({ connection: {} }),
    ).rejects.toMatchObject({ nonRetryable: true });
  });
});

describe('renderMcpContent', () => {
  it('joins text, keeps embedded text resources, and marks the rest', () => {
    expect(
      renderMcpContent({
        content: [
          { type: 'text', text: 'a' },
          { type: 'resource', resource: { uri: 'x', text: 'b' } },
          { type: 'image', data: '', mimeType: 'image/png' },
        ],
      }),
    ).toBe('a\nb\n[image content omitted]');
  });

  it('falls back to structured content when there is no text', () => {
    expect(renderMcpContent({ content: [], structuredContent: { n: 1 } })).toBe(
      '{"n":1}',
    );
  });
});
