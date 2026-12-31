import type { ThreadMode } from '../lifecycle.ts';
import type { RunMap, RunMapPhaseKind } from '../run-map/types.ts';
import type { AgentThreadRef } from '../run-reader/find-threads.ts';
import type { RunTimelineCounts } from '../run-timeline/types.ts';
import type { AgentExecution, ExecutionHandle } from '../thread/lineage.ts';
import type { AgentStatus, SessionExitReason, TokenUsage } from '../types.ts';

/** Least to most severe. */
export const RUN_FINDING_SEVERITIES = ['low', 'medium', 'high'] as const;

export type RunFindingSeverity = (typeof RUN_FINDING_SEVERITIES)[number];

export interface RunFindingEvidence {
  /** The 1-based turn: the one the quote was found in, or else the one the sidecar named. */
  turn: number;
  quote?: string;
  /** The timeline entry the quote was found in. */
  ref?: string;
  /**
   * Whether the quote was found in the run's timeline; absent without a
   * quote, and on analyses whose quotes were never looked up.
   */
  verified?: boolean;
  /**
   * The timeline entries the turn spans, for evidence with no `ref`. The
   * inspection tools add it when they can read the thread; never stored.
   */
  turnSpan?: { fromRef: string; toRef: string };
}

/** A place in what the run produced or cited that a reader can look up without parsing prose. */
export interface RunFindingRef {
  /** One of the kinds the agent's `sidecarGuidance` declares. */
  kind: string;
  /** Unique only within `within`. */
  id: string;
  /** What the place is in, nearest first. */
  within?: string[];
}

export const RUN_FINDING_STANDINGS = ['stands', 'resolved', 'unknown'] as const;

export type RunFindingStanding = (typeof RUN_FINDING_STANDINGS)[number];

export interface RunFinding {
  /** A taxonomy id; the sidecar is held to {@link RUN_FINDING_CATEGORIES}. */
  category: string;
  subject?: string;
  severity: RunFindingSeverity;
  summary: string;
  evidence: RunFindingEvidence[];
  /** 0..1 */
  confidence?: number;
  /**
   * Whether the problem is still there when the run ends. `unknown` when the
   * final report did not settle it, as for every `turn_note` finding; absent
   * from analyses written before prompt version 8.
   */
  standing?: RunFindingStanding;
  /** The turn that fixed it, cited what was missing or ruled it out; only when `resolved`. */
  resolvedTurn?: number;
  refs?: RunFindingRef[];
  /**
   * `turn_note` for a problem a turn note recorded that the final report did
   * not carry, or that stands in for a final report that could not be read;
   * absent for the final report's own findings.
   */
  origin?: 'turn_note';
}

/**
 * Something in the material or the result, not in the agent's behaviour,
 * that a reviewer should check before relying on the run.
 */
export interface RunReviewNote {
  subject?: string;
  severity: RunFindingSeverity;
  summary: string;
  evidence: RunFindingEvidence[];
}

/** A problem the final report set aside, so it is not among the findings. */
export interface RunDismissedProblem {
  /** A turn the note covers, or the finding cites; absent for a finding that cited none. */
  turn?: number;
  /** The problem's, as it was recorded. */
  category: string;
  subject?: string;
  /** What in the run shows there was no problem. */
  reason: string;
  /**
   * `report` for a finding of the report's own that its text refuted, the
   * text then being the reason; absent for a turn note's problem.
   */
  origin?: 'report';
}

export const RUN_RESULT_AGREEMENTS = [
  'agree',
  'contradict',
  'unchecked',
] as const;

/** What the run concluded on one item it was asked to conclude on. */
export interface RunResult {
  item: string;
  result: string;
  /** The places that record it. */
  refs?: RunFindingRef[];
  /** Whether every place the run's output states the result says the same. */
  agreement: (typeof RUN_RESULT_AGREEMENTS)[number];
  /** The places compared; for a contradiction, what each says. */
  detail?: string;
}

export interface RunSummaryPhase {
  kind: RunMapPhaseKind;
  /** 1-based turns the phase spans. */
  fromTurn: number;
  toTurn: number;
  text: string;
}

/** What a model made of the run, in a few sentences a reader can scan. */
export interface RunSummary {
  v: 1;
  /** What the agent was asked and what it did about it. */
  abstract: string;
  /** How it ended, and whether the result matched the ask. */
  outcome: string;
  phases: RunSummaryPhase[];
  /** Absent when the run had no items to conclude on, and before prompt version 8. */
  results?: RunResult[];
  /** The model that wrote it, as `<provider>:<model>`. */
  model?: string;
  promptVersion: string;
}

export interface SidecarNoteProblem {
  /** A taxonomy id, as a finding's. */
  category: string;
  /** The one item it concerns, as a finding's. */
  subject?: string;
  severity: RunFindingSeverity;
  summary: string;
  refs?: RunFindingRef[];
}

/** A part of a note's reasoning that went to one topic. */
export interface SidecarThinkingShare {
  /** One of the agent's `thinkingTopics`. */
  topic: string;
  /** 0..1; a note's shares sum to 1. */
  share: number;
}

/** One sidecar answer: what happened in the turns it covers. */
export interface SidecarEntry {
  fromTurn: number;
  toTurn: number;
  text: string;
  /** The rest is absent from notes written before prompt version 3, or answered in prose. */
  kind?: RunMapPhaseKind;
  /** Tools the turns called. */
  tools?: string[];
  /** Files, records and ids the turns worked on. */
  refs?: string[];
  /** What the turns established. */
  found?: string;
  /** Errors, retries and changes of plan the turns showed. */
  problems?: SidecarNoteProblem[];
  /** Problems the answer recorded that could not be told apart from one another, so none was kept. */
  unreadProblems?: number;
  /** What the turns' reasoning was about; absent when the agent declares no thinking topics or the note gave none. */
  thinking?: SidecarThinkingShare[];
  /** Characters of the summarized reasoning the turns carried; absent when they carried none. */
  thinkingChars?: number;
  /**
   * The items the run concludes on that the turns worked toward, each spelt
   * as a subject; absent when the agent declares no items or the note named none.
   */
  items?: string[];
  model?: string;
  /** ISO 8601, workflow time. */
  at: string;
}

/**
 * What the sidecar left behind when a session ended: the summary and
 * findings of its final call, the per-turn entries, and the map of the
 * thread. Written to the thread's persisted state and handed to the host
 * with the run's facts.
 */
export interface RunAnalysis extends AgentExecution {
  v: 2;
  thread: AgentThreadRef;
  threadMode: ThreadMode;
  status: AgentStatus;
  exitReason: SessionExitReason;
  /** Turns the execution ran on the thread. */
  turns: number;
  summary?: RunSummary;
  findings: RunFinding[];
  /** Absent from analyses written before prompt version 2. */
  reviewNotes?: RunReviewNote[];
  /** Absent when the final report set no turn note's problem aside. */
  dismissed?: RunDismissedProblem[];
  entries: SidecarEntry[];
  entriesDropped: number;
  /** Where the execution's reasoning went; absent when no note split it into topics. */
  thinking?: RunThinkingBreakdown;
  map?: RunMap;
  counts?: RunTimelineCounts;
  /** `no_final` when the final call failed or its answer did not parse; `finalText` keeps the answer. */
  analysisStatus: 'complete' | 'no_final';
  finalText?: string;
  /**
   * Where the final answer broke the requested shape: why it was not read
   * (`no_final`), or what was cut or dropped to read it (`complete`).
   */
  finalIssues?: string;
  model?: string;
  /** The sidecar's own spend. */
  usage?: TokenUsage;
  promptVersion: string;
  /** What the person who requested a post-run analysis asked it to look at. */
  requestedInstructions?: string;
  /**
   * `post_run` when it was made after the run from its recorded thread
   * rather than by the session's own sidecar; absent for the session's.
   */
  origin?: 'post_run';
  /** ISO 8601, workflow time for the session's. */
  analysedAt: string;
}

/** Characters of summarized reasoning, by topic, over the turns the notes cover. */
export interface RunThinkingBreakdown {
  /** Most first. */
  topics: { topic: string; chars: number }[];
  /** Reasoning in notes that gave no topics. */
  unlabelledChars: number;
}

/** Where reasoning went over many runs. */
export interface RunThinkingAggregate {
  /** Runs the query matched that the sidecar analysed. */
  runs: number;
  /** Of those, the ones whose notes split their reasoning into topics. */
  runsWithThinking: number;
  /** Most first. */
  topics: {
    topic: string;
    chars: number;
    /** 0..1 of the labelled reasoning of every run together, so long runs weigh more. */
    share: number;
    /** 0..1, each run's own share averaged over `runsWithThinking`, so every run weighs the same. */
    meanRunShare: number;
    /** Runs whose reasoning went partly to it. */
    runs: number;
  }[];
  unlabelledChars: number;
  /** True when more runs matched than were read. */
  capped?: boolean;
}

export interface RunIndexQuery {
  /** One execution; a workflow id alone matches every run of it. */
  execution?: ExecutionHandle | { workflowId: string };
  /** One execution by its run id alone. */
  runId?: string;
  /** The children of one execution. */
  parent?: ExecutionHandle;
  /** Every recorded execution of one run group. */
  groupRunId?: string;
  threadId?: string;
  agentName?: string;
  /** Only runs the sidecar analysed; implied by any analysis filter below. */
  analysed?: boolean;
  analysisStatus?: RunAnalysis['analysisStatus'];
  /** A finding category any finding carries. */
  category?: string;
  minSeverity?: RunFindingSeverity;
  /** Free text over the summary and the entries, as the host indexes them. */
  text?: string;
  /** ISO 8601. */
  analysedAfter?: string;
  analysedBefore?: string;
  limit?: number;
}

export interface RunAnalysisSummary {
  analysisStatus: RunAnalysis['analysisStatus'];
  /** ISO 8601. */
  analysedAt: string;
  findings: number;
  /** The most severe finding's; absent with no findings. */
  topSeverity?: RunFindingSeverity;
  abstract?: string;
}

/** One recorded run: the facts `onRunComplete` handed the host. */
export interface RunIndexHit extends AgentExecution {
  thread: AgentThreadRef;
  threadMode: ThreadMode;
  status: AgentStatus;
  exitReason?: SessionExitReason;
  /** ISO 8601. */
  startedAt: string;
  endedAt?: string;
  /** Absent for a run no sidecar analysed. */
  analysis?: RunAnalysisSummary;
}

/**
 * Recorded runs, read back. A host that stores what `onRunComplete` hands it
 * implements it; the run-group walk finds an execution's thread and its
 * children through it once Temporal no longer can, and the inspection tools
 * read each execution's analysis from it after its thread has moved on.
 */
export interface RunIndex {
  read(
    execution: ExecutionHandle | { workflowId: string },
  ): Promise<RunAnalysis | null>;
  search(query: RunIndexQuery): Promise<RunIndexHit[]>;
  /** Where the matched runs' reasoning went; a host that cannot sum it leaves it out. */
  thinking?(query: RunIndexQuery): Promise<RunThinkingAggregate>;
}

export const MAX_FINDINGS = 25;
export const MAX_FINDING_SUMMARY_CHARS = 600;
export const MAX_FINDING_SUBJECT_CHARS = 80;
export const MAX_FINDING_EVIDENCE = 3;
export const MAX_FINDING_REFS = 6;
export const MAX_EVIDENCE_QUOTE_CHARS = 160;

export const MAX_REVIEW_NOTES = 8;
export const MAX_DISMISSED_PROBLEMS = 25;

export const MAX_SUMMARY_ABSTRACT_CHARS = 400;
export const MAX_SUMMARY_OUTCOME_CHARS = 200;
export const MAX_SUMMARY_PHASE_CHARS = 200;
export const MAX_SUMMARY_PHASES = 8;
export const MAX_SUMMARY_RESULTS = 30;
export const MAX_RESULT_CHARS = 120;
export const MAX_RESULT_DETAIL_CHARS = 300;

export const MAX_NOTE_TEXT_CHARS = 500;
export const MAX_NOTE_FOUND_CHARS = 250;
export const MAX_NOTE_TOOLS = 12;
export const MAX_NOTE_REFS = 12;
export const MAX_NOTE_REF_CHARS = 120;
export const MAX_NOTE_PROBLEMS = 3;
export const MAX_NOTE_THINKING_TOPICS = 3;
export const MAX_NOTE_THINKING_CHARS = 120;
export const MAX_NOTE_ITEMS = 4;
export const MAX_NOTE_ITEMS_CHARS = 200;
