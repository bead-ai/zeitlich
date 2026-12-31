import type { RunTimeline, RunTimelineEntry } from '../run-timeline/types.ts';
import { argDigest } from './digest.ts';
import { formatRunMap } from './format.ts';
import { extractIdentifiers } from './identifiers.ts';
import {
  classifyTool,
  classifyTurn,
  derivePhases,
  type ToolPhaseKind,
} from './phases.ts';
import {
  DEFAULT_RUN_MAP_CAPS,
  type RunMap,
  type RunMapCaps,
  type RunMapIdentifier,
  type RunMapIndexEntry,
  type RunMapToolCall,
  type RunMapTurn,
} from './types.ts';

export interface CompileRunMapOptions {
  caps?: Partial<RunMapCaps>;
}

/** Shrinks each round by this much; a few rounds settle any input. */
const SHRINK = 0.7;
/** Turns kept at least, so the map still shows the start and the end. */
const MIN_TURNS = 4;

interface IndexDraft {
  key: string;
  count: number;
  refs: string[];
  first: number;
}

function indexFrom(
  drafts: Map<string, IndexDraft>,
  caps: Pick<RunMapCaps, 'maxIndexKeys' | 'maxRefsPerKey'>,
  minCount = 1,
): RunMapIndexEntry[] {
  return [...drafts.values()]
    .filter((draft) => draft.count >= minCount)
    .sort((left, right) => right.count - left.count || left.first - right.first)
    .slice(0, caps.maxIndexKeys)
    .map((draft) => ({
      key: draft.key,
      count: draft.count,
      refs: draft.refs.slice(0, caps.maxRefsPerKey),
    }));
}

function count(
  drafts: Map<string, IndexDraft>,
  key: string,
  ref: string,
  position: number,
): void {
  const draft = drafts.get(key);
  if (draft) {
    draft.count++;
    draft.refs.push(ref);
  } else {
    drafts.set(key, { key, count: 1, refs: [ref], first: position });
  }
}

interface TurnDraft {
  turn: RunMapTurn;
  kinds: ToolPhaseKind[];
  calls: Map<string, RunMapToolCall>;
}

function draftTurns(
  entries: readonly RunTimelineEntry[],
  caps: RunMapCaps,
  tools: Map<string, IndexDraft>,
  errors: Map<string, IndexDraft>,
  fingerprints: Map<string, IndexDraft>,
): RunMapTurn[] {
  const drafts: TurnDraft[] = [];
  const byCallId = new Map<string, RunMapToolCall>();
  let current: TurnDraft | undefined;
  for (const [position, entry] of entries.entries()) {
    if (current && entry.kind !== 'assistant') current.turn.toRef = entry.ref;
    switch (entry.kind) {
      case 'assistant': {
        current = {
          turn: {
            turn: entry.turn ?? drafts.length + 1,
            fromRef: entry.ref,
            toRef: entry.ref,
            kind: 'none',
            textChars: entry.text?.length ?? 0,
            ...(entry.thinkingChars !== undefined && {
              thinkingChars: entry.thinkingChars,
            }),
            tools: [],
            toolsOmitted: 0,
          },
          kinds: [],
          calls: new Map(),
        };
        drafts.push(current);
        break;
      }
      case 'tool.call': {
        count(tools, entry.tool, entry.ref, position);
        count(fingerprints, entry.fingerprint, entry.ref, position);
        const call: RunMapToolCall = {
          ref: entry.ref,
          tool: entry.tool,
          digest: argDigest(entry.args, caps.maxArgDigestChars),
          status: 'pending',
        };
        byCallId.set(entry.toolCallId, call);
        if (current) {
          current.kinds.push(classifyTool(entry.tool));
          if (current.turn.tools.length < caps.maxToolsPerTurn) {
            current.turn.tools.push(call);
          } else {
            current.turn.toolsOmitted++;
          }
        }
        break;
      }
      case 'tool.result': {
        const call = byCallId.get(entry.toolCallId);
        if (entry.status === 'error') {
          count(errors, entry.errorHint ?? 'error', entry.ref, position);
        }
        if (call) {
          call.status = entry.status;
          if (entry.errorHint) call.errorHint = entry.errorHint;
          call.resultRef = entry.ref;
          call.resultChars = entry.preview.length;
        }
        break;
      }
      default:
        break;
    }
  }
  return drafts.map(({ turn, kinds }) => ({
    ...turn,
    kind: classifyTurn(kinds, turn.textChars),
  }));
}

/** Head and tail, the middle left out; the format shows the gap by turn number. */
function keepTurns(turns: readonly RunMapTurn[], keep: number): RunMapTurn[] {
  if (turns.length <= keep) return [...turns];
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return [...turns.slice(0, head), ...(tail > 0 ? turns.slice(-tail) : [])];
}

const capRefs = <T extends { refs: string[] }>(
  entries: readonly T[],
  maxRefs: number,
): T[] =>
  entries.map((entry) => ({ ...entry, refs: entry.refs.slice(0, maxRefs) }));

/**
 * Compiles the map of a timeline. Pure and deterministic: the same timeline
 * gives the same map. Refs are the timeline's own. The result is shrunk to
 * `caps.maxTotalChars` of rendered text, identifiers first, then refs per
 * key, then the middle turns.
 */
export function compileRunMap(
  timeline: Pick<RunTimeline, 'entries'>,
  options: CompileRunMapOptions = {},
): RunMap {
  const caps: RunMapCaps = { ...DEFAULT_RUN_MAP_CAPS, ...options.caps };
  const { entries } = timeline;
  const tools = new Map<string, IndexDraft>();
  const errors = new Map<string, IndexDraft>();
  const fingerprints = new Map<string, IndexDraft>();
  const allTurns = draftTurns(entries, caps, tools, errors, fingerprints);
  const extracted = extractIdentifiers(entries, caps);

  let maxTurns = Math.min(allTurns.length, caps.maxTurns);
  let maxRefs = caps.maxRefsPerKey;
  let maxIdentifiers = caps.maxIdentifiers;
  // The last resorts, once the turns are down to their floor: the calls on
  // the turns kept, then the index keys, then the phases.
  let maxToolsPerTurn = caps.maxToolsPerTurn;
  let maxIndexKeys = caps.maxIndexKeys;
  let maxPhases = caps.maxPhases;
  const build = (): RunMap => {
    const turns = keepTurns(allTurns, maxTurns).map((turn) =>
      turn.tools.length <= maxToolsPerTurn
        ? turn
        : {
            ...turn,
            tools: turn.tools.slice(0, maxToolsPerTurn),
            toolsOmitted:
              turn.toolsOmitted + turn.tools.length - maxToolsPerTurn,
          },
    );
    const refCaps = { maxIndexKeys, maxRefsPerKey: maxRefs };
    const identifiers: RunMapIdentifier[] = capRefs(
      extracted.identifiers.slice(0, maxIdentifiers),
      maxRefs,
    );
    return {
      v: 1,
      threadId: entries[0]?.threadId ?? '',
      turns,
      turnsTotal: allTurns.length,
      phases: maxPhases > 0 ? derivePhases(allTurns, maxPhases) : [],
      tools: indexFrom(tools, refCaps),
      errors: indexFrom(errors, refCaps),
      fingerprints: indexFrom(fingerprints, refCaps, 2),
      identifiers,
      stats: {
        chars: 0,
        truncated: false,
        identifiersTotal: extracted.total,
        turnsKept: turns.length,
      },
    };
  };

  let map = build();
  let chars = formatRunMap(map).length;
  for (;;) {
    if (chars <= caps.maxTotalChars) break;
    if (maxIdentifiers > 0) {
      maxIdentifiers = Math.floor(maxIdentifiers * SHRINK);
    } else if (maxRefs > 1) {
      maxRefs = Math.max(1, Math.floor(maxRefs * SHRINK));
    } else if (maxTurns > MIN_TURNS) {
      maxTurns = Math.max(MIN_TURNS, Math.floor(maxTurns * SHRINK));
    } else if (maxToolsPerTurn > 0) {
      maxToolsPerTurn = Math.floor(maxToolsPerTurn * SHRINK);
    } else if (maxIndexKeys > 0) {
      maxIndexKeys = Math.floor(maxIndexKeys * SHRINK);
    } else if (maxPhases > 0) {
      maxPhases = 0;
    } else {
      break;
    }
    map = build();
    chars = formatRunMap(map).length;
  }
  const truncated =
    map.turns.length < allTurns.length ||
    map.identifiers.length < extracted.total ||
    maxRefs < caps.maxRefsPerKey ||
    map.turns.some((turn) => turn.toolsOmitted > 0) ||
    maxPhases < caps.maxPhases ||
    [tools, errors, fingerprints].some((index) => index.size > maxIndexKeys);
  return { ...map, stats: { ...map.stats, chars, truncated } };
}
