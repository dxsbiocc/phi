import type { PlanMethodIntent } from '../../../../../shared/planRunTypes'

export interface MethodIntentDiffEntry {
  readonly kind: 'added' | 'changed' | 'removed'
  readonly id: string
  readonly previous?: PlanMethodIntent
  readonly next?: PlanMethodIntent
}

export function canonicalizeMethodIntentForUi(intent: PlanMethodIntent): string {
  const dedupSort = (items: readonly string[]): string[] => [...new Set(items)].sort()
  const scope = intent.scope
    ? {
        ...(intent.scope.stepIds?.length ? { stepIds: dedupSort(intent.scope.stepIds) } : {}),
        ...(intent.scope.inputPaths?.length
          ? { inputPaths: dedupSort(intent.scope.inputPaths) }
          : {}),
        ...(intent.scope.deliverables?.length
          ? { deliverables: dedupSort(intent.scope.deliverables) }
          : {})
      }
    : {}
  const target =
    intent.target.kind === 'methodology'
      ? {
          kind: 'methodology',
          name: intent.target.name,
          ...(intent.target.conditions?.length
            ? { conditions: dedupSort(intent.target.conditions) }
            : {})
        }
      : intent.target.kind === 'mcp'
        ? {
            kind: 'mcp',
            server: intent.target.server,
            tool: intent.target.tool,
            ...(intent.target.source ? { source: intent.target.source } : {}),
            ...(intent.target.packageId ? { packageId: intent.target.packageId } : {}),
            ...(intent.target.versionConstraint
              ? { versionConstraint: intent.target.versionConstraint }
              : {}),
            ...(intent.target.entryFingerprint
              ? { entryFingerprint: intent.target.entryFingerprint }
              : {})
          }
        : {
            kind: intent.target.kind,
            id: intent.target.id ?? '',
            ...(intent.target.source ? { source: intent.target.source } : {}),
            ...(intent.target.packageId ? { packageId: intent.target.packageId } : {}),
            ...(intent.target.versionConstraint
              ? { versionConstraint: intent.target.versionConstraint }
              : {}),
            ...(intent.target.entryFingerprint
              ? { entryFingerprint: intent.target.entryFingerprint }
              : {})
          }
  return JSON.stringify({
    id: intent.id,
    mode: intent.mode,
    target,
    scope
  })
}

export function computeMethodIntentDiffForUi(
  previous: readonly PlanMethodIntent[],
  next: readonly PlanMethodIntent[]
): MethodIntentDiffEntry[] {
  const prevMap = new Map(previous.map((item) => [item.id, item]))
  const nextMap = new Map(next.map((item) => [item.id, item]))
  const entries: MethodIntentDiffEntry[] = []
  for (const [id, item] of nextMap) {
    const prev = prevMap.get(id)
    if (!prev) {
      entries.push({ kind: 'added', id, next: item })
    } else if (canonicalizeMethodIntentForUi(prev) !== canonicalizeMethodIntentForUi(item)) {
      entries.push({ kind: 'changed', id, previous: prev, next: item })
    }
  }
  for (const [id, item] of prevMap) {
    if (!nextMap.has(id)) {
      entries.push({ kind: 'removed', id, previous: item })
    }
  }
  return entries
}
