/** Per-project memory policy. Missing policy fails closed (`enabled: false`); new projects default `enabled: true` in `createProject`. */
export interface ProjectMemorySettings {
  /** Summarize this project's past conversations locally and add the summary to new sessions. */
  enabled: boolean
  /** Let the agent record durable lessons with the `learn` tool. */
  learn: boolean
}

export const DEFAULT_PROJECT_MEMORY_SETTINGS: ProjectMemorySettings = {
  enabled: false,
  learn: false
}

export interface ProjectMemoryLesson {
  /** Zero-based position among the lessons in `learned.md`, newest first. */
  index: number
  text: string
}

export const EMPIRICAL_MEMORY_KINDS = ['finding', 'dataset_fact', 'hypothesis_verdict'] as const
export type EmpiricalMemoryKind = (typeof EMPIRICAL_MEMORY_KINDS)[number]

export const EMPIRICAL_MEMORY_STATUSES = ['verified', 'exploratory', 'refuted'] as const
export type EmpiricalMemoryStatus = (typeof EMPIRICAL_MEMORY_STATUSES)[number]

export interface EmpiricalMemoryEntry {
  id: string
  kind: EmpiricalMemoryKind
  statement: string
  evidencePaths: string[]
  artifactSha256?: Record<string, string>
  planRunId?: string
  status: EmpiricalMemoryStatus
  updatedAt: string
  /** Computed at read time when workspace files are accessible; never persisted as ground truth. */
  stalePaths?: string[]
}

export interface SaveEmpiricalMemoryInput {
  kind: EmpiricalMemoryKind
  statement: string
  evidencePaths: string[]
  planRunId?: string
  status?: EmpiricalMemoryStatus
}

export interface ProjectMemorySnapshot {
  projectId: string
  settings: ProjectMemorySettings
  /** Contents of `memory_summary.md`; empty until the first background summary finishes. */
  summary: string
  summaryUpdatedAt: string | null
  lessons: ProjectMemoryLesson[]
  empirical: EmpiricalMemoryEntry[]
}

export function normalizeProjectMemorySettings(value: unknown): ProjectMemorySettings {
  if (!value || typeof value !== 'object') return { ...DEFAULT_PROJECT_MEMORY_SETTINGS }
  const record = value as Record<string, unknown>
  const enabled = record.enabled === true
  return { enabled, learn: enabled && record.learn === true }
}

/**
 * Resolves the effective memory policy for a session by combining the global master switch
 * with the project's own memory settings. When `globalEnabled` is false, memory is paused
 * for all projects without mutating each project's stored preference.
 */
export function resolveEffectiveProjectMemorySettings(
  projectMemory: unknown,
  globalEnabled: boolean
): ProjectMemorySettings {
  if (!globalEnabled) return { enabled: false, learn: false }
  return normalizeProjectMemorySettings(projectMemory)
}

export interface ProjectMemoryBatchClearResult {
  cleared: string[]
  failed: Array<{ id: string; error: string }>
}
