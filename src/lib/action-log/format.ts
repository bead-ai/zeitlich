import type { ActionLogEntry } from './types.ts';

/**
 * A one-line rendering of an entry: its `label` when a hook or `note()` gave
 * one, otherwise a neutral default built from the structured fields. Meant
 * as a fallback for consumers that have no renderer of their own yet, and
 * for test output.
 */
export function formatActionLogEntry(entry: ActionLogEntry): string {
  if (entry.label) return entry.label;
  switch (entry.kind) {
    case 'session.start':
      return `${entry.agent.name} started (${entry.threadMode} thread)`;
    case 'session.end':
      return `${entry.agent.name} ended: ${entry.exitReason} after ${entry.turns} turns`;
    case 'human.message':
      return 'Message received';
    case 'turn.start':
      return `Turn ${entry.turn} started`;
    case 'turn.end':
      return `Turn ${entry.turn} ${entry.outcome} (${entry.toolCallCount} tool calls)`;
    case 'tool.start':
      return `${entry.tool} started`;
    case 'tool.end':
      return entry.error
        ? `${entry.tool} ${entry.status}: ${entry.error}`
        : `${entry.tool} ${entry.status} in ${entry.durationMs}ms`;
    case 'subagent.start':
      return entry.description
        ? `${entry.subagent}: ${entry.description}`
        : `${entry.subagent} started`;
    case 'subagent.end':
      return entry.error
        ? `${entry.subagent} ${entry.status}: ${entry.error}`
        : `${entry.subagent} ${entry.status} in ${entry.durationMs}ms`;
    case 'note':
      return '';
  }
}
