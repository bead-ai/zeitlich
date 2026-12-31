import { itemKey } from '../sidecar/items.ts';
import type { SidecarRecord } from '../sidecar/record.ts';
import type {
  RunFindingRef,
  RunFindingSeverity,
  RunFindingStanding,
  RunResult,
  SidecarNoteProblem,
} from '../sidecar/types.ts';
import type {
  MemberTimelineReader,
  RunGroupLocator,
  RunGroupMember,
  RunGroupQuery,
} from './types.ts';

/** One thread of a group, as far as the trail reads it. */
export interface ItemTrailThread {
  threadId: string;
  role: RunGroupMember['role'];
  sidecar?: Pick<SidecarRecord, 'entries' | 'dropped' | 'analysis'>;
}

interface OnThread {
  threadId: string;
  role: RunGroupMember['role'];
}

/** A turn note that worked toward the item, or raised a problem about it. */
export interface RunItemStep extends OnThread {
  fromTurn: number;
  toTurn: number;
  /** ISO 8601, workflow time. */
  at: string;
  kind?: string;
  text: string;
  found?: string;
  /** The note's problems about this item or about no item in particular. */
  problems: SidecarNoteProblem[];
  /** False when only a problem's subject ties the note to the item. */
  named: boolean;
}

export interface RunItemFinding extends OnThread {
  /** `review` for a review note, which has no category. */
  source: 'finding' | 'review';
  category?: string;
  severity: RunFindingSeverity;
  summary: string;
  /** The first turn its evidence cites. */
  turn?: number;
  standing?: RunFindingStanding;
}

export interface RunItemResult extends OnThread {
  result: string;
  agreement: RunResult['agreement'];
  detail?: string;
  refs?: RunFindingRef[];
}

/** How one item's result came about across a group: the turns, the findings and what each thread concluded. */
export interface RunItemTrail {
  /** As the first result or note spells it. */
  item: string;
  /** Oldest analysis first, so the last is the group's latest word. */
  results: RunItemResult[];
  /** Oldest first, across the threads. */
  steps: RunItemStep[];
  findings: RunItemFinding[];
}

export interface RunItemTrails {
  /** Natural order, so "attribute 10" follows "attribute 9". */
  items: RunItemTrail[];
  /** Notes the threads dropped to stay within their bound, whose items are lost. */
  droppedNotes: number;
}

const byName = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/**
 * Every item the group's notes or results name, with what led to its
 * result. A finding or review note joins the item its subject names; one
 * whose subject names no such item is left out.
 */
export function runItemTrails(
  threads: readonly ItemTrailThread[],
): RunItemTrails {
  const trails = new Map<string, RunItemTrail>();
  const trailOf = (item: string): RunItemTrail => {
    const key = itemKey(item);
    let trail = trails.get(key);
    if (!trail) {
      trail = { item, results: [], steps: [], findings: [] };
      trails.set(key, trail);
    }
    return trail;
  };
  const known = (subject: string | undefined) =>
    subject ? trails.get(itemKey(subject)) : undefined;

  const analysedAt = new Map<RunItemResult, string>();
  for (const { threadId, role, sidecar } of threads) {
    const analysis = sidecar?.analysis;
    for (const result of analysis?.summary?.results ?? []) {
      const entry: RunItemResult = {
        threadId,
        role,
        result: result.result,
        agreement: result.agreement,
        ...(result.detail && { detail: result.detail }),
        ...(result.refs && { refs: result.refs }),
      };
      trailOf(result.item).results.push(entry);
      if (analysis?.analysedAt) analysedAt.set(entry, analysis.analysedAt);
    }
    for (const entry of sidecar?.entries ?? []) {
      for (const item of entry.items ?? []) trailOf(item);
    }
  }

  let droppedNotes = 0;
  for (const { threadId, role, sidecar } of threads) {
    droppedNotes += sidecar?.dropped ?? 0;
    for (const entry of sidecar?.entries ?? []) {
      const named = new Set((entry.items ?? []).map(itemKey));
      const problems = entry.problems ?? [];
      const keys = new Set(named);
      for (const problem of problems) {
        if (known(problem.subject)) keys.add(itemKey(problem.subject ?? ''));
      }
      for (const key of keys) {
        const trail = trails.get(key);
        if (!trail) continue;
        trail.steps.push({
          threadId,
          role,
          fromTurn: entry.fromTurn,
          toTurn: entry.toTurn,
          at: entry.at,
          ...(entry.kind && { kind: entry.kind }),
          text: entry.text,
          ...(entry.found && { found: entry.found }),
          problems: problems.filter(
            (problem) => !problem.subject || itemKey(problem.subject) === key,
          ),
          named: named.has(key),
        });
      }
    }
    const analysis = sidecar?.analysis;
    for (const finding of analysis?.findings ?? []) {
      known(finding.subject)?.findings.push({
        threadId,
        role,
        source: 'finding',
        category: finding.category,
        severity: finding.severity,
        summary: finding.summary,
        ...(finding.evidence[0] && { turn: finding.evidence[0].turn }),
        ...(finding.standing && { standing: finding.standing }),
      });
    }
    for (const note of analysis?.reviewNotes ?? []) {
      known(note.subject)?.findings.push({
        threadId,
        role,
        source: 'review',
        severity: note.severity,
        summary: note.summary,
        ...(note.evidence[0] && { turn: note.evidence[0].turn }),
      });
    }
  }

  const items = [...trails.values()].sort((left, right) =>
    byName.compare(left.item, right.item),
  );
  for (const trail of items) {
    trail.results.sort((left, right) =>
      (analysedAt.get(left) ?? '').localeCompare(analysedAt.get(right) ?? ''),
    );
    trail.steps.sort(
      (left, right) =>
        left.at.localeCompare(right.at) || left.fromTurn - right.fromTurn,
    );
  }
  return { items, droppedNotes };
}

/**
 * Locates the group and reads every thread of it for {@link runItemTrails}.
 * Reads each thread whole, as a search of the group does.
 */
export async function traceRunGroupItems(
  deps: { locator: RunGroupLocator; timelines: MemberTimelineReader },
  query: RunGroupQuery,
): Promise<{ trails: RunItemTrails } | { refusal: string }> {
  const located = await deps.locator.locate(query);
  if (!located.found)
    return { refusal: `${located.reason}: ${located.detail}` };
  const threads: ItemTrailThread[] = [];
  for (const member of located.group.members) {
    const { sidecar } = await deps.timelines.read(member);
    threads.push({
      threadId: member.threadId,
      role: member.role,
      ...(sidecar && { sidecar }),
    });
  }
  return { trails: runItemTrails(threads) };
}
