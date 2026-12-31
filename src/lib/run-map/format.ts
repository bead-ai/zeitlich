import { formatSize } from './digest.ts';
import type { RunMap, RunMapIndexEntry, RunMapTurn } from './types.ts';

export interface FormatRunMapOptions {
  /**
   * Applied to every value that came out of the run (argument digests and
   * identifiers), so a rendering for a model can mark them as data.
   */
  wrap?: (value: string) => string;
}

const identity = (value: string): string => value;

const refRange = (from: string, to: string): string =>
  from === to ? `[${from}]` : `[${from}-${to}]`;

function formatIndex(
  label: string,
  index: readonly RunMapIndexEntry[],
  wrap: (value: string) => string,
): string | undefined {
  if (index.length === 0) return undefined;
  const parts = index.map(
    (entry) =>
      `${wrap(entry.key)}×${entry.count} ${entry.refs.join(',')}${entry.count > entry.refs.length ? ',…' : ''}`,
  );
  return `${label}: ${parts.join(' | ')}`;
}

function formatTurn(turn: RunMapTurn, wrap: (value: string) => string): string {
  const lead = `t${turn.turn} ${refRange(turn.fromRef, turn.toRef)} ${turn.kind}`;
  const detail: string[] = [];
  if (turn.thinkingChars)
    detail.push(`thought ${formatSize(turn.thinkingChars)}`);
  if (turn.textChars > 0) detail.push(`said ${formatSize(turn.textChars)}`);
  const tools = turn.tools.map((call) => {
    const status =
      call.status === 'error'
        ? `ERR${call.errorHint ? ` ${call.errorHint}` : ''}`
        : call.status;
    const size =
      call.resultChars === undefined ? '' : ` ${formatSize(call.resultChars)}`;
    return `${call.tool}${wrap(call.digest)} ${status}${size}`;
  });
  if (turn.toolsOmitted > 0) tools.push(`(+${turn.toolsOmitted} more)`);
  const body = [...detail, ...tools].join('; ');
  return body ? `${lead}: ${body}` : lead;
}

/** One line per turn, then the indexes; a gap in the turns says how many were left out. */
export function formatRunMap(
  map: RunMap,
  options: FormatRunMapOptions = {},
): string {
  const wrap = options.wrap ?? identity;
  const toolCalls = map.tools.reduce((sum, entry) => sum + entry.count, 0);
  const errors = map.errors.reduce((sum, entry) => sum + entry.count, 0);
  const lines = [
    `=== MAP thread ${map.threadId} ===  turns ${map.turnsTotal}, tools ${toolCalls}, errors ${errors}`,
  ];
  if (map.phases.length > 0) {
    lines.push(
      `phases: ${map.phases
        .map(
          (phase) =>
            `${phase.kind} t${phase.fromTurn}${phase.toTurn === phase.fromTurn ? '' : `-${phase.toTurn}`} ${refRange(phase.fromRef, phase.toRef)}`,
        )
        .join(' | ')}`,
    );
  }
  let expected = 1;
  for (const turn of map.turns) {
    if (turn.turn > expected) {
      const omitted = turn.turn - expected;
      lines.push(
        `…[t${expected}${omitted > 1 ? `-t${turn.turn - 1}` : ''} omitted: ${omitted} turn${omitted > 1 ? 's' : ''}]…`,
      );
    }
    lines.push(formatTurn(turn, wrap));
    expected = turn.turn + 1;
  }
  if (map.turnsTotal >= expected) {
    const omitted = map.turnsTotal - expected + 1;
    lines.push(
      `…[t${expected}${omitted > 1 ? `-t${map.turnsTotal}` : ''} omitted: ${omitted} turn${omitted > 1 ? 's' : ''}]…`,
    );
  }
  for (const line of [
    formatIndex('tools', map.tools, identity),
    formatIndex('errors', map.errors, identity),
    formatIndex('repeats', map.fingerprints, identity),
  ]) {
    if (line) lines.push(line);
  }
  if (map.identifiers.length > 0) {
    lines.push(
      `ids: ${map.identifiers
        .map(
          (identifier) =>
            `${identifier.kind} ${wrap(identifier.value)} ×${identifier.count} ${identifier.refs.join(',')}${identifier.count > identifier.refs.length ? ',…' : ''}`,
        )
        .join('; ')}`,
    );
  }
  return lines.join('\n');
}
