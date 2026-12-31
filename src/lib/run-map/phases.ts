import type { RunMapPhase, RunMapPhaseKind, RunMapTurn } from './types.ts';

/** What a tool does, read off its name. */
export type ToolPhaseKind = Exclude<RunMapPhaseKind, 'report'>;

/** A turn with no tools is a report once it says this much. */
export const REPORT_MIN_CHARS = 300;

const VERIFY_TOKENS = new Set([
  'test',
  'tests',
  'verify',
  'validate',
  'check',
  'diff',
  'lint',
  'assert',
  'compare',
]);

const EXPLORE_TOKENS = new Set([
  'read',
  'glob',
  'grep',
  'list',
  'ls',
  'search',
  'find',
  'get',
  'describe',
  'cat',
  'view',
  'fetch',
  'browse',
  'query',
  'lookup',
  'inspect',
]);

/** Splits on separators and camelCase boundaries, lowercased. */
export function toolNameTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_.:/-]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token.length > 0);
}

/**
 * A reading verb wins: `list_open_reports` lists, whatever it lists. Then a
 * checking verb, and anything unrecognised is an action, since a tool whose
 * name says nothing is more likely to change something than to only look.
 */
export function classifyTool(name: string): ToolPhaseKind {
  const tokens = toolNameTokens(name);
  if (tokens.some((token) => EXPLORE_TOKENS.has(token))) return 'explore';
  if (tokens.some((token) => VERIFY_TOKENS.has(token))) return 'verify';
  return 'act';
}

export function classifyTurn(
  tools: readonly ToolPhaseKind[],
  textChars: number,
): RunMapTurn['kind'] {
  if (tools.length === 0) {
    return textChars >= REPORT_MIN_CHARS ? 'report' : 'none';
  }
  if (tools.includes('act')) return 'act';
  if (tools.includes('verify')) return 'verify';
  return 'explore';
}

/**
 * Consecutive turns of one kind form a phase; a `none` turn joins the phase
 * around it. Over `maxPhases`, the shortest phase merges into the one before
 * it (or after it, at the start) until the count fits.
 */
export function derivePhases(
  turns: readonly RunMapTurn[],
  maxPhases: number,
): RunMapPhase[] {
  const phases: RunMapPhase[] = [];
  let pendingNone: RunMapTurn[] = [];
  for (const turn of turns) {
    if (turn.kind === 'none') {
      const open = phases[phases.length - 1];
      if (open) {
        open.toTurn = turn.turn;
        open.toRef = turn.toRef;
      } else {
        pendingNone.push(turn);
      }
      continue;
    }
    const open = phases[phases.length - 1];
    if (open && open.kind === turn.kind) {
      open.toTurn = turn.turn;
      open.toRef = turn.toRef;
      continue;
    }
    const first = pendingNone[0] ?? turn;
    pendingNone = [];
    phases.push({
      kind: turn.kind,
      fromTurn: first.turn,
      toTurn: turn.turn,
      fromRef: first.fromRef,
      toRef: turn.toRef,
    });
  }
  while (phases.length > Math.max(1, maxPhases)) {
    let shortest = 0;
    for (const [index, phase] of phases.entries()) {
      const current = phases[shortest];
      if (phase.toTurn - phase.fromTurn < current.toTurn - current.fromTurn) {
        shortest = index;
      }
    }
    const into = shortest > 0 ? shortest - 1 : 1;
    const keep = phases[into];
    const gone = phases[shortest];
    phases[into] = {
      kind: keep.kind,
      fromTurn: Math.min(keep.fromTurn, gone.fromTurn),
      toTurn: Math.max(keep.toTurn, gone.toTurn),
      fromRef: keep.fromTurn <= gone.fromTurn ? keep.fromRef : gone.fromRef,
      toRef: keep.toTurn >= gone.toTurn ? keep.toRef : gone.toRef,
    };
    phases.splice(shortest, 1);
  }
  return phases;
}
