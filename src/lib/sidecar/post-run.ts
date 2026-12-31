import type { ThreadMode } from '../lifecycle.ts';
import type { SidecarInvoker, SidecarResponse } from '../model/sidecar.ts';
import type { AgentThreadRef } from '../run-reader/find-threads.ts';
import { capText } from '../run-timeline/entry-text.ts';
import type { ThreadSnapshot } from '../thread/cold-store.ts';
import {
  type AgentExecution,
  type ExecutionHandle,
  forkTurnsFrom,
  sameExecution,
  type ThreadLineageWriter,
} from '../thread/lineage.ts';
import type { RequestPrefix } from '../thread/request-prefix.ts';
import type {
  AgentStatus,
  SessionExitReason,
  TokenUsage,
  UsageByModel,
} from '../types.ts';
import { addUsageByModel, sumUsageByModel, toUsageByModel } from '../usage.ts';
import {
  type SidecarGuidance,
  sidecarCategoryIds,
  sidecarNoteFields,
} from './guidance.ts';
import {
  SIDECAR_PROMPT_VERSION,
  SUBMIT_ANALYSIS,
  sidecarFinalInstruction,
  sidecarTurnInstruction,
} from './prompt.ts';
import {
  appendSidecarEntry,
  DEFAULT_SIDECAR_FINAL_MAX_TOKENS,
  DEFAULT_SIDECAR_MAX_ENTRIES,
  DEFAULT_SIDECAR_MAX_TEXT_CHARS,
  findingsFromNotes,
  type SidecarRecord,
  settleFinalReport,
  sidecarContextsFor,
} from './record.ts';
import {
  parseFinalAnalysis,
  parseTurnNote,
  sidecarAnswerText,
} from './schema.ts';
import { thinkingBreakdown } from './thinking.ts';
import {
  SIDECAR_ANALYSIS_TOOL,
  SIDECAR_NOTE_TOOL,
  sidecarAnswer,
} from './tools.ts';
import type { RunAnalysis, RunSummary, SidecarEntry } from './types.ts';

import { ApplicationFailure } from '@temporalio/common';

/**
 * What the host recorded of the execution; wins over the thread's ledger
 * field by field.
 */
export interface PostRunFacts extends Partial<AgentExecution> {
  threadMode?: ThreadMode;
  status?: AgentStatus;
  exitReason?: SessionExitReason;
  /** Turns the execution ran; the thread's own count through it otherwise. */
  turns?: number;
}

export interface AnalyseRecordedRunInput {
  thread: AgentThreadRef;
  /** The thread as read from either tier; `null` when neither holds it. */
  snapshot: Pick<ThreadSnapshot, 'messages' | 'state' | 'adapter'> | null;
  execution: ExecutionHandle;
  facts?: PostRunFacts;
  /** By thread adapter id. */
  invokers: Partial<Record<string, SidecarInvoker>>;
  /**
   * By thread adapter id: the ids of the stored thread's assistant messages,
   * in order. With one for the thread's adapter, the turn notes are written
   * again too; without, the notes the session left are kept.
   */
  assistantMessageIds?: Partial<
    Record<string, (messages: readonly string[]) => string[]>
  >;
  /**
   * The notes the session wrote stand and are sent with the final call, which
   * is then the only call made; needs `assistantMessageIds` to cut them at
   * the run's last turn.
   */
  keepNotes?: boolean;
  /** Defaults to the session's final instruction, with the guidance and checks the run kept. */
  finalInstruction?: string;
  /**
   * What the person asking for this analysis wants it to look at, added to
   * the guidance the run kept for the turn notes and the final call; cut
   * past {@link MAX_REQUESTED_INSTRUCTIONS_CHARS}.
   */
  instructions?: string;
  maxTokens?: number;
}

/** Why a recorded run cannot be analysed. */
export interface RecordedRunRefusal {
  analysed: false;
  reason:
    | 'thread_missing'
    | 'execution_unknown'
    | 'run_open'
    | 'prefix_missing'
    | 'adapter_unsupported';
  detail: string;
}

export type AnalyseRecordedRunResult =
  { analysed: true; analysis: RunAnalysis } | RecordedRunRefusal;

type RecordedRunCheck = Pick<
  AnalyseRecordedRunInput,
  'thread' | 'snapshot' | 'execution' | 'facts'
>;

/**
 * Everything {@link analyseRecordedRun} checks before it calls a model, short
 * of the adapter, so a caller can refuse before it starts one: `null` when the
 * run can be analysed.
 */
export function checkRecordedRun(
  input: RecordedRunCheck,
): RecordedRunRefusal | null {
  const located = locateRecordedRun(input);
  return located.analysed === false ? located : null;
}

function locateRecordedRun(input: RecordedRunCheck):
  | RecordedRunRefusal
  | {
      analysed: undefined;
      snapshot: NonNullable<RecordedRunCheck['snapshot']>;
      writer: ThreadLineageWriter;
      status: AgentStatus;
      exitReason: SessionExitReason;
      prefix: RequestPrefix;
    } {
  const { snapshot, thread, execution } = input;
  const label = `${thread.threadKey}/${thread.threadId}`;
  const run = `${execution.workflowId}/${execution.runId}`;
  if (!snapshot || snapshot.messages.length === 0) {
    return {
      analysed: false,
      reason: 'thread_missing',
      detail: `Thread ${label} is in neither tier, or holds no messages.`,
    };
  }

  const ledger = snapshot.state?.lineage;
  const writer = ledger?.writers.find((candidate) =>
    sameExecution(candidate.execution, execution),
  );
  if (!writer) {
    return {
      analysed: false,
      reason: 'execution_unknown',
      detail: `Thread ${label} records no execution ${run}.`,
    };
  }
  const facts = input.facts ?? {};
  const status = facts.status ?? writer.status;
  const exitReason = facts.exitReason ?? writer.exitReason;
  if (!status || !exitReason) {
    return {
      analysed: false,
      reason: 'run_open',
      detail: `Execution ${run} has not recorded how it ended; analyse it once it has.`,
    };
  }
  const prefix =
    writer.requestPrefix === undefined
      ? undefined
      : snapshot.state?.requestPrefixes?.[writer.requestPrefix];
  if (!prefix) {
    return {
      analysed: false,
      reason: 'prefix_missing',
      detail: `Thread ${label} keeps no system prompt and tools for execution ${run}: it ran before threads kept them, or never committed a turn.`,
    };
  }
  return { analysed: undefined, snapshot, writer, status, exitReason, prefix };
}

/**
 * The session's final sidecar call, rebuilt from the stored thread and the
 * prefix it kept, so it needs nothing of the run's workflow. Nothing is
 * written back: the thread may have moved on. A model failure throws.
 */
export async function analyseRecordedRun(
  input: AnalyseRecordedRunInput,
): Promise<AnalyseRecordedRunResult> {
  const located = locateRecordedRun(input);
  if (located.analysed === false) return located;
  const { snapshot, writer, status, exitReason, prefix } = located;
  const { thread, execution } = input;
  const label = `${thread.threadKey}/${thread.threadId}`;
  const ledger = snapshot.state?.lineage;
  const facts = input.facts ?? {};
  const invoke =
    snapshot.adapter === undefined
      ? undefined
      : input.invokers[snapshot.adapter];
  if (!invoke) {
    return {
      analysed: false,
      reason: 'adapter_unsupported',
      detail: `No sidecar can send thread ${label}, written by ${snapshot.adapter ?? 'an unrecorded adapter'}.`,
    };
  }

  const last = writer.assistantMessageIds?.last;
  const forkFrom = forkTurnsFrom(ledger);
  const requested = cutRequestedInstructions(input.instructions);
  const guidance = withRequestedInstructions(prefix.sidecar, requested);
  const categories = guidance?.categories
    ? sidecarCategoryIds(guidance)
    : undefined;
  const noteFields = sidecarNoteFields(guidance);
  const record = snapshot.state?.sidecar;
  const threadTurnIds = input.assistantMessageIds?.[snapshot.adapter ?? '']?.(
    snapshot.messages,
  );
  const turnIds = executionTurnIds(threadTurnIds, writer.assistantMessageIds);
  const replayTurnIds = input.keepNotes ? [] : turnIds;
  const keptThrough = input.keepNotes
    ? turnsThrough(threadTurnIds, last, forkFrom)
    : undefined;
  // A later run on the thread may have added notes past this one's turns.
  const kept =
    keptThrough === undefined
      ? undefined
      : {
          entries: (record?.entries ?? []).filter(
            (entry) => entry.toTurn <= keptThrough,
          ),
          dropped: record?.dropped ?? 0,
        };
  const ask = (
    text: string,
    options: {
      withMap?: boolean;
      throughMessageId?: string;
      maxTokens?: number;
      requireTool?: string;
      reasoningTurns?: number;
      numberTurns?: boolean;
    },
  ) => {
    const through = options.throughMessageId ?? last;
    return invoke({
      threadId: thread.threadId,
      threadKey: thread.threadKey,
      agentName: facts.agentName ?? writer.agentName,
      observability: {
        sessionRelease: 'unknown',
        ...((facts.groupRelation ?? writer.groupRelation) && {
          relation: facts.groupRelation ?? writer.groupRelation,
        }),
      },
      instruction: text,
      ...(categories && { categories }),
      ...(noteFields && { noteFields }),
      ...(options.maxTokens !== undefined && { maxTokens: options.maxTokens }),
      ...(options.requireTool && { requireTool: options.requireTool }),
      ...(through !== undefined && { throughMessageId: through }),
      ...(forkFrom !== undefined &&
        through !== undefined && { scope: { first: forkFrom, last: through } }),
      ...(options.withMap && { withMap: true }),
      ...(options.reasoningTurns !== undefined && {
        reasoningTurns: options.reasoningTurns,
      }),
      ...(options.numberTurns && { numberTurns: true }),
      state: prefix,
      messages: snapshot.messages,
    });
  };
  const finalOptions = {
    maxTokens: input.maxTokens ?? DEFAULT_SIDECAR_FINAL_MAX_TOKENS,
    numberTurns: true,
  };
  let usageByModel: UsageByModel = {};
  let model: string | undefined;
  const take = (sidecarResponse: SidecarResponse) => {
    if (sidecarResponse.model) model = sidecarResponse.model;
    if (sidecarResponse.usage) {
      usageByModel = addUsageByModel(
        usageByModel,
        toUsageByModel(sidecarResponse.usage, sidecarResponse.model),
      );
    }
    return sidecarResponse;
  };
  // As the session does: one note per turn, its predecessor's text carried
  // into the next, here grouped so the turns fit the notes a thread keeps.
  const replayed: SidecarEntry[] = [];
  const groupSize = Math.ceil(
    replayTurnIds.length / DEFAULT_SIDECAR_MAX_ENTRIES,
  );
  for (let start = 0; start < replayTurnIds.length; start += groupSize) {
    const group = replayTurnIds.slice(start, start + groupSize);
    const previous = replayed[replayed.length - 1]?.text;
    const context = sidecarContextsFor(record, group);
    const response = take(
      await ask(
        sidecarTurnInstruction(
          {
            turns: group.length,
            ...(previous !== undefined && { previous }),
            ...(context.length > 0 && { context }),
          },
          guidance,
        ),
        {
          throughMessageId: group[group.length - 1],
          reasoningTurns: group.length,
        },
      ),
    );
    const toTurn = Math.max(1, response.turns);
    const note = parseTurnNote(
      sidecarAnswer(response, SIDECAR_NOTE_TOOL),
      categories,
      guidance?.refKinds,
      noteFields,
    );
    replayed.push({
      fromTurn: Math.max(1, toTurn - group.length + 1),
      toTurn,
      ...note,
      text: capText(note.text, DEFAULT_SIDECAR_MAX_TEXT_CHARS),
      ...(response.reasoningChars && {
        thinkingChars: response.reasoningChars,
      }),
      ...(response.model && { model: response.model }),
      at: new Date().toISOString(),
    });
  }

  const rewritten = replayed[0] ? replaceNotesFrom(record, replayed) : kept;
  // Kept notes can start with earlier executions' turns on the thread.
  const ownRewritten =
    replayed.length > 0
      ? replayed
      : kept && keptThrough !== undefined && turnIds.length > 0
        ? kept.entries.filter(
            (entry) => entry.fromTurn > keptThrough - turnIds.length,
          )
        : kept?.entries;
  const instruction =
    input.finalInstruction ??
    sidecarFinalInstruction({
      ...(guidance && { guidance }),
      // Without the turn ids, every check the thread kept.
      context: sidecarContextsFor(
        record,
        turnIds.length > 0 ? turnIds : undefined,
      ),
      // Only this run's notes, written again here or cut at its last turn:
      // the record may cover earlier and later runs' turns.
      ...(ownRewritten && { notes: ownRewritten }),
    });
  const first = take(
    await ask(instruction, { ...finalOptions, withMap: true }),
  );
  let response = first;
  let answer = sidecarAnswer(response, SIDECAR_ANALYSIS_TOOL);
  let parsed = parseFinalAnalysis(answer, SUBMIT_ANALYSIS, categories);
  if (!parsed.ok) {
    response = take(
      await ask(`${instruction}\n\n${parsed.complaint}`, finalOptions),
    );
    answer = sidecarAnswer(response, SIDECAR_ANALYSIS_TOOL);
    parsed = parseFinalAnalysis(answer, SUBMIT_ANALYSIS, categories);
  }
  // An answer that was read but lost findings is asked for once more too, and
  // gives way only to one that lost none.
  if (parsed.complaint) {
    const refused = !parsed.ok;
    try {
      const again = take(
        await ask(`${instruction}\n\n${parsed.complaint}`, {
          ...finalOptions,
          ...(refused && { requireTool: SIDECAR_ANALYSIS_TOOL }),
        }),
      );
      const nextAnswer = sidecarAnswer(again, SIDECAR_ANALYSIS_TOOL);
      const nextParse = parseFinalAnalysis(
        nextAnswer,
        SUBMIT_ANALYSIS,
        categories,
      );
      if (
        refused
          ? nextParse.ok || nextAnswer.input !== undefined
          : nextParse.ok && !nextParse.complaint
      ) {
        answer = nextAnswer;
        parsed = nextParse;
      }
    } catch (error) {
      if (!(error instanceof ApplicationFailure)) throw error;
    }
  }
  const notes = rewritten ?? {
    entries: (record?.entries ?? []).filter(
      (entry) => entry.toTurn <= first.turns,
    ),
    dropped: record?.dropped ?? 0,
  };
  const ownNotes = ownRewritten ?? notes.entries;
  const settled = parsed.ok
    ? settleFinalReport(parsed.value, ownNotes, guidance?.refKinds)
    : undefined;
  // The record bounds its notes; the session kept the whole run's breakdown.
  const thinking =
    replayed.length === 0 && record?.thinking?.runId === execution.runId
      ? record.thinking.breakdown
      : thinkingBreakdown(ownNotes);
  const summary: RunSummary | undefined = settled && {
    v: 1,
    ...settled.summary,
    ...(model && { model }),
    promptVersion: SIDECAR_PROMPT_VERSION,
  };
  const usage: TokenUsage | undefined =
    Object.keys(usageByModel).length > 0
      ? { ...sumUsageByModel(usageByModel), byModel: usageByModel }
      : undefined;
  const parent = facts.parent ?? writer.parent;
  const root = facts.root ?? writer.root;

  return {
    analysed: true,
    analysis: {
      v: 2,
      execution,
      workflowType: facts.workflowType ?? writer.workflowType,
      agentName: facts.agentName ?? writer.agentName,
      ...(parent && { parent }),
      ...(root && { root }),
      thread,
      threadMode: facts.threadMode ?? writer.mode,
      status,
      exitReason,
      turns: facts.turns ?? first.turns,
      ...(summary && { summary }),
      findings: settled?.findings ?? findingsFromNotes(ownNotes),
      ...(settled?.reviewNotes && { reviewNotes: settled.reviewNotes }),
      ...(settled?.dismissed && { dismissed: settled.dismissed }),
      entries: notes.entries,
      entriesDropped: notes.dropped,
      ...(thinking && { thinking }),
      ...(first.map && { map: first.map }),
      ...(first.counts && { counts: first.counts }),
      analysisStatus: summary ? 'complete' : 'no_final',
      ...(!summary && {
        finalText: capText(
          sidecarAnswerText(answer),
          DEFAULT_SIDECAR_MAX_TEXT_CHARS,
        ),
      }),
      ...(parsed.issues !== undefined && { finalIssues: parsed.issues }),
      ...(model && { model }),
      ...(usage && { usage }),
      promptVersion: SIDECAR_PROMPT_VERSION,
      ...(requested && { requestedInstructions: requested }),
      origin: 'post_run',
      analysedAt: new Date().toISOString(),
    },
  };
}

export const MAX_REQUESTED_INSTRUCTIONS_CHARS = 2_000;

function cutRequestedInstructions(
  instructions: string | undefined,
): string | undefined {
  const text = instructions?.trim();
  if (!text) return undefined;
  return text.length <= MAX_REQUESTED_INSTRUCTIONS_CHARS
    ? text
    : `${text.slice(0, MAX_REQUESTED_INSTRUCTIONS_CHARS - 1).trimEnd()}…`;
}

function withRequestedInstructions(
  guidance: SidecarGuidance | undefined,
  requested: string | undefined,
): SidecarGuidance | undefined {
  if (!requested) return guidance;
  const asked = `The person who requested this analysis asks you to look at:\n${requested}`;
  return {
    ...guidance,
    instructions: guidance?.instructions
      ? `${guidance.instructions}\n\n${asked}`
      : asked,
  };
}

/** How many turns the sidecar counts through `last`: from the fork's first, or the thread's. */
function turnsThrough(
  assistantMessageIds: string[] | undefined,
  last: string | undefined,
  forkFrom: string | undefined,
): number | undefined {
  if (!assistantMessageIds || last === undefined) return undefined;
  const end = assistantMessageIds.indexOf(last);
  if (end === -1) return undefined;
  const start =
    forkFrom === undefined ? 0 : assistantMessageIds.indexOf(forkFrom);
  return start === -1 || start > end ? undefined : end - start + 1;
}

/** The execution's own turns, `first` through `last`, as the ledger bounds them. */
function executionTurnIds(
  assistantMessageIds: string[] | undefined,
  range: { first: string; last: string } | undefined,
): string[] {
  if (!assistantMessageIds || !range) return [];
  const from = assistantMessageIds.indexOf(range.first);
  const to = assistantMessageIds.indexOf(range.last);
  return from === -1 || to < from
    ? []
    : assistantMessageIds.slice(from, to + 1);
}

/** Earlier executions' notes stay; the ones from the replayed turns on are replaced. */
function replaceNotesFrom(
  record: SidecarRecord | undefined,
  replayed: SidecarEntry[],
): Pick<SidecarRecord, 'entries' | 'dropped'> {
  const from = replayed[0]?.fromTurn ?? 1;
  let notes: SidecarRecord = {
    v: 1,
    entries: (record?.entries ?? []).filter((entry) => entry.toTurn < from),
    dropped: record?.dropped ?? 0,
  };
  for (const entry of replayed) {
    notes = appendSidecarEntry(notes, entry, DEFAULT_SIDECAR_MAX_ENTRIES);
  }
  return { entries: notes.entries, dropped: notes.dropped };
}
