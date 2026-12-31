import { formatRunMap } from '../run-map/format.ts';
import { formatRunCounts, wrapUntrusted } from '../run-timeline/format.ts';
import type { SearchRunHit } from '../run-timeline/retrieval.ts';
import type {
  RunAnalysis,
  RunAnalysisSummary,
  RunFinding,
  RunFindingEvidence,
  RunFindingRef,
  RunIndexHit,
  RunResult,
  RunSummary,
  RunThinkingAggregate,
  RunThinkingBreakdown,
  SidecarEntry,
} from '../sidecar/types.ts';
import type { ExecutionHandle } from '../thread/lineage.ts';
import { type ExecutionSpan, renderExecutionSpans } from './executions.ts';
import type { RunItemTrail, RunItemTrails } from './item-trail.ts';
import type { RunGroup, RunGroupNode } from './types.ts';
import type { ExecutionSummary } from './visibility.ts';

const handle = (execution: ExecutionHandle): string =>
  `${execution.workflowId} / ${execution.runId}`;

const describeAnalysis = (analysis: RunAnalysisSummary): string =>
  `${analysis.analysisStatus}, ${analysis.findings} findings${analysis.topSeverity ? ` (top ${analysis.topSeverity})` : ''}`;

function renderNode(node: RunGroupNode, depth: number): string {
  const parts = [
    `${'  '.repeat(depth)}- ${handle(node.execution)}`,
    node.agentName ?? node.workflowType ?? '?',
  ];
  if (node.threadMode) parts.push(`opened thread as ${node.threadMode}`);
  if (node.member) parts.push(`thread ${node.member.threadId}`);
  if (node.status) parts.push(`agent ${node.status}`);
  if (node.executionStatus) parts.push(`execution ${node.executionStatus}`);
  if (node.exitReason) parts.push(`exit ${node.exitReason}`);
  if (node.startedAt) {
    parts.push(
      `${node.startedAt}${node.endedAt ? ` → ${node.endedAt}` : ' → …'}`,
    );
  }
  if (node.analysis) parts.push(`analysed ${describeAnalysis(node.analysis)}`);
  parts.push(`[${node.evidence.join(', ')}]`);
  return parts.join(' | ');
}

/** The members, then the executions as a tree under their parents. */
export function renderGroup(group: RunGroup): string {
  const lines = [
    `=== RUN GROUP thread ${group.root.threadId} (key ${group.root.threadKey}) ===`,
  ];
  if (group.forkedFrom) {
    lines.push(
      `forked from thread ${group.forkedFrom.threadId} by ${handle(group.forkedFrom.byExecution)} at ${group.forkedFrom.forkedAt}`,
    );
  }
  lines.push('members:');
  for (const member of group.members) {
    const snapshot = member.snapshot
      ? `${member.snapshot.source}, ${member.snapshot.messages} messages${member.snapshot.adapter ? `, ${member.snapshot.adapter}` : ''}`
      : 'not read';
    const sidecar = member.sidecar
      ? `; sidecar: ${member.sidecar.entries} entries${member.sidecar.analysis ? `, analysis ${member.sidecar.analysis.analysisStatus} by ${handle(member.sidecar.analysis.execution)}` : ', no analysis'}`
      : '';
    lines.push(
      `- ${member.threadId} (${member.role}${member.threadKeyAssumed ? ', key assumed' : ''}): ${snapshot}; writers: ${member.writers.map((writer) => handle(writer.execution)).join(', ') || 'none on record'}${sidecar}`,
    );
  }
  lines.push('executions:');
  const children = new Map<string, RunGroupNode[]>();
  const roots: RunGroupNode[] = [];
  const known = new Set(group.nodes.map((node) => handle(node.execution)));
  for (const node of group.nodes) {
    const parent =
      node.parent && known.has(handle(node.parent))
        ? handle(node.parent)
        : undefined;
    if (parent) {
      const list = children.get(parent) ?? [];
      list.push(node);
      children.set(parent, list);
    } else {
      roots.push(node);
    }
  }
  const walk = (node: RunGroupNode, depth: number): void => {
    lines.push(renderNode(node, depth));
    for (const child of children.get(handle(node.execution)) ?? []) {
      walk(child, depth + 1);
    }
  };
  for (const root of roots) walk(root, 0);
  if (group.nodes.length === 0) lines.push('- none on record');
  lines.push(`temporal: ${group.coverage.temporal}`);
  if (group.coverage.unresolvedExecutions.length > 0) {
    lines.push(
      `children not looked for under: ${group.coverage.unresolvedExecutions.map(handle).join('; ')}`,
    );
  }
  for (const note of group.coverage.notes) lines.push(`note: ${note}`);
  return lines.join('\n');
}

const AGREEMENT_LABELS: Record<RunResult['agreement'], string> = {
  agree: 'stated the same everywhere',
  contradict: 'CONTRADICTED',
  unchecked: 'not checked against the output',
};

function renderResults(results: readonly RunResult[]): string[] {
  return [
    '=== RESULTS BY ITEM (item | proposed result | refs | agreement) ===',
    ...results.map(
      ({ item, result, refs, agreement, detail }) =>
        `- ${wrapUntrusted(item)} | ${wrapUntrusted(result)} | ${refs?.length ? refs.map(refText).join('; ') : 'no refs'} | ${AGREEMENT_LABELS[agreement]}${detail ? `: ${wrapUntrusted(detail)}` : ''}`,
    ),
  ];
}

export function renderSummary(
  summary: RunSummary,
  span?: ExecutionSpan,
): string {
  const lines = [
    `abstract: ${wrapUntrusted(summary.abstract)}`,
    `outcome: ${wrapUntrusted(summary.outcome)}`,
  ];
  for (const phase of summary.phases) {
    lines.push(
      `${phase.kind} t${phase.fromTurn}-t${phase.toTurn}${earlierMark(phase, span)}: ${wrapUntrusted(phase.text)}`,
    );
  }
  if (summary.results?.length) lines.push(...renderResults(summary.results));
  if (summary.model)
    lines.push(`(by ${summary.model}, prompt v${summary.promptVersion})`);
  return lines.join('\n');
}

export function renderHits(hits: readonly SearchRunHit[]): string {
  return hits
    .map(
      (hit) =>
        `[${hit.ref}]${hit.turn === undefined ? '' : ` turn ${hit.turn}`} ${hit.kind}: ${wrapUntrusted(hit.preview)}`,
    )
    .join('\n');
}

export function renderExecutions(
  executions: readonly ExecutionSummary[],
): string {
  if (executions.length === 0) return 'No executions match.';
  return executions
    .map((execution) =>
      [
        handle(execution.execution),
        execution.type,
        execution.executionStatus,
        execution.agentStatus ? `agent ${execution.agentStatus}` : undefined,
        `${execution.startTime} → ${execution.closeTime ?? '…'}`,
        execution.parent ? `parent ${handle(execution.parent)}` : undefined,
      ]
        .filter((part) => part !== undefined)
        .join(' | '),
    )
    .join('\n');
}

/** The timeline entries a turn spans, from its assistant message to its last tool result. */
export type TurnRefs = (
  turn: number,
) => { fromRef: string; toRef: string } | undefined;

const subjectOf = (subject: string | undefined): string =>
  subject ? ` [${wrapUntrusted(subject)}]` : '';

const refRange = (span: { fromRef: string; toRef: string }): string =>
  span.fromRef === span.toRef ? span.fromRef : `${span.fromRef}-${span.toRef}`;

const evidenceMarks = (evidence: readonly RunFindingEvidence[]): string =>
  evidence
    .map((item) => {
      const ref = item.ref ?? (item.turnSpan && refRange(item.turnSpan));
      return `[t${item.turn}${ref ? ` ${ref}` : ''}]`;
    })
    .join(' ');

/** Marks turns an earlier execution wrote, on a thread this one continued. */
const earlierMark = (
  turns: { toTurn: number },
  span: ExecutionSpan | undefined,
): string =>
  span?.fromTurn !== undefined && turns.toTurn < span.fromTurn
    ? ' (earlier execution)'
    : '';

function standingMark(
  finding: RunFinding,
  turnRefs: TurnRefs | undefined,
): string {
  switch (finding.standing) {
    case 'stands':
      return ' (stands at the end)';
    case 'resolved': {
      if (finding.resolvedTurn === undefined) return ' (resolved)';
      const entries = turnRefs?.(finding.resolvedTurn);
      return ` (resolved in t${finding.resolvedTurn}${entries === undefined ? '' : ` ${refRange(entries)}`})`;
    }
    case 'unknown':
      return ' (standing at the end unknown)';
    default:
      return '';
  }
}

const findingEnd = (evidence: readonly RunFindingEvidence[]): number =>
  evidence.length === 0
    ? Number.POSITIVE_INFINITY
    : Math.max(...evidence.map((item) => item.turn));

function refText({ kind, id, within }: RunFindingRef): string {
  const place = (within ?? []).map(wrapUntrusted).join(' in ');
  return `${kind} ${wrapUntrusted(id)}${place ? ` in ${place}` : ''}`;
}

const refLines = (refs: readonly RunFindingRef[] | undefined): string[] =>
  refs?.length ? [`    refs: ${refs.map(refText).join('; ')}`] : [];

/** What this execution wrote of the thread its notes are numbered across. */
function turnsWritten(
  analysis: RunAnalysis,
  span: ExecutionSpan | undefined,
): string {
  if (span?.fromTurn !== undefined) {
    return ` (t${span.fromTurn}-t${span.toTurn} [${span.fromRef}-${span.toRef}])`;
  }
  const last = Math.max(0, ...analysis.entries.map((entry) => entry.toTurn));
  return last > analysis.turns
    ? ` (not known which: the notes run to t${last}, numbered across the whole thread)`
    : '';
}

const quoteLines = (evidence: readonly RunFindingEvidence[]): string[] =>
  evidence.flatMap((item) =>
    item.quote?.trim()
      ? [
          `    t${item.turn} quote${item.verified === false ? ', not found in the run' : ''}: ${wrapUntrusted(item.quote)}`,
        ]
      : [],
  );

export function renderAnalysis(
  analysis: RunAnalysis,
  options: {
    includeMap?: boolean;
    includeEntries?: boolean;
    turnRefs?: TurnRefs;
    /** Every execution that wrote the thread, the analysed one included. */
    spans?: readonly ExecutionSpan[];
    /** One part after the header; every part when omitted. */
    only?: 'summary' | 'findings' | 'turns';
  } = {},
): string {
  const shows = (part: 'summary' | 'findings' | 'turns') =>
    options.only === undefined || options.only === part;
  const span = options.spans?.find(
    ({ execution }) =>
      execution.workflowId === analysis.execution.workflowId &&
      execution.runId === analysis.execution.runId,
  );
  const lines = [
    `=== RUN ANALYSIS ${handle(analysis.execution)} ===`,
    `agent ${analysis.agentName} (${analysis.workflowType}) | thread ${analysis.thread.threadId} opened as ${analysis.threadMode}${analysis.parent ? ` | parent ${handle(analysis.parent)}` : ''}`,
    `status ${analysis.status}, exit ${analysis.exitReason}, turns ${analysis.turns}${turnsWritten(analysis, span)} | analysis ${analysis.analysisStatus} at ${analysis.analysedAt}${analysis.model ? ` by ${analysis.model}` : ''}, prompt v${analysis.promptVersion}`,
    ...(options.spans && options.spans.length > 1
      ? [renderExecutionSpans(options.spans)]
      : []),
  ];
  if (shows('summary')) {
    if (analysis.counts) lines.push(...formatRunCounts(analysis.counts));
    if (analysis.thinking)
      lines.push(renderThinkingBreakdown(analysis.thinking));
    if (analysis.summary) {
      lines.push('=== SUMMARY ===', renderSummary(analysis.summary, span));
    } else if (analysis.finalText !== undefined) {
      lines.push(
        `final answer (not parsed): ${wrapUntrusted(analysis.finalText)}`,
      );
    }
  }
  // Also with the findings alone: a dropped finding is missing from them.
  if (analysis.finalIssues !== undefined && options.only !== 'turns') {
    lines.push(`final answer issues: ${wrapUntrusted(analysis.finalIssues)}`);
  }
  if (shows('findings')) {
    lines.push(
      analysis.findings.length === 0 ? 'findings: none' : '=== FINDINGS ===',
    );
    for (const finding of analysis.findings) {
      lines.push(
        `- ${finding.severity} ${finding.category}${subjectOf(finding.subject)}${finding.confidence !== undefined ? ` (${finding.confidence})` : ''}${standingMark(finding, options.turnRefs)}${finding.origin === 'turn_note' ? ' (from a turn note)' : ''}${earlierMark({ toTurn: findingEnd(finding.evidence) }, span)}: ${wrapUntrusted(finding.summary)} ${evidenceMarks(finding.evidence)}`,
        ...refLines(finding.refs),
        ...quoteLines(finding.evidence),
      );
    }
    if (analysis.reviewNotes && analysis.reviewNotes.length > 0) {
      lines.push('=== REVIEW NOTES ===');
      for (const note of analysis.reviewNotes) {
        lines.push(
          `- ${note.severity}${subjectOf(note.subject)}: ${wrapUntrusted(note.summary)} ${evidenceMarks(note.evidence)}`,
          ...quoteLines(note.evidence),
        );
      }
    }
    if (analysis.dismissed && analysis.dismissed.length > 0) {
      lines.push('=== DISMISSED (no problem after all) ===');
      for (const dismissal of analysis.dismissed) {
        lines.push(
          `- ${dismissal.turn === undefined ? '' : `t${dismissal.turn} `}${dismissal.category}${subjectOf(dismissal.subject)} (${dismissal.origin === 'report' ? 'a finding its own text refuted' : 'from a turn note'}): ${wrapUntrusted(dismissal.reason)}`,
        );
      }
    }
  }
  if (
    shows('turns') &&
    options.includeEntries !== false &&
    analysis.entries.length > 0
  ) {
    lines.push(
      '=== TURNS ===',
      renderSidecarEntries(analysis.entries, options.turnRefs, span),
    );
    if (analysis.entriesDropped > 0) {
      lines.push(`(${analysis.entriesDropped} earlier entries dropped)`);
    }
  }
  if (options.includeMap && analysis.map) {
    lines.push(formatRunMap(analysis.map, { wrap: wrapUntrusted }));
  }
  return lines.join('\n');
}

function entryRefs(
  entry: SidecarEntry,
  turnRefs: TurnRefs | undefined,
): string {
  const from = turnRefs?.(entry.fromTurn)?.fromRef;
  const to = turnRefs?.(entry.toTurn)?.toRef;
  if (!from || !to) return '';
  return ` [${refRange({ fromRef: from, toRef: to })}]`;
}

const REPEAT_WORD_OVERLAP = 0.5;

const wordsOf = (text: string): Set<string> =>
  new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

const sameItems = (
  left: readonly string[] | undefined = [],
  right: readonly string[] | undefined = [],
): boolean =>
  left.length === right.length && left.every((item) => right.includes(item));

/** Two notes describing one step: the same calls on the same material, in much the same words. */
function repeats(entry: SidecarEntry, previous: SidecarEntry): boolean {
  if (
    !entry.tools?.length ||
    !sameItems(entry.tools, previous.tools) ||
    !sameItems(entry.refs, previous.refs)
  ) {
    return false;
  }
  const words = wordsOf(entry.text);
  const before = wordsOf(previous.text);
  const shared = [...words].filter((word) => before.has(word)).length;
  const all = words.size + before.size - shared;
  return all > 0 && shared / all >= REPEAT_WORD_OVERLAP;
}

const turnsOf = (entry: SidecarEntry): string =>
  `t${entry.fromTurn}${entry.toTurn === entry.fromTurn ? '' : `-t${entry.toTurn}`}`;

/**
 * With `turnRefs`, each note names the timeline entries its turns span; with
 * `span`, those of turns an earlier execution wrote say so.
 */
export function renderSidecarEntries(
  entries: readonly SidecarEntry[],
  turnRefs?: TurnRefs,
  span?: ExecutionSpan,
): string {
  return entries
    .map((entry, index) => {
      const previous = entries[index - 1];
      const repeat =
        previous && repeats(entry, previous)
          ? ` (repeats ${turnsOf(previous)})`
          : '';
      return [
        `${turnsOf(entry)}${entryRefs(entry, turnRefs)}${entry.kind ? ` (${entry.kind})` : ''}${repeat}${earlierMark(entry, span)}: ${wrapUntrusted(entry.text)}`,
        ...(entry.found ? [`  found: ${wrapUntrusted(entry.found)}`] : []),
        ...(entry.tools?.length
          ? [`  tools: ${wrapUntrusted(entry.tools.join(', '))}`]
          : []),
        ...(entry.refs?.length
          ? [`  refs: ${wrapUntrusted(entry.refs.join(', '))}`]
          : []),
        ...(entry.thinking?.length
          ? [
              `  thinking: ${entry.thinking
                .map(({ topic, share }) => `${topic} ${percent(share)}`)
                .join(
                  ', ',
                )}${entry.thinkingChars ? ` of ${entry.thinkingChars} chars` : ''}`,
            ]
          : []),
        ...(entry.items?.length
          ? [`  items: ${wrapUntrusted(entry.items.join('; '))}`]
          : []),
        ...(entry.problems ?? []).flatMap((problem) => [
          `  problem ${problem.severity} ${problem.category}${subjectOf(problem.subject)}: ${wrapUntrusted(problem.summary)}`,
          ...refLines(problem.refs),
        ]),
        ...(entry.unreadProblems
          ? [
              `  ${entry.unreadProblems} more problem${entry.unreadProblems === 1 ? '' : 's'} recorded in an answer that could not be read: look at the turn itself`,
            ]
          : []),
      ].join('\n');
    })
    .join('\n');
}

const percent = (share: number): string => `${Math.round(share * 100)}%`;

/** One run's reasoning by topic, as a share of what the notes labelled. */
export function renderThinkingBreakdown(
  breakdown: RunThinkingBreakdown,
): string {
  const labelled = breakdown.topics.reduce((sum, { chars }) => sum + chars, 0);
  return [
    `thinking (${labelled} chars labelled${breakdown.unlabelledChars > 0 ? `, ${breakdown.unlabelledChars} not` : ''}):`,
    ...breakdown.topics.map(
      ({ topic, chars }) =>
        `- ${topic} ${percent(labelled === 0 ? 0 : chars / labelled)} (${chars} chars)`,
    ),
  ].join('\n');
}

export function renderThinkingAggregate(
  aggregate: RunThinkingAggregate,
): string {
  if (aggregate.runsWithThinking === 0) {
    return `None of the ${aggregate.runs} analysed run(s) split their reasoning into topics.`;
  }
  return [
    `${aggregate.runsWithThinking} of ${aggregate.runs} analysed run(s) split their reasoning into topics${aggregate.capped ? ' (more matched than were read: narrow the query)' : ''}. "pooled" weighs runs by how much they reasoned; "per run" weighs each run the same.`,
    ...aggregate.topics.map(
      (topic) =>
        `- ${topic.topic}: pooled ${percent(topic.share)}, per run ${percent(topic.meanRunShare)} | ${topic.chars} chars in ${topic.runs} run(s)`,
    ),
    ...(aggregate.unlabelledChars > 0
      ? [
          `(${aggregate.unlabelledChars} chars of reasoning in notes that gave no topics)`,
        ]
      : []),
  ].join('\n');
}

const threadOf = (step: { threadId: string; role: string }): string =>
  step.role === 'root' ? '' : ` [${step.role} ${step.threadId}]`;

export function renderItemTrails(trails: RunItemTrails): string {
  if (trails.items.length === 0) {
    return 'No note or result of this group names an item it concludes on.';
  }
  return [
    ...trails.items.map(({ item, results, steps, findings }) => {
      const result = results.at(-1);
      return `- ${wrapUntrusted(item)}: ${result ? wrapUntrusted(result.result) : 'no result'} | ${steps.length} step(s), ${findings.length} finding(s)`;
    }),
    ...(trails.droppedNotes > 0
      ? [
          `(${trails.droppedNotes} earlier note(s) dropped; their items are not counted)`,
        ]
      : []),
    'Name one as `item` for how its result came about.',
  ].join('\n');
}

export function renderItemTrail(trail: RunItemTrail): string {
  return [
    `item ${wrapUntrusted(trail.item)}`,
    ...(trail.results.length === 0
      ? ['result: none recorded']
      : trail.results.map(
          (result) =>
            `result${threadOf(result)}: ${wrapUntrusted(result.result)} (${AGREEMENT_LABELS[result.agreement]})${result.detail ? `: ${wrapUntrusted(result.detail)}` : ''}`,
        )),
    `steps (${trail.steps.length}):`,
    ...trail.steps.flatMap((step) => [
      `- turns ${step.fromTurn}-${step.toTurn}${threadOf(step)}${step.kind ? ` (${step.kind})` : ''}${step.named ? '' : ' (a problem only)'}: ${wrapUntrusted(step.text)}`,
      ...(step.found ? [`  found: ${wrapUntrusted(step.found)}`] : []),
      ...step.problems.map(
        (problem) =>
          `  problem ${problem.severity} ${problem.category}: ${wrapUntrusted(problem.summary)}`,
      ),
    ]),
    `findings (${trail.findings.length}):`,
    ...trail.findings.map(
      (finding) =>
        `- ${finding.source === 'review' ? `review ${finding.severity}` : `${finding.severity} ${finding.category}`}${threadOf(finding)}${finding.turn ? ` turn ${finding.turn}` : ''}${finding.standing ? ` (${finding.standing})` : ''}: ${wrapUntrusted(finding.summary)}`,
    ),
  ].join('\n');
}

export function renderIndexHits(hits: readonly RunIndexHit[]): string {
  if (hits.length === 0) return 'No recorded analyses match.';
  return hits
    .map(({ analysis, ...hit }) => {
      const analysed = analysis
        ? ` | ${describeAnalysis(analysis)} | ${analysis.analysedAt}${analysis.abstract ? `\n  ${wrapUntrusted(analysis.abstract)}` : ''}`
        : ' | not analysed';
      return `${handle(hit.execution)} | ${hit.agentName} | thread ${hit.thread.threadId}${hit.parent ? ` | parent ${handle(hit.parent)}` : ''}${analysed}`;
    })
    .join('\n');
}
