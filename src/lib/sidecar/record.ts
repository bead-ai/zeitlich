import type { SidecarRefKind } from './guidance.ts';
import { findingRefs } from './refs.ts';
import type { SubmittedFinalAnalysis } from './schema.ts';
import { readFindingRefs } from './stored-refs.ts';
import {
  MAX_FINDINGS,
  RUN_FINDING_SEVERITIES,
  type RunAnalysis,
  type RunDismissedProblem,
  type RunFinding,
  type RunFindingSeverity,
  type RunResult,
  type RunSummary,
  type RunThinkingBreakdown,
  type SidecarEntry,
} from './types.ts';

/** What the sidecar leaves on the thread's persisted state. */
export interface SidecarRecord {
  v: 1;
  /** Oldest first, past the bound the earliest are dropped and counted. */
  entries: SidecarEntry[];
  dropped: number;
  /** The last execution's final analysis; replaced by the next one. */
  analysis?: RunAnalysis;
  contexts?: SidecarContextRecord;
  /**
   * The breakdown over every note of the execution that wrote the last one,
   * dropped notes included, for an analysis made after the run.
   */
  thinking?: { runId: string; breakdown: RunThinkingBreakdown };
}

/** What tools' `sidecarContext` asked of each turn, kept whether or not a sidecar runs. */
export interface SidecarContextRecord {
  /** Distinct texts, so a check repeated call after call is kept once. */
  texts: string[];
  /** Oldest first, by the assistant message the turn ended with; past the bound the earliest are dropped. */
  turns: { messageId: string; texts: number[] }[];
}

export const DEFAULT_SIDECAR_MAX_ENTRIES = 100;
export const DEFAULT_SIDECAR_MAX_TEXT_CHARS = 1_500;
/** Output tokens for the final call: reasoning counts against it, and the answer is a whole analysis. */
export const DEFAULT_SIDECAR_FINAL_MAX_TOKENS = 12_288;

export const DEFAULT_SIDECAR_MAX_CONTEXT_TURNS = 200;
export const MAX_SIDECAR_CONTEXT_CHARS = 4_000;
export const MAX_SIDECAR_CONTEXTS_PER_TURN = 12;

const severityRank = (severity: RunFindingSeverity): number =>
  RUN_FINDING_SEVERITIES.indexOf(severity);

interface NoteProblemFinding {
  finding: RunFinding;
  fromTurn: number;
  toTurn: number;
}

/**
 * The notes' problems as findings, most severe first, a repeated one kept
 * once. `setAside` leaves a problem out before repeats are counted, so the
 * same problem recorded again at another turn still stands.
 */
function noteProblemFindings(
  entries: readonly SidecarEntry[],
  minSeverity: RunFindingSeverity,
  setAside?: (problem: NoteProblemFinding) => boolean,
): NoteProblemFinding[] {
  const seen = new Set<string>();
  return entries
    .flatMap((entry) =>
      (entry.problems ?? []).map(
        (problem): NoteProblemFinding => ({
          finding: {
            category: problem.category,
            ...(problem.subject && { subject: problem.subject }),
            severity: problem.severity,
            summary: problem.summary,
            evidence: [{ turn: entry.toTurn }],
            standing: 'unknown',
            ...(problem.refs && { refs: readFindingRefs(problem.refs) }),
            origin: 'turn_note',
          },
          fromTurn: entry.fromTurn,
          toTurn: entry.toTurn,
        }),
      ),
    )
    .filter((problem) => !setAside?.(problem))
    .sort(
      (a, b) =>
        severityRank(b.finding.severity) - severityRank(a.finding.severity),
    )
    .filter(({ finding }) => {
      const key = `${finding.category}\n${finding.subject ?? ''}\n${finding.summary}`;
      if (
        severityRank(finding.severity) < severityRank(minSeverity) ||
        seen.has(key)
      ) {
        return false;
      }
      seen.add(key);
      return true;
    });
}

/** What stands in for a final report that could not be read. */
export function findingsFromNotes(
  entries: readonly SidecarEntry[],
  minSeverity: RunFindingSeverity = 'medium',
): RunFinding[] {
  return noteProblemFindings(entries, minSeverity)
    .map(({ finding }) => finding)
    .slice(0, MAX_FINDINGS);
}

const sameSubject = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined &&
  b !== undefined &&
  a.replace(/\s+/g, ' ').trim().toLowerCase() ===
    b.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The final report's findings, then the turn notes' problems it neither
 * carries nor dismissed: the notes see checks and reasoning the final call is
 * not sent. A problem is carried by a finding of its category that names its
 * subject or cites a turn its note covers, and dismissed by a dismissal of
 * its category at a turn its note covers, for its subject when the dismissal
 * names one. A finding the report refuted was not written about the note, so
 * without a subject it dismisses only a problem that names none either.
 */
export function withNoteProblems(
  findings: readonly RunFinding[],
  entries: readonly SidecarEntry[],
  dismissed: readonly RunDismissedProblem[] = [],
  minSeverity: RunFindingSeverity = 'medium',
): RunFinding[] {
  const setAside = ({ finding, fromTurn, toTurn }: NoteProblemFinding) =>
    dismissed.some(
      (dismissal) =>
        dismissal.category === finding.category &&
        dismissal.turn !== undefined &&
        dismissal.turn >= fromTurn &&
        dismissal.turn <= toTurn &&
        (sameSubject(dismissal.subject, finding.subject) ||
          (dismissal.subject === undefined &&
            (dismissal.origin !== 'report' || finding.subject === undefined))),
    );
  const carried = ({ finding, fromTurn, toTurn }: NoteProblemFinding) =>
    findings.some(
      (known) =>
        known.category === finding.category &&
        (sameSubject(known.subject, finding.subject) ||
          known.evidence.some(
            (evidence) => evidence.turn >= fromTurn && evidence.turn <= toTurn,
          )),
    );
  return [
    ...findings,
    ...noteProblemFindings(entries, minSeverity, setAside)
      .filter((problem) => !carried(problem))
      .map(({ finding }) => finding),
  ].slice(0, MAX_FINDINGS);
}

type SubmittedFinding = SubmittedFinalAnalysis['findings'][number];

/**
 * A resolution a reader cannot look up is none: it names the turn, and that
 * turn is not before the problem.
 */
function standingOf({
  standing,
  resolvedTurn,
  evidence,
}: SubmittedFinding): Pick<RunFinding, 'standing' | 'resolvedTurn'> {
  if (standing !== 'resolved') return standing ? { standing } : {};
  const firstTurn = Math.min(...evidence.map((item) => item.turn));
  return resolvedTurn && (evidence.length === 0 || resolvedTurn >= firstTurn)
    ? { standing, resolvedTurn }
    : { standing: 'unknown' };
}

/** A misstated result is high while it stands; put right, it only cost effort. */
function keptSeverity(
  severity: HeldFinding['severity'],
  standing: RunFinding['standing'],
): RunFindingSeverity {
  if (severity !== 'misstates_result') return severity;
  return standing === 'resolved' ? 'low' : 'high';
}

/** A finding its own text did not refute. */
type HeldFinding = SubmittedFinding & {
  severity: Exclude<SubmittedFinding['severity'], 'none'>;
};

const holds = (finding: SubmittedFinding): finding is HeldFinding =>
  finding.severity !== 'none';

function reportedFinding(
  submitted: HeldFinding,
  refKinds: readonly SidecarRefKind[] | undefined,
): RunFinding {
  const { category, subject, summary, evidence, confidence } = submitted;
  const standing = standingOf(submitted);
  const refs = findingRefs(submitted.places, refKinds);
  return {
    category,
    ...(subject && { subject }),
    severity: keptSeverity(submitted.severity, standing.standing),
    summary,
    evidence,
    ...(confidence !== undefined && { confidence }),
    ...standing,
    ...(refs.length > 0 && { refs }),
  };
}

function reportedResult(
  { places, ...result }: SubmittedFinalAnalysis['summary']['results'][number],
  refKinds: readonly SidecarRefKind[] | undefined,
): RunResult {
  const refs = findingRefs(places, refKinds);
  return { ...result, ...(refs.length > 0 && { refs }) };
}

const refutedFinding = ({
  category,
  subject,
  summary,
  evidence,
}: SubmittedFinding): RunDismissedProblem => ({
  ...(evidence[0] && { turn: evidence[0].turn }),
  category,
  ...(subject && { subject }),
  reason: summary,
  origin: 'report',
});

/**
 * The final report as the analysis keeps it: a finding its own text refuted
 * is dismissed, one that misstates a result is high while it stands, and the
 * turn notes' problems it left out follow its findings. `refKinds` are the
 * kinds a ref may be of; without any, none is kept.
 */
export function settleFinalReport(
  report: SubmittedFinalAnalysis,
  entries: readonly SidecarEntry[],
  refKinds?: readonly SidecarRefKind[],
): Pick<RunAnalysis, 'findings' | 'reviewNotes' | 'dismissed'> & {
  summary: Pick<RunSummary, 'abstract' | 'outcome' | 'phases' | 'results'>;
} {
  const { results, ...summary } = report.summary;
  const refuted = report.findings.filter((finding) => !holds(finding));
  const dismissed = [...report.dismissed, ...refuted.map(refutedFinding)];
  // A dismissal shows one turn, but answers the notes of every turn cited.
  const answered = refuted.flatMap((finding) =>
    finding.evidence.map(({ turn }) => ({ ...refutedFinding(finding), turn })),
  );
  return {
    summary: {
      ...summary,
      ...(results.length > 0 && {
        results: results.map((result) => reportedResult(result, refKinds)),
      }),
    },
    findings: withNoteProblems(
      report.findings
        .filter(holds)
        .map((finding) => reportedFinding(finding, refKinds)),
      entries,
      [...report.dismissed, ...answered],
    ),
    reviewNotes: report.reviewNotes,
    ...(dismissed.length > 0 && { dismissed }),
  };
}

export function emptySidecarRecord(): SidecarRecord {
  return { v: 1, entries: [], dropped: 0 };
}

/** Returns the record with `entry` appended, the oldest dropped past `maxEntries`. The input is not mutated. */
export function appendSidecarEntry(
  record: SidecarRecord,
  entry: SidecarEntry,
  maxEntries: number,
): SidecarRecord {
  const entries = [...record.entries, entry];
  const overflow = Math.max(0, entries.length - Math.max(1, maxEntries));
  return {
    ...record,
    entries: entries.slice(overflow),
    dropped: record.dropped + overflow,
  };
}

const cutContext = (text: string): string =>
  text.length <= MAX_SIDECAR_CONTEXT_CHARS
    ? text
    : `${text.slice(0, MAX_SIDECAR_CONTEXT_CHARS - 1).trimEnd()}…`;

/** A turn's checks as they are kept and sent: trimmed, capped, deduplicated, the first {@link MAX_SIDECAR_CONTEXTS_PER_TURN}. */
export function normaliseSidecarContexts(texts: readonly string[]): string[] {
  return [
    ...new Set(texts.map((text) => cutContext(text.trim())).filter(Boolean)),
  ].slice(0, MAX_SIDECAR_CONTEXTS_PER_TURN);
}

/**
 * Returns the record with the turn's contexts added, normalised by
 * {@link normaliseSidecarContexts}, the oldest turns dropped past `maxTurns`
 * along with the texts only they named. The input is not mutated.
 */
export function appendSidecarContext(
  record: SidecarRecord,
  messageId: string,
  texts: readonly string[],
  maxTurns: number = DEFAULT_SIDECAR_MAX_CONTEXT_TURNS,
): SidecarRecord {
  const own = normaliseSidecarContexts(texts);
  if (own.length === 0) return record;
  const previous = record.contexts ?? { texts: [], turns: [] };
  const named = [
    ...previous.turns
      .filter((turn) => turn.messageId !== messageId)
      .map((turn) => ({
        messageId: turn.messageId,
        texts: turn.texts.flatMap((index) => previous.texts[index] ?? []),
      })),
    { messageId, texts: own },
  ].slice(-Math.max(1, maxTurns));
  const table: string[] = [];
  const turns = named.map((turn) => ({
    messageId: turn.messageId,
    texts: turn.texts.map((text) => {
      const at = table.indexOf(text);
      if (at !== -1) return at;
      table.push(text);
      return table.length - 1;
    }),
  }));
  return { ...record, contexts: { texts: table, turns } };
}

/**
 * `own` with the turns only `stored` holds added first, for a save over a
 * thread another execution wrote meanwhile; `own` wins a turn both hold.
 */
export function mergeSidecarContexts(
  stored: SidecarContextRecord | undefined,
  own: SidecarRecord,
): SidecarRecord {
  if (!stored) return own;
  const ownIds = new Set(own.contexts?.turns.map((turn) => turn.messageId));
  let merged: SidecarRecord = { ...own, contexts: { texts: [], turns: [] } };
  for (const source of [stored, own.contexts]) {
    for (const turn of source?.turns ?? []) {
      if (source === stored && ownIds.has(turn.messageId)) continue;
      merged = appendSidecarContext(
        merged,
        turn.messageId,
        turn.texts.flatMap((index) => source?.texts[index] ?? []),
      );
    }
  }
  return merged.contexts?.turns.length ? merged : own;
}

/** The distinct texts the given turns asked for, in the order they were first asked. */
export function sidecarContextsFor(
  record: SidecarRecord | undefined,
  messageIds?: readonly string[],
): string[] {
  const contexts = record?.contexts;
  if (!contexts) return [];
  const wanted = messageIds && new Set(messageIds);
  const indexes = new Set<number>();
  for (const turn of contexts.turns) {
    if (wanted && !wanted.has(turn.messageId)) continue;
    for (const index of turn.texts) indexes.add(index);
  }
  return [...indexes].flatMap((index) => contexts.texts[index] ?? []);
}
