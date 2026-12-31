/**
 * Fixture agents for the testing harness's own tests: real zeitlich workflow
 * code, bundled into the Temporal sandbox, with every activity the workflow
 * proxies supplied by the test (scripted model, in-memory threads and
 * sandbox, static virtual filesystem, plain tool activities).
 */

import { proxyAnthropicThreadOps } from '../../../adapters/thread/anthropic/proxy.ts';
import type {
  RouterContext,
  ToolHandlerResponse,
} from '../../../lib/tool-router/types.ts';
import type { FileWriteArgs } from '../../../tools/write-file/tool.ts';
import {
  createAgentStateManager,
  createSession,
  createTaskCreateHandler,
  defineSubagent,
  defineSubagentWorkflow,
  defineTool,
  defineWorkflow,
  proxyMemoryOps,
  proxyRunAgent,
  proxyVirtualFsOps,
  type SessionExitReason,
  type TokenUsage,
  taskCreateTool,
  writeFileTool,
} from '../../../workflow.ts';
import { proxyInMemorySandboxOps } from '../../in-memory-sandbox-proxy.ts';

import type Anthropic from '@anthropic-ai/sdk';
import { proxyActivities } from '@temporalio/workflow';
import { z } from 'zod';

/** Activities the test supplies by hand, beside the harness's fakes. */
export interface FixtureActivities {
  recordNote(
    args: { text: string },
    context: RouterContext,
  ): Promise<ToolHandlerResponse<null>>;
  writeSandboxFile(
    args: FileWriteArgs,
    context: RouterContext,
  ): Promise<ToolHandlerResponse<unknown>>;
  writeVirtualFile(
    args: FileWriteArgs,
    context: RouterContext,
  ): Promise<ToolHandlerResponse<null>>;
  writeVirtualFileThenFail(
    args: FileWriteArgs,
    context: RouterContext,
  ): Promise<ToolHandlerResponse<null>>;
}

const activities = proxyActivities<FixtureActivities>({
  startToCloseTimeout: '1m',
  retry: { maximumAttempts: 1 },
});

export interface FixtureAgentInput {
  prompt: string;
  maxTurns?: number;
  /** Turns on `virtualFs.fileChanges` in this mode. */
  fileChanges?: 'auto' | 'manual';
  /** Runs each turn's tool calls one after another. */
  sequential?: boolean;
  /** Loads memory through the `Fixture` memory activity. */
  memory?: true;
}

export interface FixtureAgentResult {
  exitReason: SessionExitReason;
  finalText: string | null;
  threadId: string;
  sandboxId: string;
  status: string;
  usage: TokenUsage & { turns: number };
}

export interface FixtureAgentState {
  notes: string[];
  marker: string | null;
}

const finalTextOf = (
  message: Anthropic.Messages.Message | null,
): string | null => {
  const block = message?.content.find((b) => b.type === 'text');
  return block?.type === 'text' ? block.text : null;
};

const helperResult = z.object({ answer: z.string() });

export const FixtureHelper = defineSubagentWorkflow(
  {
    name: 'FixtureHelper',
    description: 'Answers one question with the Answer tool.',
    resultSchema: helperResult,
  },
  async (prompt, sessionInput) => {
    const stateManager = createAgentStateManager<{ answer: string | null }>({
      initialState: { answer: null },
    });

    const session = await createSession({
      systemPrompt: 'You are a helper.',
      ...sessionInput,
      maxTurns: 5,
      threadOps: proxyAnthropicThreadOps(),
      runAgent: proxyRunAgent<Anthropic.Messages.Message>(),
      buildContextMessage: () => [{ type: 'text' as const, text: prompt }],
      tools: {
        Answer: defineTool({
          name: 'Answer' as const,
          description: 'Record the answer.',
          schema: z.object({ answer: z.string() }),
          handler: async (args: { answer: string }) => ({
            toolResponse: 'recorded',
            data: null,
            stateUpdate: { answer: args.answer },
          }),
        }),
      },
    });

    const result = await session.runSession({ stateManager });
    const answer = stateManager.get('answer');
    return {
      toolResponse: finalTextOf(result.finalMessage) ?? 'no answer',
      data: answer === null ? null : { answer },
      threadId: result.threadId,
    };
  },
);

export const FixtureAgent = defineWorkflow(
  { name: 'FixtureAgent' },
  async (
    input: FixtureAgentInput,
    sessionInput,
  ): Promise<FixtureAgentResult> => {
    const stateManager = createAgentStateManager<FixtureAgentState>({
      initialState: {
        notes: [],
        marker: null,
      },
      stateUpdateResolvers: {
        notes: (current, incoming) => [...(current ?? []), ...incoming],
      },
    });

    let rewound = false;

    const session = await createSession({
      systemPrompt: 'You are a fixture agent.',
      ...sessionInput,
      maxTurns: input.maxTurns ?? 10,
      processToolsInParallel: !input.sequential,
      actionLog: {
        kinds: [
          'session.start',
          'session.end',
          'turn.start',
          'turn.end',
          'tool.start',
          'tool.end',
          'subagent.start',
          'subagent.end',
        ],
      },
      threadOps: proxyAnthropicThreadOps(),
      runAgent: proxyRunAgent<Anthropic.Messages.Message>(),
      sandboxOps: proxyInMemorySandboxOps(undefined, {
        providerId: 'lambdaMicroVm',
      }),
      virtualFs: {
        ops: proxyVirtualFsOps(),
        ctx: { org: 'fixture' },
        ...(input.fileChanges && {
          fileChanges: { mode: input.fileChanges },
        }),
      },
      ...(input.memory && {
        memory: { ops: proxyMemoryOps('Fixture'), ctx: { org: 'fixture' } },
      }),
      buildContextMessage: () => [
        { type: 'text' as const, text: input.prompt },
      ],
      subagents: [defineSubagent(FixtureHelper)],
      tools: {
        Note: defineTool({
          name: 'Note' as const,
          description: 'Record a note through an activity.',
          schema: z.object({ text: z.string() }),
          handler: activities.recordNote,
          stateUpdate: ({ args }) => ({ notes: [args.text] }),
        }),
        Mark: defineTool({
          name: 'Mark' as const,
          description: 'Set the marker in workflow state.',
          schema: z.object({ value: z.string() }),
          handler: async (args: { value: string }) => ({
            toolResponse: `marked ${args.value}`,
            data: null,
            stateUpdate: { marker: args.value },
          }),
        }),
        Rewind: defineTool({
          name: 'Rewind' as const,
          description: 'Rewinds the turn the first time it is called.',
          schema: z.object({}),
          handler: async () => {
            if (rewound) return { toolResponse: 'ok', data: null };
            rewound = true;
            return { toolResponse: 'rewinding', data: null, rewind: true };
          },
        }),
        FileWrite: defineTool({
          ...writeFileTool,
          handler: activities.writeSandboxFile,
        }),
        VirtualWrite: defineTool({
          ...writeFileTool,
          name: 'VirtualWrite' as const,
          handler: activities.writeVirtualFile,
          refreshFileTree: true,
        }),
        VirtualWriteAndNotify: defineTool({
          ...writeFileTool,
          name: 'VirtualWriteAndNotify' as const,
          handler: activities.writeVirtualFile,
          refreshFileTree: true,
          notifyFileChanges: true,
        }),
        VirtualWriteThenFail: defineTool({
          ...writeFileTool,
          name: 'VirtualWriteThenFail' as const,
          handler: activities.writeVirtualFileThenFail,
          refreshFileTree: true,
        }),
        TaskCreate: defineTool({
          ...taskCreateTool,
          handler: createTaskCreateHandler(stateManager),
        }),
      },
    });

    const result = await session.runSession({ stateManager });
    return {
      exitReason: result.exitReason,
      finalText: finalTextOf(result.finalMessage),
      threadId: result.threadId,
      sandboxId: result.sandboxId,
      status: result.status,
      usage: result.usage,
    };
  },
);
