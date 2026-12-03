import { getUiLocale } from '../../../lib/i18n'
import type {
  EmpiricalMemoryStatus,
  ProjectMemorySnapshot
} from '../../../../../shared/projectMemoryTypes'

export type MemoryLayerTab = 'empirical' | 'procedural'

export function isProjectMemorySnapshotEmpty(snapshot: ProjectMemorySnapshot | null): boolean {
  return (
    snapshot !== null &&
    !snapshot.summary &&
    snapshot.lessons.length === 0 &&
    (snapshot.empirical?.length ?? 0) === 0
  )
}

export function defaultMemoryLayerTab(
  snapshot: Pick<ProjectMemorySnapshot, 'lessons' | 'empirical'>
): MemoryLayerTab {
  const empiricalCount = snapshot.empirical?.length ?? 0
  const lessonsCount = snapshot.lessons.length
  if (empiricalCount > 0 && lessonsCount === 0) return 'empirical'
  if (lessonsCount > 0 && empiricalCount === 0) return 'procedural'
  return 'empirical'
}

export function resolveMemoryLayerTab(
  selectedTab: MemoryLayerTab | null,
  snapshot: Pick<ProjectMemorySnapshot, 'lessons' | 'empirical'>
): MemoryLayerTab {
  return selectedTab ?? defaultMemoryLayerTab(snapshot)
}

export function empiricalStatusChipColor(
  status: EmpiricalMemoryStatus
): 'success' | 'info' | 'warning' {
  if (status === 'verified') return 'success'
  if (status === 'refuted') return 'warning'
  return 'info'
}

export function formatMemoryTimestamp(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(getUiLocale())
}
