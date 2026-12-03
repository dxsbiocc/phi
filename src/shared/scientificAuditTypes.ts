export const SCIENTIFIC_AUDIT_SEVERITIES = ['critical', 'major', 'minor', 'note'] as const
export type ScientificAuditSeverity = (typeof SCIENTIFIC_AUDIT_SEVERITIES)[number]

export const SCIENTIFIC_AUDIT_CATEGORIES = [
  'metric_mismatch',
  'data_leakage',
  'pseudoreplication',
  'overclaim',
  'provenance_gap',
  'stale_artifact',
  'notebook_hygiene',
  'untested_hypothesis'
] as const
export type ScientificAuditCategory = (typeof SCIENTIFIC_AUDIT_CATEGORIES)[number]

export type ScientificAuditRiskLevel = 'clean' | 'attention' | 'high'

export interface ScientificAuditFinding {
  id: string
  severity: ScientificAuditSeverity
  category: ScientificAuditCategory
  title: string
  detail: string
  claim?: string
  evidencePath?: string
  stepId?: string
  recommendation?: string
}

export interface PlanRunAuditSummary {
  riskLevel: ScientificAuditRiskLevel
  criticalCount: number
  warningCount: number
  topWarnings: string[]
}

export interface ScientificAuditPacket {
  compiledAt: string
  runId: string
  sessionId: string
  goal: string
  researchQuestion?: string
  riskLevel: ScientificAuditRiskLevel
  findings: ScientificAuditFinding[]
  summary: PlanRunAuditSummary
  provenance: {
    hypothesisCount: number
    artifactCount: number
    wrapperRunCount: number
    notebookCount: number
    keyMetricCount: number
    postHocReplanCount: number
  }
  markdownBrief: string
}
