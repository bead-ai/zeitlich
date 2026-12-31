/**
 * Workflow-safe proxy for runAgent activities with LLM-optimised defaults.
 *
 * Resolves the activity name from the scope using the same convention as
 * {@link createRunAgentActivity}: `run<Scope>`.
 * When no scope is provided, defaults to `workflowInfo().workflowType`.
 *
 * Import this from `zeitlich/workflow` in your Temporal workflow files.
 *
 * @typeParam M - SDK-native message type (e.g. `Anthropic.Messages.Message`
 *   for Anthropic, `Content` for Google GenAI). Must be provided for
 *   `SessionResult.finalMessage` to be correctly typed.
 *
 * @example
 * ```typescript
 * import { proxyRunAgent } from 'zeitlich/workflow';
 * import type Anthropic from '@anthropic-ai/sdk';
 *
 * // Auto-scoped to the current workflow name
 * const runAgent = proxyRunAgent<Anthropic.Messages.Message>();
 *
 * // Explicit scope for subagents
 * const runResearcher = proxyRunAgent<Anthropic.Messages.Message>("Researcher");
 * ```
 */

import type { RunAgentConfig } from '../types.ts';
import type { SidecarActivity } from './sidecar.ts';
import type { AgentResponse } from './types.ts';

import { proxyActivities, workflowInfo } from '@temporalio/workflow';

export function proxyRunAgent<M = unknown>(
  scope?: string,
  options?: Partial<Parameters<typeof proxyActivities>[0]>,
): (config: RunAgentConfig) => Promise<AgentResponse<M>> {
  const resolvedScope = scope ?? workflowInfo().workflowType;
  const name = `run${resolvedScope.charAt(0).toUpperCase()}${resolvedScope.slice(1)}`;
  const acts = proxyActivities({
    startToCloseTimeout: '10m',
    heartbeatTimeout: '1m',
    retry: {
      maximumAttempts: 3,
      initialInterval: '10s',
      maximumInterval: '2m',
      backoffCoefficient: 3,
    },
    ...options,
  });
  return acts[name] as (config: RunAgentConfig) => Promise<AgentResponse<M>>;
}

/**
 * Workflow-safe proxy for the sidecar activity, `sidecar<Scope>`, registered
 * with `createSidecarActivity`. Shorter and lighter than the agent's own
 * calls: the answer is a few sentences, and a second attempt is enough.
 */
export function proxySidecar(
  scope?: string,
  options?: Partial<Parameters<typeof proxyActivities>[0]>,
): SidecarActivity {
  const resolvedScope = scope ?? workflowInfo().workflowType;
  const name = `sidecar${resolvedScope.charAt(0).toUpperCase()}${resolvedScope.slice(1)}`;
  const acts = proxyActivities({
    startToCloseTimeout: '3m',
    heartbeatTimeout: '1m',
    retry: {
      maximumAttempts: 2,
      initialInterval: '5s',
      backoffCoefficient: 2,
    },
    ...options,
  });
  return acts[name] as SidecarActivity;
}
