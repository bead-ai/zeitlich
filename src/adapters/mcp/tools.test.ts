import type { RouterContext } from '../../lib/tool-router/types.ts';
import { createMcpTools, mcpInputSchema } from './tools.ts';

import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

/** The shape an MCP server built on zod emits for `inputSchema`. */
const LIST_PROJECTS = {
  name: 'list_projects',
  description: 'Lists projects.',
  inputSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    properties: {
      organizationId: { type: 'string', pattern: '^doc_md_', maxLength: 64 },
      limit: { type: 'integer', minimum: 1 },
    },
    required: ['organizationId'],
    additionalProperties: false,
  },
};

const context = {
  threadId: 't',
  toolCallId: 'c',
  toolName: 'x',
} as RouterContext;

describe('mcpInputSchema', () => {
  it('validates arguments the way the server would', () => {
    const { schema, converted } = mcpInputSchema(LIST_PROJECTS.inputSchema);

    expect(converted).toBe(true);
    expect(schema.safeParse({ organizationId: 'doc_md_1' }).success).toBe(true);
    expect(schema.safeParse({ organizationId: 'nope' }).success).toBe(false);
    expect(schema.safeParse({}).success).toBe(false);
  });

  it('shows the model the server schema back', () => {
    const { schema } = mcpInputSchema(LIST_PROJECTS.inputSchema);
    const shown = z.toJSONSchema(schema) as {
      properties: Record<string, unknown>;
      required: string[];
    };

    expect(Object.keys(shown.properties)).toEqual(['organizationId', 'limit']);
    expect(shown.required).toEqual(['organizationId']);
  });
});

describe('createMcpTools', () => {
  it('routes each tool to callTool under its server name, with the connection', async () => {
    const callTool = vi.fn().mockResolvedValue({
      toolResponse: '[]',
      data: { tool: 'list_projects', isError: false },
    });
    const tools = createMcpTools({
      tools: [LIST_PROJECTS],
      callTool,
      connection: { memberId: 'm1' },
    });

    await tools.list_projects.handler({ organizationId: 'doc_md_1' }, context);

    expect(callTool).toHaveBeenCalledWith(
      {
        tool: 'list_projects',
        arguments: { organizationId: 'doc_md_1' },
        connection: { memberId: 'm1' },
      },
      context,
    );
  });

  it('keeps only what include allows and lets describe rewrite descriptions', () => {
    const tools = createMcpTools({
      tools: [LIST_PROJECTS, { ...LIST_PROJECTS, name: 'whoami' }],
      callTool: vi.fn(),
      connection: {},
      include: (tool) => tool.name !== 'whoami',
      describe: (tool) => `${tool.description} (pinned)`,
    });

    expect(Object.keys(tools)).toEqual(['list_projects']);
    expect(tools.list_projects.description).toBe('Lists projects. (pinned)');
  });
});
