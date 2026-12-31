import {
  RUN_FINDING_SEVERITIES,
  type RunAnalysis,
  type RunAnalysisSummary,
  type RunFindingSeverity,
} from './types.ts';

const topSeverity = (severities: readonly RunFindingSeverity[]) =>
  [...RUN_FINDING_SEVERITIES]
    .reverse()
    .find((severity) => severities.includes(severity));

export function summariseRunAnalysis(
  analysis: Pick<
    RunAnalysis,
    'analysisStatus' | 'analysedAt' | 'findings' | 'summary'
  >,
): RunAnalysisSummary {
  const top = topSeverity(analysis.findings.map((finding) => finding.severity));
  return {
    analysisStatus: analysis.analysisStatus,
    analysedAt: analysis.analysedAt,
    findings: analysis.findings.length,
    ...(top && { topSeverity: top }),
    ...(analysis.summary?.abstract && { abstract: analysis.summary.abstract }),
  };
}
