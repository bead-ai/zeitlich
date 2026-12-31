import { compileRunMap } from '../run-map/compile.ts';
import { formatRunMap } from '../run-map/format.ts';
import type { RunMap } from '../run-map/types.ts';
import { createMemoryLruCache } from '../run-timeline/cache.ts';
import {
  formatEntries,
  formatExpandResult,
  formatReadResult,
  wrapUntrusted,
} from '../run-timeline/format.ts';
import {
  expandEntries,
  expandEntriesArgsSchema,
  MAX_SEARCH_HITS,
  readRunArgsSchema,
  readTimeline,
  type SearchRunHit,
  searchRunArgsSchema,
  searchTimeline,
} from '../run-timeline/retrieval.ts';
import type { RunTimeline } from '../run-timeline/types.ts';
import { itemKey } from '../sidecar/items.ts';
import type { SidecarRecord } from '../sidecar/record.ts';
import {
  MAX_FINDING_SUBJECT_CHARS,
  RUN_FINDING_SEVERITIES,
  type RunAnalysis,
  type RunFindingEvidence,
  type RunIndexQuery,
  type RunSummary,
} from '../sidecar/types.ts';
import {
  type ExecutionSpan,
  executionSpans,
  prefixesByWriter,
  renderExecutionSpans,
  renderRequestPrefix,
} from './executions.ts';
import { traceRunGroupItems } from './item-trail.ts';
import {
  renderAnalysis,
  renderExecutions,
  renderGroup,
  renderHits,
  renderIndexHits,
  renderItemTrail,
  renderItemTrails,
  renderSidecarEntries,
  renderSummary,
  renderThinkingAggregate,
  type TurnRefs,
} from './render.ts';
import { locateByQuestion, summariseTimeline } from './summarise.ts';
import type {
  MemberTimeline,
  RunGroup,
  RunGroupMember,
  RunInspectDeps,
} from './types.ts';
import { listExecutions, MAX_LIST_LIMIT } from './visibility.ts';

import type { WorkflowExecutionStatusName } from '@temporalio/client';
import { z } from 'zod';

export type RunInspectResult =
  { ok: true; data: unknown; text: string } | { ok: false; refusal: string };

/** One tool, before any transport: a zod shape and a handler. */
export interface RunInspectTool<Shape extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  inputSchema: Shape;
  handler(args: z.infer<z.ZodObject<Shape>>): Promise<RunInspectResult>;
}

export type RunInspectToolDefinition = Omit<RunInspectTool, 'handler'>;

const AGENT_STATUSES = [
  'RUNNING',
  'WAITING_FOR_INPUT',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;
const EXECUTION_STATUSES = [
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'TERMINATED',
  'CONTINUED_AS_NEW',
  'TIMED_OUT',
] as const satisfies readonly WorkflowExecutionStatusName[];

const MAX_QUESTION_CHARS = 500;
const DEFAULT_ANSWER_ENTRIES = 8;
const MAX_ANSWER_ENTRIES = 20;
const HITS_PER_TERM = 5;
const DEFAULT_HITS_PER_MEMBER = 20;
const SUMMARY_CACHE_ENTRIES = 32;
const DEFAULT_PROMPT_CHARS = 30_000;

const threadIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9._:-]+$/);

const groupShape = {
  threadId: threadIdSchema
    .optional()
    .describe(
      'A thread of the group: its root, or any subagent thread. The group is found from it.',
    ),
  threadKey: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('The thread key (namespace) when it is not the default.'),
  workflowId: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe(
      'Instead of a thread: a Temporal workflow id of any execution in the group. Its thread is looked up, then the group.',
    ),
  runId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('With workflowId: the run; the latest run when omitted.'),
  groupRunId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      'Instead of a thread or a workflow: the group id, the run id of the execution that opened the group (list_agent_runs gives it as groupRunId; a run group link carries it after /groups/).',
    ),
};

const memberShape = {
  memberThreadId: threadIdSchema
    .optional()
    .describe(
      "Which of the group's threads; the root thread when omitted. describe_run_group lists them.",
    ),
};

const turnNumber = z.number().int().min(1).max(1_000_000);

const isoDate = z
  .string()
  .max(40)
  .refine((value) => !Number.isNaN(Date.parse(value)), 'an ISO 8601 date');

type GroupArgs = z.infer<z.ZodObject<typeof groupShape>>;
type MemberArgs = z.infer<z.ZodObject<typeof memberShape>>;

const isCancellation = (error: unknown): boolean =>
  error instanceof Error && error.name === 'AbortError';

const refusal = (text: string): RunInspectResult => ({
  ok: false,
  refusal: text,
});
const ok = (data: unknown, text: string): RunInspectResult => ({
  ok: true,
  data,
  text,
});
const memberRef = (member: RunGroupMember) => ({
  threadKey: member.threadKey,
  threadId: member.threadId,
  role: member.role,
});

/** A recorded analysis describes the thread as it stands when its counts match. */
function isCurrent(analysis: RunAnalysis, timeline: RunTimeline): boolean {
  return analysis.counts?.messages === timeline.counts.messages;
}

/**
 * The analysis on the thread's own state describes the thread as it stood
 * when its last session ended; a session that continued it since has
 * replaced it at its own exit. Without counts (the final call's map failed)
 * it is taken as it is.
 */
function sidecarAnalysisOf(read: MemberTimeline): RunAnalysis | undefined {
  const analysis = read.sidecar?.analysis;
  if (!analysis) return undefined;
  return !analysis.counts || isCurrent(analysis, read.timeline)
    ? analysis
    : undefined;
}

function turnRefsOf(timeline: RunTimeline): TurnRefs {
  const spans = new Map<number, { fromRef: string; toRef: string }>();
  for (const entry of timeline.entries) {
    if (entry.turn === undefined) continue;
    const span = spans.get(entry.turn);
    if (span) span.toRef = entry.ref;
    else spans.set(entry.turn, { fromRef: entry.ref, toRef: entry.ref });
  }
  return (turn) => spans.get(turn);
}

/** Evidence no quote placed gets its turn's entries, so every finding can be looked up. */
function withTurnSpans(analysis: RunAnalysis, turnRefs: TurnRefs): RunAnalysis {
  return {
    ...analysis,
    findings: analysis.findings.map((finding) => ({
      ...finding,
      evidence: spanned(finding.evidence, turnRefs),
    })),
    ...(analysis.reviewNotes && {
      reviewNotes: analysis.reviewNotes.map((note) => ({
        ...note,
        evidence: spanned(note.evidence, turnRefs),
      })),
    }),
  };
}

const spanned = (
  evidence: readonly RunFindingEvidence[],
  turnRefs: TurnRefs,
): RunFindingEvidence[] =>
  evidence.map((item) => {
    const turnSpan = item.ref ? undefined : turnRefs(item.turn);
    return turnSpan ? { ...item, turnSpan } : item;
  });

const lastTurnOf = (timeline: RunTimeline): number =>
  timeline.entries.reduce((last, entry) => Math.max(last, entry.turn ?? 0), 0);

/** A hit in what the sidecar wrote: a turn note, a finding, or a review note. */
export interface SidecarSearchHit {
  kind: 'summary' | 'finding' | 'review';
  fromTurn?: number;
  toTurn?: number;
  preview: string;
}

const SIDECAR_PREVIEW_CHARS = 200;

function searchSidecar(
  record: SidecarRecord | undefined,
  pattern: string,
  maxHits: number,
): { hits: SidecarSearchHit[]; matchCount: number } {
  if (!record) return { hits: [], matchCount: 0 };
  const needle = pattern.toLowerCase();
  const hits: SidecarSearchHit[] = [];
  let matchCount = 0;
  // One hit per note or finding, previewed from the first of its texts that matches.
  const consider = (
    texts: readonly (string | undefined)[],
    hit: Omit<SidecarSearchHit, 'preview'>,
  ): void => {
    for (const text of texts) {
      const at = text?.toLowerCase().indexOf(needle) ?? -1;
      if (text === undefined || at === -1) continue;
      matchCount++;
      if (hits.length >= maxHits) return;
      const start = Math.max(0, at - Math.floor(SIDECAR_PREVIEW_CHARS / 4));
      const end = Math.min(text.length, start + SIDECAR_PREVIEW_CHARS);
      hits.push({
        ...hit,
        preview: `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`,
      });
      return;
    }
  };
  const labelled = (
    category: string | undefined,
    subject: string | undefined,
    summary: string,
  ): string =>
    `${[category, subject && `[${subject}]`].filter(Boolean).join(' ')}${category || subject ? ': ' : ''}${summary}`;
  for (const entry of record.entries) {
    consider(
      [
        entry.text,
        entry.found,
        ...(entry.problems ?? []).map((problem) =>
          labelled(problem.category, problem.subject, problem.summary),
        ),
        entry.refs?.join(', '),
      ],
      { kind: 'summary', fromTurn: entry.fromTurn, toTurn: entry.toTurn },
    );
  }
  const turnSpan = (evidence: readonly { turn: number }[]) => {
    const turns = evidence.map((item) => item.turn);
    return turns.length > 0
      ? { fromTurn: Math.min(...turns), toTurn: Math.max(...turns) }
      : {};
  };
  const quotes = (evidence: readonly { quote?: string }[]) =>
    evidence.map((item) => item.quote);
  for (const finding of record.analysis?.findings ?? []) {
    consider(
      [
        labelled(finding.category, finding.subject, finding.summary),
        ...quotes(finding.evidence),
      ],
      { kind: 'finding', ...turnSpan(finding.evidence) },
    );
  }
  for (const note of record.analysis?.reviewNotes ?? []) {
    consider(
      [
        labelled(undefined, note.subject, note.summary),
        ...quotes(note.evidence),
      ],
      { kind: 'review', ...turnSpan(note.evidence) },
    );
  }
  return { hits, matchCount };
}

export function renderSidecarHits(hits: readonly SidecarSearchHit[]): string {
  return hits
    .map((hit) => {
      const range =
        hit.fromTurn === undefined
          ? ''
          : ` t${hit.fromTurn}${hit.toTurn !== undefined && hit.toTurn !== hit.fromTurn ? `-t${hit.toTurn}` : ''}`;
      return `[${hit.kind}${range}] ${wrapUntrusted(hit.preview)}`;
    })
    .join('\n');
}

function summaryCacheKey(
  member: RunGroupMember,
  timeline: RunTimeline,
): string {
  return `summary/${member.threadKey}/${member.threadId}/${timeline.stats.fingerprint ?? timeline.counts.messages}`;
}

function sectionOfMap(map: RunMap, section: string): RunMap {
  switch (section) {
    case 'turns':
      return {
        ...map,
        phases: [],
        tools: [],
        errors: [],
        fingerprints: [],
        identifiers: [],
      };
    case 'phases':
      return {
        ...map,
        turns: [],
        tools: [],
        errors: [],
        fingerprints: [],
        identifiers: [],
      };
    case 'tools':
      return { ...map, turns: [], phases: [], errors: [], identifiers: [] };
    case 'errors':
      return {
        ...map,
        turns: [],
        phases: [],
        tools: [],
        fingerprints: [],
        identifiers: [],
      };
    case 'identifiers':
      return {
        ...map,
        turns: [],
        phases: [],
        tools: [],
        errors: [],
        fingerprints: [],
      };
    default:
      return map;
  }
}

/** The group tools, each reading through the deps; missing deps answer a refusal that names them. */
export function createRunInspectTools(deps: RunInspectDeps): RunInspectTool[] {
  const summaries = createMemoryLruCache<RunSummary>({
    maxEntries: SUMMARY_CACHE_ENTRIES,
  });

  const locate = async (
    args: GroupArgs,
  ): Promise<{ group: RunGroup } | { refusal: string }> => {
    if (!args.threadId && !args.workflowId && !args.groupRunId) {
      return { refusal: 'Name a threadId, a workflowId or a groupRunId.' };
    }
    const located = await deps.locator.locate({
      ...(args.groupRunId && { groupRunId: args.groupRunId }),
      ...(args.threadId && { threadId: args.threadId }),
      ...(args.threadKey && { threadKey: args.threadKey }),
      ...(args.workflowId && {
        execution: args.runId
          ? { workflowId: args.workflowId, runId: args.runId }
          : { workflowId: args.workflowId },
      }),
    });
    if (!located.found) {
      return { refusal: `${located.reason}: ${located.detail}` };
    }
    return { group: located.group };
  };

  const membersOf = (
    group: RunGroup,
    args: MemberArgs,
    all: boolean,
  ): RunGroupMember[] | { refusal: string } => {
    if (args.memberThreadId) {
      const member = group.members.find(
        (m) => m.threadId === args.memberThreadId,
      );
      return member
        ? [member]
        : {
            refusal: `thread ${args.memberThreadId} is not in this group; its threads are ${group.members.map((m) => m.threadId).join(', ')}`,
          };
    }
    return all ? group.members : [group.members[0]];
  };

  /** A recorded analysis of one of the member's writers, latest first. */
  const recordedAnalysis = async (
    member: RunGroupMember,
  ): Promise<RunAnalysis | null> => {
    if (!deps.index) return null;
    for (const writer of [...member.writers].reverse()) {
      const analysis = await deps.index.read(writer.execution);
      if (analysis) return analysis;
    }
    return null;
  };

  const mapOf = async (
    read: MemberTimeline,
  ): Promise<{
    map: RunMap;
    source: 'sidecar' | 'recorded' | 'compiled';
  }> => {
    const { member, timeline } = read;
    const sidecar = sidecarAnalysisOf(read);
    if (sidecar?.map && sidecar.counts) {
      return { map: sidecar.map, source: 'sidecar' };
    }
    const recorded = await recordedAnalysis(member);
    if (recorded?.map && isCurrent(recorded, timeline)) {
      return { map: recorded.map, source: 'recorded' };
    }
    return {
      map: compileRunMap(timeline, {
        ...(deps.mapCaps && { caps: deps.mapCaps }),
      }),
      source: 'compiled',
    };
  };

  /** The thread an analysis from the index describes, where it can still be read. */
  const threadOf = async (
    analysis: RunAnalysis,
  ): Promise<MemberTimeline | undefined> => {
    try {
      const located = await locate(analysis.thread);
      if ('refusal' in located) return undefined;
      const member = located.group.members.find(
        (candidate) => candidate.threadId === analysis.thread.threadId,
      );
      return member && (await deps.timelines.read(member));
    } catch (error) {
      // The analysis itself is in hand; only what the thread adds is lost.
      if (isCancellation(error)) throw error;
      return undefined;
    }
  };

  /**
   * A recorded analysis carries no map; its thread compiles one while it
   * still stands as the analysis saw it.
   */
  const withMap = async (
    analysis: RunAnalysis,
    read: MemberTimeline,
  ): Promise<RunAnalysis> => {
    if (analysis.map || !isCurrent(analysis, read.timeline)) return analysis;
    try {
      return { ...analysis, map: (await mapOf(read)).map };
    } catch (error) {
      if (isCancellation(error)) throw error;
      return analysis;
    }
  };

  const summaryOf = async (
    read: MemberTimeline,
    map: RunMap,
    compute: boolean,
  ): Promise<{
    summary: RunSummary;
    source: 'sidecar' | 'recorded' | 'model';
  } | null> => {
    const { member, timeline } = read;
    const sidecar = sidecarAnalysisOf(read);
    if (sidecar?.summary) {
      return { summary: sidecar.summary, source: 'sidecar' };
    }
    const recorded = await recordedAnalysis(member);
    if (recorded?.summary && isCurrent(recorded, timeline)) {
      return { summary: recorded.summary, source: 'recorded' };
    }
    const key = summaryCacheKey(member, timeline);
    const cached = await summaries.get(key);
    if (cached) return { summary: cached, source: 'model' };
    if (!compute || !deps.textModel) return null;
    const summary = await summariseTimeline(deps.textModel, {
      timeline,
      map,
      label: `thread ${member.threadId}`,
    });
    await summaries.set(key, summary);
    return { summary, source: 'model' };
  };

  const sidecarEntriesOf = (read: MemberTimeline) =>
    read.sidecar && read.sidecar.entries.length > 0
      ? read.sidecar.entries
      : undefined;

  const describeTool: RunInspectTool<typeof groupShape> = {
    name: 'describe_run_group',
    title: 'Describe a run group',
    description:
      'The conversation a thread or an execution belongs to: its root thread, every execution that wrote it (a continued conversation spans several), and the subagent executions those started with their own threads. ' +
      'Start here: it names the threads the other tools take as memberThreadId, and says what it could not look at (past retention, no Temporal client).',
    inputSchema: groupShape,
    handler: async (args) => {
      const located = await locate(args);
      if ('refusal' in located) return refusal(located.refusal);
      return ok(located.group, renderGroup(located.group));
    },
  };

  const mapShape = {
    ...groupShape,
    ...memberShape,
    section: z
      .enum(['all', 'turns', 'phases', 'tools', 'errors', 'identifiers'])
      .optional()
      .describe('One part of the map, or all of it (default).'),
    fromTurn: turnNumber
      .optional()
      .describe(
        'Map only the turns from this one on, in full: the map of a long run leaves its middle turns out.',
      ),
    toTurn: turnNumber
      .optional()
      .describe(
        'With or without fromTurn: map only the turns through this one.',
      ),
  };
  const mapTool: RunInspectTool<typeof mapShape> = {
    name: 'map_run_group',
    title: 'Map a run',
    description:
      'A compressed map of one thread of the group: one line per turn with the tools it called, their status and result size, then the phases (explore, act, verify, report), and indexes of tools, errors, repeated calls and identifiers (paths, urls, ids) by timeline ref. ' +
      'When the sidecar analyser ran beside the agent, its note on what each turn did follows the map, with the refs its turns span. ' +
      'Read it before searching: it says where things are without reading the text. Refs like e12 go to read_run_group and expand_run_group_entries. ' +
      'A long run’s map leaves its middle turns out, saying which: fromTurn and toTurn map a range of them in full. ' +
      'A thread several executions wrote (a run continued after the user answered) starts with each execution’s turns and the human message that opened them.',
    inputSchema: mapShape,
    handler: async (args) => {
      const located = await locate(args);
      if ('refusal' in located) return refusal(located.refusal);
      const members = membersOf(located.group, args, false);
      if ('refusal' in members) return refusal(members.refusal);
      const member = members[0];
      const read = await deps.timelines.read(member);
      const lastTurn = lastTurnOf(read.timeline);
      const fromTurn = args.fromTurn ?? 1;
      const toTurn = Math.min(args.toTurn ?? lastTurn, lastTurn);
      const ranged = args.fromTurn !== undefined || args.toTurn !== undefined;
      if (ranged && fromTurn > toTurn) {
        return refusal(
          `thread ${member.threadId} has turns t1-t${lastTurn}; none is in t${fromTurn}-t${args.toTurn ?? lastTurn}`,
        );
      }
      // A recorded map was cut to fit the whole run, so a range compiles its own.
      const { map, source } = ranged
        ? {
            map: compileRunMap(
              {
                entries: read.timeline.entries.filter(
                  (entry) =>
                    entry.turn !== undefined &&
                    entry.turn >= fromTurn &&
                    entry.turn <= toTurn,
                ),
              },
              { ...(deps.mapCaps && { caps: deps.mapCaps }) },
            ),
            source: 'compiled' as const,
          }
        : await mapOf(read);
      const shown = sectionOfMap(map, args.section ?? 'all');
      const entries = sidecarEntriesOf(read)?.filter(
        (entry) =>
          !ranged || (entry.toTurn >= fromTurn && entry.fromTurn <= toTurn),
      );
      const spans = executionSpans(member.writers, read.timeline);
      const text = [
        ...(spans.length > 1 ? [renderExecutionSpans(spans)] : []),
        ...(ranged ? [`turns t${fromTurn}-t${toTurn} of ${lastTurn}`] : []),
        formatRunMap(shown, { wrap: wrapUntrusted }),
      ].join('\n');
      return ok(
        {
          member: memberRef(member),
          source,
          executions: spans,
          map,
          ...(entries && entries.length > 0 && { entries }),
        },
        entries && entries.length > 0 && (args.section ?? 'all') === 'all'
          ? `${text}\nsummaries:\n${renderSidecarEntries(entries, turnRefsOf(read.timeline))}`
          : text,
      );
    },
  };

  const summariseShape = { ...groupShape, ...memberShape };
  const summariseTool: RunInspectTool<typeof summariseShape> = {
    name: 'summarise_run_group',
    title: 'Summarise a run',
    description:
      'A short summary of one thread of the group, written by a model: what was asked, what the agent did, how it ended, and one entry per phase with the turns it spans. ' +
      'Uses the summary the sidecar analyser left on the thread, else the one recorded in the run index, else asks the configured model once and keeps the answer. The data carries the sidecar’s per-turn notes when it ran.',
    inputSchema: summariseShape,
    handler: async (args) => {
      const located = await locate(args);
      if ('refusal' in located) return refusal(located.refusal);
      const members = membersOf(located.group, args, false);
      if ('refusal' in members) return refusal(members.refusal);
      const member = members[0];
      const read = await deps.timelines.read(member);
      if (read.timeline.entries.length === 0) {
        return refusal(`thread ${member.threadId} has no readable messages`);
      }
      const { map } = await mapOf(read);
      const found = await summaryOf(read, map, true);
      if (!found) {
        return refusal(
          'No recorded summary, and this server was created without a text model to write one.',
        );
      }
      const entries = sidecarEntriesOf(read);
      return ok(
        {
          member: memberRef(member),
          source: found.source,
          summary: found.summary,
          ...(entries && { entries }),
        },
        entries
          ? `${renderSummary(found.summary)}\nturns:\n${renderSidecarEntries(entries, turnRefsOf(read.timeline))}`
          : renderSummary(found.summary),
      );
    },
  };

  const askShape = {
    ...groupShape,
    ...memberShape,
    question: z
      .string()
      .min(1)
      .max(MAX_QUESTION_CHARS)
      .describe('What you want to know about the run.'),
    maxEntries: z
      .number()
      .int()
      .min(1)
      .max(MAX_ANSWER_ENTRIES)
      .optional()
      .describe(
        `Entries returned in full per thread (default ${DEFAULT_ANSWER_ENTRIES}).`,
      ),
  };
  const askTool: RunInspectTool<typeof askShape> = {
    name: 'ask_run_group',
    title: 'Ask where a run answers a question',
    description:
      'Points at the part of the run that answers a question: a model reads the map (and the summary and the sidecar’s per-turn notes, when they exist), names the refs and the terms worth searching for, and the tool returns those entries in full together with the literal hits. One model call per thread; without memberThreadId every thread of the group is asked. ' +
      'For a literal you already know, search_run_group is cheaper.',
    inputSchema: askShape,
    handler: async (args) => {
      if (!deps.textModel) {
        return refusal(
          'ask_run_group needs a text model; this server was created without one.',
        );
      }
      const located = await locate(args);
      if ('refusal' in located) return refusal(located.refusal);
      const members = membersOf(located.group, args, true);
      if ('refusal' in members) return refusal(members.refusal);
      const maxEntries = args.maxEntries ?? DEFAULT_ANSWER_ENTRIES;
      const answers: {
        member: ReturnType<typeof memberRef>;
        rationale: string;
        terms: string[];
        hits: SearchRunHit[];
        entries: ReturnType<typeof expandEntries>['entries'];
        truncated: boolean;
      }[] = [];
      const texts: string[] = [];
      for (const member of members) {
        const read = await deps.timelines.read(member);
        const { timeline } = read;
        if (timeline.entries.length === 0) continue;
        const { map } = await mapOf(read);
        const summary = (await summaryOf(read, map, false))?.summary;
        const entries = sidecarEntriesOf(read);
        const location = await locateByQuestion(deps.textModel, {
          question: args.question,
          map,
          ...(summary && { summary }),
          ...(entries && { entries }),
          label: `thread ${member.threadId}`,
        });
        const hits: SearchRunHit[] = [];
        for (const term of location.literalTerms) {
          hits.push(
            ...searchTimeline(timeline.entries, {
              pattern: term,
              maxHits: HITS_PER_TERM,
            }).hits,
          );
        }
        const refs = [
          ...new Set([...location.refs, ...hits.map((hit) => hit.ref)]),
        ].slice(0, maxEntries);
        const expanded =
          refs.length > 0
            ? expandEntries(timeline.entries, { refs })
            : { entries: [], missing: [], truncated: false };
        answers.push({
          member: memberRef(member),
          rationale: location.rationale,
          terms: location.literalTerms,
          hits,
          entries: expanded.entries,
          truncated: expanded.truncated,
        });
        texts.push(
          [
            `=== thread ${member.threadId} ===`,
            `where to look: ${wrapUntrusted(location.rationale)}`,
            hits.length > 0 ? `hits:\n${renderHits(hits)}` : 'hits: none',
            expanded.entries.length > 0
              ? `entries:\n${formatEntries(expanded.entries)}`
              : 'entries: none',
            expanded.truncated ? '(text cut to fit the budget)' : undefined,
          ]
            .filter((line) => line !== undefined)
            .join('\n'),
        );
      }
      if (answers.length === 0)
        return refusal('no thread of the group has readable messages');
      return ok({ question: args.question, answers }, texts.join('\n'));
    },
  };

  const searchShape = {
    ...groupShape,
    ...memberShape,
    ...searchRunArgsSchema.shape,
    maxHits: z
      .number()
      .int()
      .min(1)
      .max(MAX_SEARCH_HITS)
      .optional()
      .describe(
        `Hits returned per thread (default ${DEFAULT_HITS_PER_MEMBER}); matchCount always says how many there are.`,
      ),
  };
  const searchTool: RunInspectTool<typeof searchShape> = {
    name: 'search_run_group',
    title: 'Search a run group',
    description:
      "Finds a literal substring (a tool name, an error, a file name, an id, a phrase) in the group's threads, case-insensitively, and returns the matching entries' refs with a preview around each hit. Every thread of the group unless memberThreadId narrows it. " +
      'What the sidecar analyser wrote about a thread (its per-turn notes with what they found and the problems they recorded, its findings and its review notes with their subjects and quotes) is searched too, and reported by turn range. A review-note hit is labeled [review].',
    inputSchema: searchShape,
    handler: async (args) => {
      const located = await locate(args);
      if ('refusal' in located) return refusal(located.refusal);
      const members = membersOf(located.group, args, true);
      if ('refusal' in members) return refusal(members.refusal);
      const results: (ReturnType<typeof searchTimeline> & {
        member: ReturnType<typeof memberRef>;
        sidecarHits?: ReturnType<typeof searchSidecar>['hits'];
        sidecarMatchCount?: number;
      })[] = [];
      let matchCount = 0;
      const maxHits = args.maxHits ?? DEFAULT_HITS_PER_MEMBER;
      for (const member of members) {
        const read = await deps.timelines.read(member);
        const result = searchTimeline(read.timeline.entries, {
          pattern: args.pattern,
          ...(args.kinds && { kinds: args.kinds }),
          maxHits,
        });
        const sidecar = searchSidecar(read.sidecar, args.pattern, maxHits);
        matchCount += result.matchCount;
        results.push({
          member: memberRef(member),
          ...result,
          ...(read.sidecar && {
            sidecarHits: sidecar.hits,
            sidecarMatchCount: sidecar.matchCount,
          }),
        });
      }
      const text = results
        .map((result) =>
          [
            `=== thread ${result.member.threadId}: ${result.matchCount} matching entries ===`,
            result.hits.length > 0 ? renderHits(result.hits) : undefined,
            result.matchCount > result.hits.length
              ? `(${result.matchCount - result.hits.length} more not shown)`
              : undefined,
            result.sidecarHits && result.sidecarHits.length > 0
              ? `sidecar: ${result.sidecarMatchCount} matching notes\n${renderSidecarHits(result.sidecarHits)}`
              : undefined,
          ]
            .filter((line) => line !== undefined)
            .join('\n'),
        )
        .join('\n');
      return ok({ pattern: args.pattern, matchCount, members: results }, text);
    },
  };

  const readShape = {
    ...groupShape,
    ...memberShape,
    ...readRunArgsSchema.shape,
    fromRef: readRunArgsSchema.shape.fromRef.optional(),
    fromTurn: turnNumber
      .optional()
      .describe(
        'Instead of fromRef: start at this turn’s assistant message, as a finding or a turn note numbers it (t12 is 12).',
      ),
  };
  const readTool: RunInspectTool<typeof readShape> = {
    name: 'read_run_group',
    title: 'Read a run in order',
    description:
      'Reads the entries of one thread of the group in order from a ref or from a turn, from the start (e0) when neither is named. Long fields are truncated; expand_run_group_entries returns them in full.',
    inputSchema: readShape,
    handler: async (args) => {
      const located = await locate(args);
      if ('refusal' in located) return refusal(located.refusal);
      const members = membersOf(located.group, args, false);
      if ('refusal' in members) return refusal(members.refusal);
      const member = members[0];
      const { timeline } = await deps.timelines.read(member);
      if (args.fromRef !== undefined && args.fromTurn !== undefined) {
        return refusal('Name a fromRef or a fromTurn, not both.');
      }
      const fromRef =
        args.fromTurn === undefined
          ? (args.fromRef ?? 'e0')
          : timeline.entries.find((entry) => entry.turn === args.fromTurn)?.ref;
      if (fromRef === undefined) {
        return refusal(
          `thread ${member.threadId} has turns t1-t${lastTurnOf(timeline)}; t${args.fromTurn} is not one of them`,
        );
      }
      const result = readTimeline(timeline.entries, {
        fromRef,
        ...(args.count !== undefined && { count: args.count }),
        ...(args.maxChars !== undefined && { maxChars: args.maxChars }),
      });
      return ok(
        {
          member: memberRef(member),
          entriesTotal: timeline.entries.length,
          ...result,
        },
        formatReadResult(result),
      );
    },
  };

  const expandShape = {
    ...groupShape,
    ...memberShape,
    ...expandEntriesArgsSchema.shape,
  };
  const expandTool: RunInspectTool<typeof expandShape> = {
    name: 'expand_run_group_entries',
    title: 'Expand run entries',
    description:
      'Returns the named entries of one thread of the group with their full text.',
    inputSchema: expandShape,
    handler: async (args) => {
      const located = await locate(args);
      if ('refusal' in located) return refusal(located.refusal);
      const members = membersOf(located.group, args, false);
      if ('refusal' in members) return refusal(members.refusal);
      const member = members[0];
      const { timeline } = await deps.timelines.read(member);
      const result = expandEntries(timeline.entries, {
        refs: args.refs,
        ...(args.maxChars !== undefined && { maxChars: args.maxChars }),
      });
      return ok(
        { member: memberRef(member), ...result },
        formatExpandResult(result),
      );
    },
  };

  const findShape = {
    query: z
      .string()
      .max(500)
      .optional()
      .describe(
        'A raw Temporal visibility query; the other filters are ANDed to it.',
      ),
    workflowType: z.string().max(200).optional(),
    workflowId: z
      .string()
      .max(512)
      .optional()
      .describe('Every run of one workflow id.'),
    parentWorkflowId: z
      .string()
      .max(512)
      .optional()
      .describe('With parentRunId: the children of one execution.'),
    parentRunId: z.string().max(128).optional(),
    agentStatus: z.enum(AGENT_STATUSES).optional(),
    executionStatus: z.enum(EXECUTION_STATUSES).optional(),
    startedAfter: isoDate.optional(),
    startedBefore: isoDate.optional(),
    limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional(),
  };
  const findTool: RunInspectTool<typeof findShape> = {
    name: 'find_runs',
    title: 'Find runs',
    description:
      'Lists Temporal executions from visibility: by workflow type, agent status, execution status, start time, parent execution, or a raw query. Each result is a workflow id and run id the group tools take.',
    inputSchema: findShape,
    handler: async (args) => {
      if (!deps.client) {
        return refusal(
          'find_runs needs a Temporal client; this server was created without one.',
        );
      }
      if (
        (args.parentWorkflowId === undefined) !==
        (args.parentRunId === undefined)
      ) {
        return refusal('parentWorkflowId and parentRunId go together.');
      }
      const result = await listExecutions(
        deps.client,
        {
          ...(args.query && { query: args.query }),
          ...(args.workflowType && { workflowType: args.workflowType }),
          ...(args.workflowId && { workflowId: args.workflowId }),
          ...(args.parentWorkflowId &&
            args.parentRunId && {
              parent: {
                workflowId: args.parentWorkflowId,
                runId: args.parentRunId,
              },
            }),
          ...(args.agentStatus && { agentStatus: args.agentStatus }),
          ...(args.executionStatus && {
            executionStatus: args.executionStatus,
          }),
          ...(args.startedAfter && { startedAfter: args.startedAfter }),
          ...(args.startedBefore && { startedBefore: args.startedBefore }),
        },
        args.limit,
      );
      return ok(
        result,
        `query: ${result.query || '(all)'}\n${renderExecutions(result.executions)}`,
      );
    },
  };

  const analysisShape = {
    ...groupShape,
    ...memberShape,
    includeMap: z
      .boolean()
      .optional()
      .describe('Also render the recorded map.'),
    part: z
      .enum(['all', 'summary', 'findings', 'turns'])
      .optional()
      .describe(
        'One part after the header: the summary, the findings with the review notes, or the per-turn notes. All of them by default; a long run’s analysis is large.',
      ),
    fromTurn: turnNumber
      .optional()
      .describe('Only the per-turn notes that reach this turn or later.'),
    toTurn: turnNumber
      .optional()
      .describe('Only the per-turn notes that start at this turn or earlier.'),
  };
  const analysisTool: RunInspectTool<typeof analysisShape> = {
    name: 'get_run_analysis',
    title: 'Get a run analysis',
    description:
      'The analysis the sidecar analyser left for a run: the summary, the result the run proposes for each item it was asked about and whether every place in its output states it the same, the findings, what the report dismissed and why, what each turn did, and the map when asked. ' +
      'A finding says what it is about, whether the problem still stood when the run ended or which turn resolved it, the turns and entries it points at, the words it quotes, and as refs the places to look up, each a kind, an id and what it is in. ' +
      'Turns are numbered across the whole thread: the header says which ones this run wrote, and what an earlier run wrote is marked. ' +
      'A quote marked as not found in the run was not in the conversation as recorded: check that finding before relying on it. A finding marked as from a turn note was recorded while the run was going and left out of the final report. ' +
      'With a workflowId it is read from the run index first; otherwise, and without an index, from the thread itself, where the last session that ran the sidecar left it.',
    inputSchema: analysisShape,
    handler: async (args) => {
      if (!args.threadId && !args.workflowId && !args.groupRunId) {
        return refusal('Name a threadId, a workflowId or a groupRunId.');
      }
      let analysis: RunAnalysis | null = null;
      let source: 'index' | 'thread' = 'index';
      let thread: MemberTimeline | undefined;
      if (deps.index && args.workflowId) {
        analysis = await deps.index.read(
          args.runId
            ? { workflowId: args.workflowId, runId: args.runId }
            : { workflowId: args.workflowId },
        );
      }
      if (!analysis) {
        const located = await locate(args);
        if ('refusal' in located) return refusal(located.refusal);
        const members = membersOf(located.group, args, false);
        if ('refusal' in members) return refusal(members.refusal);
        const member = members[0];
        // Asked for an execution, a fallback answers only for that execution:
        // a thread continued since holds a later run's analysis.
        const asked = (candidate: RunAnalysis): boolean =>
          !args.workflowId ||
          (candidate.execution.workflowId === args.workflowId &&
            (!args.runId || candidate.execution.runId === args.runId));
        const read = await deps.timelines.read(member);
        thread = read;
        const onThread = read.sidecar?.analysis;
        if (onThread && asked(onThread)) {
          analysis = onThread;
          source = 'thread';
        } else {
          const recorded = await recordedAnalysis(member);
          if (recorded && asked(recorded)) analysis = recorded;
        }
        if (!analysis) {
          const subject = args.workflowId
            ? `${args.workflowId}${args.runId ? ` / ${args.runId}` : ''}`
            : `thread ${member.threadId}`;
          const latest = onThread
            ? `; the thread's latest analysis is of ${onThread.execution.workflowId} / ${onThread.execution.runId}`
            : '';
          const why =
            !deps.index && !onThread
              ? ' (no run index, and no session ran the sidecar on it)'
              : '';
          return refusal(
            `no analysis is recorded for ${subject}${latest}${why}`,
          );
        }
      }
      thread ??= await threadOf(analysis);
      let turnRefs: TurnRefs | undefined;
      let spans: ExecutionSpan[] | undefined;
      if (thread) {
        turnRefs = turnRefsOf(thread.timeline);
        spans = executionSpans(thread.member.writers, thread.timeline);
        analysis = withTurnSpans(analysis, turnRefs);
        if (args.includeMap) analysis = await withMap(analysis, thread);
      }
      if (args.fromTurn !== undefined || args.toTurn !== undefined) {
        const from = args.fromTurn ?? 1;
        const to = args.toTurn ?? Number.POSITIVE_INFINITY;
        analysis = {
          ...analysis,
          entries: analysis.entries.filter(
            (entry) => entry.toTurn >= from && entry.fromTurn <= to,
          ),
        };
      }
      const part = args.part ?? 'all';
      const { map, ...rest } = analysis;
      return ok(
        {
          source,
          analysis: args.includeMap ? analysis : rest,
          ...(spans && { executions: spans }),
        },
        renderAnalysis(analysis, {
          includeMap: args.includeMap ?? false,
          ...(turnRefs && { turnRefs }),
          ...(spans && { spans }),
          ...(part !== 'all' && { only: part }),
        }),
      );
    },
  };

  const promptShape = {
    ...groupShape,
    ...memberShape,
    part: z
      .enum(['all', 'system', 'tools', 'sidecar'])
      .optional()
      .describe(
        'The system prompt, the tool list, or what the sidecar analyser was told besides; all of them by default.',
      ),
    tool: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('One tool by name: its description and input schema in full.'),
    fullTools: z
      .boolean()
      .optional()
      .describe(
        'Every tool’s description and input schema in full, not one line each.',
      ),
    runId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Only the prompt this execution of the thread sent; with workflowId, also how the thread is found.',
      ),
    fromChar: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Characters of the system prompt to skip, to page a long one.'),
    maxChars: z
      .number()
      .int()
      .min(1000)
      .max(60_000)
      .optional()
      .describe(
        `Characters of the system prompt to return (default ${DEFAULT_PROMPT_CHARS}).`,
      ),
  };
  const promptTool: RunInspectTool<typeof promptShape> = {
    name: 'get_run_prompt',
    title: 'Get the prompt a run was sent',
    description:
      'The system prompt and tools each execution of one thread of the group sent its model, as its latest committed turn sent them, and what its sidecar analyser was told besides. ' +
      'A thread continued with the same prompt shows it once, naming every execution that sent it and the turns each wrote. ' +
      'The tools are one line each unless tool names one or fullTools asks for all. Threads written before they kept their prompt have none to show.',
    inputSchema: promptShape,
    handler: async (args) => {
      const located = await locate(args);
      if ('refusal' in located) return refusal(located.refusal);
      const members = membersOf(located.group, args, false);
      if ('refusal' in members) return refusal(members.refusal);
      const member = members[0];
      const read = await deps.timelines.read(member);
      const spans = executionSpans(member.writers, read.timeline);
      const prefixes = prefixesByWriter(read.requestPrefixes, spans).filter(
        ({ usedBy }) =>
          !args.runId ||
          usedBy.some((span) => span.execution.runId === args.runId),
      );
      if (prefixes.length === 0) {
        return refusal(
          args.runId
            ? `thread ${member.threadId} keeps no prompt that run ${args.runId} sent; its writers are ${spans.map((span) => span.execution.runId).join(', ') || 'unrecorded'}`
            : `thread ${member.threadId} keeps no system prompt or tools: it was written before threads kept them, or by a session that records none`,
        );
      }
      if (
        args.tool &&
        !prefixes.some(({ prefix }) =>
          prefix.tools.some((tool) => tool.name === args.tool),
        )
      ) {
        const names = [
          ...new Set(
            prefixes.flatMap(({ prefix }) =>
              prefix.tools.map((tool) => tool.name),
            ),
          ),
        ];
        return refusal(
          `no tool ${args.tool} was sent; the tools are ${names.join(', ')}`,
        );
      }
      const rendered = prefixes.map(({ fingerprint, prefix, usedBy }) =>
        renderRequestPrefix(fingerprint, prefix, usedBy, {
          part: args.part ?? 'all',
          ...(args.tool && { tool: args.tool }),
          fullTools: args.fullTools ?? false,
          fromChar: args.fromChar ?? 0,
          maxChars: args.maxChars ?? DEFAULT_PROMPT_CHARS,
        }),
      );
      return ok(
        {
          member: memberRef(member),
          executions: spans,
          prompts: prefixes.map(({ fingerprint, usedBy }, index) => ({
            fingerprint,
            usedBy: usedBy.map((span) => span.execution),
            systemChars: rendered[index]?.systemChars,
            truncated: rendered[index]?.truncated,
          })),
        },
        [
          renderExecutionSpans(spans),
          ...rendered.map((prompt) => prompt.text),
        ].join('\n'),
      );
    },
  };

  const searchAnalysesShape = {
    workflowId: z.string().max(512).optional(),
    runId: z.string().max(128).optional(),
    parentWorkflowId: z.string().max(512).optional(),
    parentRunId: z.string().max(128).optional(),
    threadId: threadIdSchema.optional(),
    agentName: z.string().max(200).optional(),
    analysisStatus: z.enum(['complete', 'no_final']).optional(),
    category: z
      .string()
      .max(64)
      .optional()
      .describe('A finding category any finding carries.'),
    minSeverity: z.enum(RUN_FINDING_SEVERITIES).optional(),
    text: z
      .string()
      .max(200)
      .optional()
      .describe(
        'Free text over the recorded summaries, as the host indexes them.',
      ),
    analysedAfter: isoDate.optional(),
    analysedBefore: isoDate.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  };
  const searchAnalysesTool: RunInspectTool<typeof searchAnalysesShape> = {
    name: 'search_run_analyses',
    title: 'Search recorded run analyses',
    description:
      'Finds runs by what their recorded analyses say: a finding category, a severity, an agent, a thread, a time range, or free text over the summaries. The hits name executions the group tools take.',
    inputSchema: searchAnalysesShape,
    handler: async (args) => {
      if (!deps.index) {
        return refusal(
          'search_run_analyses needs a run index; this server was created without one.',
        );
      }
      if (
        (args.parentWorkflowId === undefined) !==
        (args.parentRunId === undefined)
      ) {
        return refusal('parentWorkflowId and parentRunId go together.');
      }
      const query: RunIndexQuery = {
        analysed: true,
        ...(args.workflowId && {
          execution: args.runId
            ? { workflowId: args.workflowId, runId: args.runId }
            : { workflowId: args.workflowId },
        }),
        ...(args.parentWorkflowId &&
          args.parentRunId && {
            parent: {
              workflowId: args.parentWorkflowId,
              runId: args.parentRunId,
            },
          }),
        ...(args.threadId && { threadId: args.threadId }),
        ...(args.agentName && { agentName: args.agentName }),
        ...(args.analysisStatus && { analysisStatus: args.analysisStatus }),
        ...(args.category && { category: args.category }),
        ...(args.minSeverity && { minSeverity: args.minSeverity }),
        ...(args.text && { text: args.text }),
        ...(args.analysedAfter && { analysedAfter: args.analysedAfter }),
        ...(args.analysedBefore && { analysedBefore: args.analysedBefore }),
        ...(args.limit !== undefined && { limit: args.limit }),
      };
      const hits = await deps.index.search(query);
      return ok({ query, hits }, renderIndexHits(hits));
    },
  };

  const thinkingShape = {
    agentName: z
      .string()
      .max(200)
      .optional()
      .describe(
        'One agent; its topics are its own, so a mix of agents mixes topic lists.',
      ),
    workflowId: z
      .string()
      .max(512)
      .optional()
      .describe("Every recorded run of one workflow, such as a test's."),
    groupRunId: z.string().max(512).optional(),
    threadId: threadIdSchema.optional(),
    analysedAfter: isoDate.optional(),
    analysedBefore: isoDate.optional(),
  };
  const thinkingTool: RunInspectTool<typeof thinkingShape> = {
    name: 'aggregate_run_thinking',
    title: 'Where runs spent their reasoning',
    description:
      "Sums what the sidecar's turn notes said the agent's reasoning was about, by topic, over the recorded runs that match: each topic's share pooled over every run's reasoning and averaged per run. Only agents whose sidecar declares thinking topics have any.",
    inputSchema: thinkingShape,
    handler: async (args) => {
      if (!deps.index?.thinking) {
        return refusal(
          'aggregate_run_thinking needs a run index that sums reasoning; this server was created without one.',
        );
      }
      const query: RunIndexQuery = {
        analysed: true,
        ...(args.agentName && { agentName: args.agentName }),
        ...(args.workflowId && {
          execution: { workflowId: args.workflowId },
        }),
        ...(args.groupRunId && { groupRunId: args.groupRunId }),
        ...(args.threadId && { threadId: args.threadId }),
        ...(args.analysedAfter && { analysedAfter: args.analysedAfter }),
        ...(args.analysedBefore && { analysedBefore: args.analysedBefore }),
      };
      const aggregate = await deps.index.thinking(query);
      return ok({ query, aggregate }, renderThinkingAggregate(aggregate));
    },
  };

  const itemShape = {
    ...groupShape,
    item: z
      .string()
      .min(1)
      .max(MAX_FINDING_SUBJECT_CHARS)
      .optional()
      .describe(
        'One item, spelt as a finding subject names it (for example "file <path>"). Without it, the items are listed.',
      ),
  };
  const itemTool: RunInspectTool<typeof itemShape> = {
    name: 'trace_run_item',
    title: 'Trace how an item was concluded',
    description:
      "How the group reached its result on one item it concludes on, such as a checklist entry: the result each thread recorded, every turn note across the group's threads (subagents included) that worked toward the item or raised a problem about it, in the order they happened, and the findings and review notes filed under it. Without an item, lists the items with their results. Only notes of agents whose sidecar declares items name them.",
    inputSchema: itemShape,
    handler: async (args) => {
      if (!args.threadId && !args.workflowId && !args.groupRunId) {
        return refusal('Name a threadId, a workflowId or a groupRunId.');
      }
      const located = await traceRunGroupItems(deps, {
        ...(args.groupRunId && { groupRunId: args.groupRunId }),
        ...(args.threadId && { threadId: args.threadId }),
        ...(args.threadKey && { threadKey: args.threadKey }),
        ...(args.workflowId && {
          execution: args.runId
            ? { workflowId: args.workflowId, runId: args.runId }
            : { workflowId: args.workflowId },
        }),
      });
      if ('refusal' in located) return refusal(located.refusal);
      const { trails } = located;
      if (!args.item) return ok(trails, renderItemTrails(trails));
      const key = itemKey(args.item);
      const trail = trails.items.find(
        (candidate) => itemKey(candidate.item) === key,
      );
      if (!trail) {
        return refusal(
          `no note or result of this group names ${args.item}; ${trails.items.length > 0 ? `it names ${trails.items.map((candidate) => candidate.item).join(', ')}` : 'it names no item'}`,
        );
      }
      return ok(trail, renderItemTrail(trail));
    },
  };

  return [
    describeTool,
    mapTool,
    summariseTool,
    askTool,
    searchTool,
    readTool,
    expandTool,
    findTool,
    analysisTool,
    searchAnalysesTool,
    thinkingTool,
    itemTool,
    promptTool,
  ] as RunInspectTool[];
}

const UNCALLED: RunInspectDeps = {
  locator: { locate: () => Promise.reject(new Error('not callable')) },
  timelines: { read: () => Promise.reject(new Error('not callable')) },
};

/**
 * The tools' names, descriptions and input shapes, for a host that registers
 * them on one server and runs their handlers elsewhere. Building the tools
 * reads none of their deps.
 */
export function runInspectToolDefinitions(): RunInspectToolDefinition[] {
  return createRunInspectTools(UNCALLED).map(
    ({ handler: _handler, ...definition }) => definition,
  );
}
