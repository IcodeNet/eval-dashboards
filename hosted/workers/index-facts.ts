import { analyzeRun } from '../../src/analytics/run-analytics.js';
import { gateDecisionFromResult } from '../../src/gates/decision.js';
import { evaluateReportPolicy } from '../../src/gates/evaluate-policy.js';
import type { GateConfig } from '../../src/gates/check-gates.js';
import { rowMatchedExpectation, summarizeReport, type EvalReportV1 } from '../../src/model/eval-report-v1.js';

export interface IndexPolicy { id: string; version: string; gateConfig: GateConfig }
const measured = (value: number | undefined) => value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;

/** Original observations remain unchanged; reuse the portable decision/metric functions. */
export function buildArtifactIndex(report: EvalReportV1, source: { sha256: string; revision: number }, policy?: IndexPolicy) {
  const { run: _run, suites: _suites, ...summary } = summarizeReport(report);
  const manifests = new Map<string, NonNullable<EvalReportV1['suiteManifests']>>();
  for (const manifest of report.suiteManifests ?? []) {
    const list = manifests.get(manifest.name) ?? []; list.push(manifest); manifests.set(manifest.name, list);
  }
  if (policy && (!policy.id || !policy.version)) throw new Error('Invalid indexing policy identity');
  return {
    schemaVersion: 'eval-index/v1' as const,
    sourceSha256: source.sha256, revision: source.revision, runId: report.run.id,
    generatedAt: report.run.generatedAt, generatedAtMs: Date.parse(report.run.generatedAt),
    summary, analytics: analyzeRun(report),
    decision: policy ? evaluateReportPolicy({ current: report, gateConfig: policy.gateConfig }).gateDecision : gateDecisionFromResult(),
    policy: policy ?? null,
    rows: report.rows.map(row => {
      const candidates = manifests.get(row.suite) ?? [];
      const manifest = candidates.length === 1 ? candidates[0] : undefined;
      return { id: row.id, suite: row.suite, passed: row.passed, matchedExpectation: rowMatchedExpectation(row),
        kind: row.kind ?? null, severity: row.severity ?? null, category: row.category ?? null,
        datasetId: row.datasetId ?? null, scenarioId: row.scenarioId ?? null,
        datasetVersion: manifest?.datasetVersion ?? null, rubricVersion: manifest?.rubricVersion ?? null,
        graderVersion: manifest?.graderVersion ?? null, riskArea: manifest?.riskArea ?? null,
        scoreDirection: manifest?.scoreDirection ?? null, promptVersion: row.promptVersion ?? null,
        agentVersion: row.agentVersion ?? null, judgeModel: row.judgeModel ?? null, score: row.score ?? null,
        costUsd: measured(row.usage?.costUsd), totalTokens: measured(row.usage?.totalTokens), durationMs: measured(row.durationMs) };
    }),
  };
}
export type ArtifactIndex = ReturnType<typeof buildArtifactIndex>;
