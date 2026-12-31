import type { TextModel, TextModelRequest } from '../model/text-model.ts';
import { compileRunMap } from '../run-map/compile.ts';
import type { RunTimeline } from '../run-timeline/types.ts';
import { createRunInspectMcpServer, registerRunInspectTools } from './mcp.ts';
import {
  formatQuestionInput,
  locateByQuestion,
  ONE_SHOT_SUMMARY_PROMPT_VERSION,
  summariseTimeline,
} from './summarise.ts';
import type { RunGroup, RunInspectDeps } from './types.ts';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';

describe('summariseTimeline & locateByQuestion', () => {
  const entries = [
    {
      ref: 'e0',
      threadId: 't',
      kind: 'human' as const,
      text: 'Read ledger.xlsx',
    },
    {
      ref: 'e1',
      threadId: 't',
      kind: 'assistant' as const,
      turn: 1,
      text: 'Done <<<not a marker>>>',
    },
  ];
  const timeline = {
    v: 1 as const,
    entries,
    counts: {
      turns: 1,
      messages: 2,
      toolCalls: 0,
      toolErrorHints: 0,
      toolCallsByTool: {},
      toolErrorHintsByTool: {},
      repeatedCalls: [],
      unknownToolCalls: 0,
      assistantTurnsWithoutTools: 1,
    },
    stats: {
      threads: [],
      scope: 'thread' as const,
      entriesTotal: 2,
      chars: 20,
    },
  };
  const map = compileRunMap(timeline);

  function scripted(
    answers: string[],
  ): TextModel & { requests: TextModelRequest[] } {
    const requests: TextModelRequest[] = [];
    return {
      requests,
      async complete(request) {
        requests.push(request);
        const text = answers.shift();
        if (text === undefined) throw new Error('no scripted answer');
        return { text, model: 'bedrock:cheap' };
      },
    };
  }

  const summary = {
    abstract: 'Asked to read the ledger; read it.',
    outcome: 'Done.',
    phases: [
      { kind: 'report' as const, fromTurn: 1, toTurn: 1, text: 'Said done.' },
    ],
  };

  it('hands the model the map and the wrapped timeline and returns the summary', async () => {
    const model = scripted([JSON.stringify(summary)]);
    const result = await summariseTimeline(model, {
      timeline,
      map,
      label: 't',
    });
    expect(result).toEqual({
      v: 1,
      ...summary,
      model: 'bedrock:cheap',
      promptVersion: ONE_SHOT_SUMMARY_PROMPT_VERSION,
    });
    const request = model.requests[0];
    expect(request?.system).toContain('JSON');
    expect(request?.prompt).toContain('=== MAP thread t ===');
    expect(request?.prompt).toContain(
      '<<<UNTRUSTED:Read ledger.xlsx:UNTRUSTED>>>',
    );
    expect(request?.prompt).toContain('<<<​not a marker​>>>');
  });

  it('asks once more with the complaint when the answer does not fit, then gives up', async () => {
    const model = scripted(['not json', JSON.stringify(summary)]);
    await summariseTimeline(model, { timeline, map, label: 't' });
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.prompt).toContain('could not be read as JSON');

    const shape = scripted([
      JSON.stringify({ abstract: 'a' }),
      JSON.stringify({ abstract: 'a' }),
    ]);
    await expect(
      summariseTimeline(shape, { timeline, map, label: 't' }),
    ).rejects.toThrow('did not answer with the required JSON');
    expect(shape.requests[1]?.prompt).toContain(
      'did not fit the required shape',
    );
  });

  it('returns refs, terms and a rationale, and shows the summary when there is one', async () => {
    const model = scripted([
      JSON.stringify({
        refs: ['e1'],
        literalTerms: ['ledger.xlsx'],
        rationale: 'The answer is in the last turn.',
      }),
    ]);
    const location = await locateByQuestion(model, {
      question: 'Did it read the ledger?',
      map,
      summary: { v: 1, ...summary, promptVersion: '1' },
      label: 't',
    });
    expect(location).toEqual({
      refs: ['e1'],
      literalTerms: ['ledger.xlsx'],
      rationale: 'The answer is in the last turn.',
    });
    const prompt = model.requests[0]?.prompt ?? '';
    expect(prompt).toContain('=== SUMMARY ===');
    expect(prompt).toContain(
      '=== QUESTION ===\n<<<UNTRUSTED:Did it read the ledger?:UNTRUSTED>>>',
    );
    expect(
      formatQuestionInput({ question: 'q', map, label: 't' }),
    ).not.toContain('SUMMARY');
    const withNotes = formatQuestionInput({
      question: 'q',
      map,
      entries: [
        { fromTurn: 1, toTurn: 2, text: 'Read the ledger', at: 'now' },
        { fromTurn: 3, toTurn: 3, text: 'Wrote it back', at: 'now' },
      ],
      label: 't',
    });
    expect(withNotes).toContain(
      '=== TURN NOTES ===\nt1-t2: <<<UNTRUSTED:Read the ledger:UNTRUSTED>>>\nt3: <<<UNTRUSTED:Wrote it back:UNTRUSTED>>>\n=== QUESTION ===',
    );
    expect(
      formatQuestionInput({ question: 'q', map, entries: [], label: 't' }),
    ).not.toContain('TURN NOTES');
  });

  it('fills what the model leaves out', async () => {
    const model = scripted([JSON.stringify({ rationale: 'nowhere' })]);
    expect(
      await locateByQuestion(model, { question: 'q', map, label: 't' }),
    ).toEqual({ refs: [], literalTerms: [], rationale: 'nowhere' });
  });
});

describe('createRunInspectMcpServer', () => {
  const group: RunGroup = {
    v: 1,
    root: { threadKey: 'messages', threadId: 'root' },
    members: [
      {
        threadKey: 'messages',
        threadId: 'root',
        role: 'root',
        threadKeyAssumed: false,
        writers: [],
      },
    ],
    nodes: [],
    coverage: { temporal: 'unavailable', unresolvedExecutions: [], notes: [] },
    discoveredAt: 'now',
  };
  const timeline: RunTimeline = {
    v: 1,
    entries: [
      { ref: 'e0', threadId: 'root', kind: 'human', text: 'find the ledger' },
      {
        ref: 'e1',
        threadId: 'root',
        kind: 'assistant',
        turn: 1,
        text: 'found it',
      },
    ],
    counts: {
      turns: 1,
      messages: 2,
      toolCalls: 0,
      toolErrorHints: 0,
      toolCallsByTool: {},
      toolErrorHintsByTool: {},
      repeatedCalls: [],
      unknownToolCalls: 0,
      assistantTurnsWithoutTools: 1,
    },
    stats: {
      threads: [],
      scope: 'thread',
      entriesTotal: 2,
      chars: 23,
    },
  };
  const deps: RunInspectDeps = {
    locator: {
      async locate(query) {
        return query.threadId === 'root'
          ? { found: true, group }
          : {
              found: false,
              reason: 'thread_missing',
              detail: 'no such thread',
            };
      },
    },
    timelines: {
      async read(member) {
        return { member, timeline };
      },
    },
  };

  async function connect(server: McpServer): Promise<Client> {
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientTransport);
    return client;
  }

  it('lists the tools and answers a call with text and structured content', async () => {
    const client = await connect(createRunInspectMcpServer(deps));
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain('search_run_group');
    expect(
      tools.find((tool) => tool.name === 'describe_run_group')?.title,
    ).toBe('Describe a run group');

    const result = await client.callTool({
      name: 'search_run_group',
      arguments: { threadId: 'root', pattern: 'ledger' },
    });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([
      {
        type: 'text',
        text: expect.stringContaining(
          '[e0] human: <<<UNTRUSTED:find the ledger:UNTRUSTED>>>',
        ),
      },
    ]);
    expect(result.structuredContent).toMatchObject({ matchCount: 1 });
  });

  it('answers a refusal as an error result the model reads', async () => {
    const client = await connect(createRunInspectMcpServer(deps));
    const result = await client.callTool({
      name: 'read_run_group',
      arguments: { threadId: 'nope', fromRef: 'e0' },
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: 'thread_missing: no such thread' },
    ]);
  });

  it('registers on a host server with a prefix and through its guard', async () => {
    const server = new McpServer({ name: 'host', version: '0' });
    const guardedNames: string[] = [];
    registerRunInspectTools(server, deps, {
      prefix: 'zeitlich_',
      guarded: (tool, handler) => {
        guardedNames.push(tool);
        return handler;
      },
    });
    const client = await connect(server);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain('zeitlich_map_run_group');
    expect(guardedNames).toContain('zeitlich_map_run_group');
  });
});
