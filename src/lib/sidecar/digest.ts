import {
  RUN_FINDING_SEVERITIES,
  type RunAnalysis,
  type RunFinding,
  type RunFindingSeverity,
  type RunFindingStanding,
} from './types.ts';

const MAX_DIGEST_FINDINGS = 3;

export interface RunAnalysisDigestFinding {
  category: string;
  subject?: string;
  severity: RunFindingSeverity;
  summary: string;
  turn?: number;
  confidence?: number;
  standing?: RunFindingStanding;
  resolvedTurn?: number;
}

export interface FlagRule {
  minConfidence: number;
  categories?: readonly string[];
}

const severityRank = (severity: RunFindingSeverity) =>
  RUN_FINDING_SEVERITIES.indexOf(severity);

// A finding of unknown or unrecorded standing may still be there.
const isResolved = ({ standing }: RunFinding) => standing === 'resolved';

const ranked = (findings: readonly RunFinding[]) =>
  [...findings].sort(
    (a, b) =>
      Number(isResolved(a)) - Number(isResolved(b)) ||
      severityRank(b.severity) - severityRank(a.severity) ||
      (b.confidence ?? 0) - (a.confidence ?? 0),
  );

const digestFinding = ({
  category,
  subject,
  severity,
  summary,
  evidence,
  confidence,
  standing,
  resolvedTurn,
}: RunFinding): RunAnalysisDigestFinding => ({
  category,
  ...(subject && { subject }),
  severity,
  summary,
  ...(evidence[0] && { turn: evidence[0].turn }),
  ...(confidence !== undefined && { confidence }),
  ...(standing && { standing }),
  ...(resolvedTurn !== undefined && { resolvedTurn }),
});

export function flaggedFindings(
  analysis: Pick<RunAnalysis, 'findings'>,
  rule: FlagRule,
): RunAnalysisDigestFinding[] {
  const always = new Set(rule.categories ?? []);
  return ranked(
    analysis.findings.filter(
      (finding) =>
        !isResolved(finding) &&
        // A quote the lookup did not find in the run is not grounds to flag.
        finding.evidence.some(
          (evidence) => evidence.quote?.trim() && evidence.verified !== false,
        ) &&
        (always.has(finding.category) ||
          (finding.severity === 'high' &&
            (finding.confidence ?? 0) >= rule.minConfidence)),
    ),
  )
    .slice(0, MAX_DIGEST_FINDINGS)
    .map(digestFinding);
}

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function knownFinding(
  analysis: Pick<RunAnalysis, 'findings'>,
  attributeReference?: string | null,
): RunAnalysisDigestFinding | null {
  const findings = ranked(analysis.findings);
  const reference = attributeReference?.trim();
  const names = reference
    ? new RegExp(`\\battribute\\s+${escapeRegExp(reference)}(?![\\w.])`, 'i')
    : null;
  const finding = names
    ? findings.find(({ subject, summary }) =>
        names.test(`${subject ?? ''} ${summary}`),
      )
    : findings.find(({ severity }) => severity !== 'low');
  return finding ? digestFinding(finding) : null;
}
