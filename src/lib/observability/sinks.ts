import type { Sinks } from '../../runtime/workflow.ts';
import type { SessionExitReason, TokenUsage, UsageByModel } from '../types.ts';
import type { AgentObservabilityContext } from './context.ts';

// ============================================================================
// Sink Event Types
// ============================================================================

export interface SessionStartedEvent {
  observability?: AgentObservabilityContext;
  agentName: string;
  threadId: string;
  metadata: Record<string, unknown>;
}

export interface SessionEndedEvent {
  observability?: AgentObservabilityContext;
  toolCalls?: number;
  agentName: string;
  threadId: string;
  exitReason: SessionExitReason;
  turns: number;
  maxTurns: number;
  usage: TokenUsage;
  ownUsageByModel: UsageByModel;
  /** Thread length at the session's last model call, in tokens. */
  contextTokens?: number;
  durationMs: number;
  metadata: Record<string, unknown>;
}

export interface TurnCompletedEvent {
  observability?: AgentObservabilityContext;
  agentName: string;
  threadId: string;
  turn: number;
  toolCallCount: number;
  model?: string;
  usage?: TokenUsage;
}

export interface ToolExecutedEvent {
  observability?: AgentObservabilityContext;
  agentName: string;
  toolName: string;
  durationMs: number;
  success: boolean;
  threadId: string;
  turn: number;
}

// ============================================================================
// Sink Interface
// ============================================================================

/**
 * Temporal Sinks interface for zeitlich agent observability.
 *
 * Sinks bridge the workflow sandbox to the Node.js environment, allowing
 * consumers to emit metrics (Prometheus, Datadog, OpenTelemetry, etc.)
 * from agent lifecycle events without breaking determinism.
 *
 * Register on the Worker via `InjectedSinks<ZeitlichObservabilitySinks>`:
 *
 * ```typescript
 * import { Worker, InjectedSinks } from "@temporalio/worker";
 * import type { ZeitlichObservabilitySinks } from "zeitlich/workflow";
 *
 * const sinks: InjectedSinks<ZeitlichObservabilitySinks> = {
 *   zeitlichMetrics: {
 *     sessionStarted: {
 *       fn(workflowInfo, event) { counter.inc({ agent: event.agentName }); },
 *       callDuringReplay: false,
 *     },
 *     sessionEnded: {
 *       fn(workflowInfo, event) { histogram.observe(event.durationMs); },
 *       callDuringReplay: false,
 *     },
 *     turnCompleted: {
 *       fn(workflowInfo, event) { gauge.set(event.turn); },
 *       callDuringReplay: false,
 *     },
 *     toolExecuted: {
 *       fn(workflowInfo, event) { histogram.observe({ tool: event.toolName }, event.durationMs); },
 *       callDuringReplay: false,
 *     },
 *   },
 * };
 *
 * const worker = await Worker.create({ sinks, ... });
 * ```
 */
export interface ZeitlichObservabilitySinks extends Sinks {
  zeitlichMetrics: {
    sessionStarted(event: SessionStartedEvent): void;
    sessionEnded(event: SessionEndedEvent): void;
    turnCompleted(event: TurnCompletedEvent): void;
    toolExecuted(event: ToolExecutedEvent): void;
  };
}
