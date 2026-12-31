/**
 * A fixture agent that runs the sidecar analyser beside its session and
 * reports what reached `onRunComplete` through an activity the test supplies.
 */

import { proxyAnthropicThreadOps } from '../../../adapters/thread/anthropic/proxy.ts';
import {
  createAgentStateManager,
  createSession,
  defineTool,
  defineWorkflow,
  proxyRunAgent,
  proxySidecar,
  type RunAnalysis,
  type SessionExitReason,
} from '../../../workflow.ts';

import type Anthropic from '@anthropic-ai/sdk';
import { proxyActivities } from '@temporalio/workflow';
import { z } from 'zod';

export interface SidecarFixtureActivities {
  recordRun(facts: { analysis?: RunAnalysis }): Promise<void>;
}

const activities = proxyActivities<SidecarFixtureActivities>({
  startToCloseTimeout: '1m',
  retry: { maximumAttempts: 1 },
});

export interface SidecarAgentInput {
  prompt: string;
  /** Skips the final analysis call. */
  noFinal?: boolean;
}

export interface SidecarAgentResult {
  threadId: string;
  exitReason: SessionExitReason;
  analysis?: RunAnalysis;
}

export const SidecarAgent = defineWorkflow(
  {
    name: 'SidecarAgent',
    onRunComplete: async (run) => {
      await activities.recordRun({
        ...(run.analysis && { analysis: run.analysis }),
      });
    },
  },
  async (
    input: SidecarAgentInput,
    sessionInput,
  ): Promise<SidecarAgentResult> => {
    const stateManager = createAgentStateManager({});
    const session = await createSession({
      systemPrompt: 'You are a fixture agent with a sidecar.',
      ...sessionInput,
      maxTurns: 6,
      threadOps: proxyAnthropicThreadOps(),
      runAgent: proxyRunAgent<Anthropic.Messages.Message>(),
      sidecar: {
        run: proxySidecar(),
        ...(input.noFinal && { finalInstruction: false as const }),
      },
      buildContextMessage: () => [
        { type: 'text' as const, text: input.prompt },
      ],
      tools: {
        Mark: defineTool({
          name: 'Mark' as const,
          description: 'Acknowledge a value.',
          schema: z.object({ value: z.string() }),
          handler: async (args: { value: string }) => ({
            toolResponse: `marked ${args.value}`,
            data: null,
          }),
        }),
      },
    });
    const result = await session.runSession({ stateManager });
    return {
      threadId: result.threadId,
      exitReason: result.exitReason,
      ...(result.analysis && { analysis: result.analysis }),
    };
  },
);
