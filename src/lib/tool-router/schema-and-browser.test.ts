import { toApplicationFailure } from '../../errors-temporal/index.ts';

import type { BrowserConnection, BrowserSession } from '../browser/types.ts';
import { ResourceNotFoundError } from '../resource/types.ts';
import { stripOptionalNulls, toStrictInputSchema } from './strict-schema.ts';
import type { RouterContext, ToolHandlerResponse } from './types.ts';
import { withBrowser } from './with-browser.ts';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

const toolSchema = (schema: z.ZodType) =>
  z.toJSONSchema(schema) as Record<string, unknown>;

const NOTE = z.object({
  title: z.string(),
  tags: z.array(z.enum(['a', 'b'])).optional(),
  source: z
    .object({ page: z.number().int(), quote: z.string().optional() })
    .optional(),
});

describe('toStrictInputSchema', () => {
  it('keeps optional properties optional by default', () => {
    const strict = toStrictInputSchema(toolSchema(NOTE), 'note');

    expect(strict.required).toEqual(['title']);
    expect(strict.additionalProperties).toBe(false);
  });

  it('lists every property as required and makes the optional ones nullable under allRequired', () => {
    const strict = toStrictInputSchema(toolSchema(NOTE), 'note', {
      allRequired: true,
    });
    const properties = strict.properties as {
      title: unknown;
      tags: { anyOf: unknown[] };
      source: {
        anyOf: [{ required: unknown; properties: { quote: unknown } }];
      };
    };

    expect(strict.required).toEqual(['title', 'tags', 'source']);
    expect(properties.title).toEqual({ type: 'string' });
    expect(properties.tags.anyOf).toEqual([
      { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
      { type: 'null' },
    ]);
    const [source] = properties.source.anyOf;
    expect(source.required).toEqual(['page', 'quote']);
    expect(source.properties.quote).toEqual({
      anyOf: [{ type: 'string' }, { type: 'null' }],
    });
  });

  it('adds the null branch to an optional union instead of nesting it', () => {
    const strict = toStrictInputSchema(
      toolSchema(
        z.object({
          value: z
            .union([z.object({ a: z.string() }), z.object({ b: z.string() })])
            .optional(),
        }),
      ),
      'union',
      { allRequired: true },
    );
    const value = (strict.properties as Record<string, Record<string, unknown>>)
      .value;

    const branches = value.anyOf as Record<string, unknown>[];
    expect(branches).toHaveLength(3);
    expect(branches[2]).toEqual({ type: 'null' });
  });

  it('refuses an open object, which strict mode would close to accept only {}', () => {
    expect(() =>
      toStrictInputSchema(
        toolSchema(z.object({ meta: z.record(z.string(), z.string()) })),
        'open',
      ),
    ).toThrow(/open object at open\.meta/);
  });
});

describe('stripOptionalNulls', () => {
  it('turns the nulls of optional properties back into absent keys, at any depth', () => {
    const schema = toolSchema(NOTE);
    const args = stripOptionalNulls(
      { title: 'T', tags: null, source: { page: 3, quote: null } },
      schema,
    );

    expect(args).toEqual({ title: 'T', source: { page: 3 } });
    expect(NOTE.safeParse(args).success).toBe(true);
  });

  it('keeps a null the schema requires', () => {
    const schema = toolSchema(z.object({ reviewer: z.string().nullable() }));

    expect(stripOptionalNulls({ reviewer: null }, schema)).toEqual({
      reviewer: null,
    });
  });

  it('keeps a null that an optional property also accepts', () => {
    const schema = toolSchema(
      z.object({ note: z.string().nullable().optional(), extra: z.unknown() }),
    );

    expect(stripOptionalNulls({ note: null, extra: null }, schema)).toEqual({
      note: null,
      extra: null,
    });
  });

  it('follows array items and $defs references', () => {
    const item = z.object({ id: z.string(), note: z.string().optional() });
    const schema = toolSchema(z.object({ first: item, rest: z.array(item) }));

    expect(
      stripOptionalNulls(
        {
          first: { id: '1', note: null },
          rest: [{ id: '2', note: null }],
        },
        schema,
      ),
    ).toEqual({ first: { id: '1' }, rest: [{ id: '2' }] });
  });

  describe('on a union', () => {
    const answer = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('a'), value: z.string().nullable() }),
      z.object({
        kind: z.literal('b'),
        note: z.string().optional(),
        detail: z.object({ page: z.number(), quote: z.string().optional() }),
      }),
    ]);
    const schema = toolSchema(z.object({ answer }));

    it('keeps a null the matching branch requires', () => {
      const args = stripOptionalNulls(
        { answer: { kind: 'a', value: null } },
        schema,
      );

      expect(args).toEqual({ answer: { kind: 'a', value: null } });
      expect(z.object({ answer }).safeParse(args).success).toBe(true);
    });

    it("drops the branch's optional nulls, at any depth", () => {
      const args = stripOptionalNulls(
        { answer: { kind: 'b', note: null, detail: { page: 2, quote: null } } },
        schema,
      );

      expect(args).toEqual({ answer: { kind: 'b', detail: { page: 2 } } });
      expect(z.object({ answer }).safeParse(args).success).toBe(true);
    });

    it('leaves a value that fits no branch as sent', () => {
      const value = { kind: 'c', extra: null };

      expect(stripOptionalNulls({ answer: value }, schema)).toEqual({
        answer: value,
      });
    });
  });
});

describe('withBrowser', () => {
  function makeSession(id: string): BrowserSession {
    return {
      id,
      getConnection: async (): Promise<BrowserConnection> => ({
        url: `wss://example/${id}`,
        headers: { authorization: 'sig' },
      }),
      destroy: async () => undefined,
    };
  }

  function makeContext(overrides?: Partial<RouterContext>): RouterContext {
    return {
      threadId: 'thread-1',
      toolCallId: 'tc-1',
      toolName: 'BrowserNavigate',
      ...overrides,
    };
  }

  it('resolves the session and forwards it to the inner handler', async () => {
    const session = makeSession('br-1');
    const manager = { getBrowserSession: async () => session };

    const handler = withBrowser<{ ok: boolean }, { url: string }>(
      manager,
      async (_args, ctx) => {
        const conn = await ctx.browserSession.getConnection();
        return {
          toolResponse: 'navigated',
          data: { url: conn.url },
        } satisfies ToolHandlerResponse<{ url: string }, string>;
      },
    );

    const result = await handler(
      { ok: true },
      makeContext({ browserSessionId: 'br-1' }),
    );

    expect(result.data).toEqual({ url: 'wss://example/br-1' });
    expect(result.toolResponse).toBe('navigated');
  });

  it('short-circuits with an error when no browserSessionId is present', async () => {
    let called = false;
    const manager = {
      getBrowserSession: async () => {
        called = true;
        return makeSession('br-1');
      },
    };

    const handler = withBrowser(manager, async () => ({
      toolResponse: 'ok',
      data: null,
    }));

    const result = await handler({}, makeContext());

    expect(called).toBe(false);
    expect(result.data).toBeNull();
    expect(String(result.toolResponse)).toContain('No browser session');
  });

  it('propagates ResourceNotFoundError by default', async () => {
    const manager = {
      getBrowserSession: async (): Promise<BrowserSession> => {
        throw toApplicationFailure(new ResourceNotFoundError('br-gone'));
      },
    };

    const handler = withBrowser(manager, async () => ({
      toolResponse: 'ok',
      data: null,
    }));

    await expect(
      handler({}, makeContext({ browserSessionId: 'br-gone' })),
    ).rejects.toMatchObject({ type: 'resource.not_found' });
  });

  it('translates ResourceNotFoundError into a tool response when enabled', async () => {
    const manager = {
      getBrowserSession: async (): Promise<BrowserSession> => {
        throw toApplicationFailure(new ResourceNotFoundError('br-gone'));
      },
    };

    const handler = withBrowser(
      manager,
      async () => ({ toolResponse: 'ok', data: null }),
      { translateSessionNotFound: true },
    );

    const result = await handler(
      {},
      makeContext({ browserSessionId: 'br-gone' }),
    );

    expect(result.data).toBeNull();
    expect(String(result.toolResponse)).toContain('no longer available');
  });
});
