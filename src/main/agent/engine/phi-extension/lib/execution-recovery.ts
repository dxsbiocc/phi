/**
 * Disconnect reconciliation, bounded subtask failure-recovery budgets, and
 * CSR + reference-snapshot partial-redo planning (§3.2, §3.4, §4.4 of
 * docs/design/capability-routing-and-env-parity.zh-CN.md).
 *
 * Pure TypeScript module inside `phi-extension/lib`.
 */

import type { ExecutionEvidenceRecord, FailureCategory } from './execution-evidence'

export interface ReconcileAction {
  readonly action:
    | 'verify_from_persisted'
    | 'reconcile_by_wrapper_run'
    | 'reconcile_by_agent_run'
    | 'reconcile_by_request_log'
    | 'mark_unknown_and_pause'
  readonly targetId?: string
  readonly allowResubmit: false
}

export function planExecutionReconciliation(record: ExecutionEvidenceRecord): ReconcileAction {
  if (record.terminalReceived) {
    return { action: 'verify_from_persisted', targetId: record.executionId, allowResubmit: false }
  }
  if (record.wrapperRunId) {
    return {
      action: 'reconcile_by_wrapper_run',
      targetId: record.wrapperRunId,
      allowResubmit: false
    }
  }
  if (record.agentRunId) {
    return { action: 'reconcile_by_agent_run', targetId: record.agentRunId, allowResubmit: false }
  }
  if (record.requestId) {
    return { action: 'reconcile_by_request_log', targetId: record.requestId, allowResubmit: false }
  }
  return { action: 'mark_unknown_and_pause', allowResubmit: false }
}

export interface RecoveryAttemptRequest {
  readonly subtaskId: string
  readonly failureCategory: FailureCategory
  readonly conditionFingerprint: string
  readonly failureEventId: string
  readonly conditionChangedSinceLastAttempt: boolean
  readonly confirmedReplayable?: boolean
}

export interface RecoveryDecision {
  readonly allowed: boolean
  readonly reason: string
  readonly totalUsed: number
  readonly maxTotal: number
  readonly deduplicated?: boolean
}

const NON_AUTO_RECOVERABLE_CATEGORIES = new Set<FailureCategory>([
  'user_denied_or_cancelled',
  'scientific_or_permission_block',
  'unknown'
])

interface SubtaskBudgetState {
  totalUsed: number
  usedByCategory: Map<FailureCategory, number>
  seenFailureEvents: Set<string>
  seenFingerprints: Set<string>
}

export class SubtaskRecoveryBudget {
  readonly maxTotalRepairs: number
  readonly maxPerCategory: number
  private readonly bySubtask = new Map<string, SubtaskBudgetState>()

  constructor(options?: { maxTotalRepairs?: number; maxPerCategory?: number }) {
    this.maxTotalRepairs = options?.maxTotalRepairs ?? 2
    this.maxPerCategory = options?.maxPerCategory ?? 1
  }

  private getState(subtaskId: string): SubtaskBudgetState {
    let state = this.bySubtask.get(subtaskId)
    if (!state) {
      state = {
        totalUsed: 0,
        usedByCategory: new Map(),
        seenFailureEvents: new Set(),
        seenFingerprints: new Set()
      }
      this.bySubtask.set(subtaskId, state)
    }
    return state
  }

  requestRecovery(req: RecoveryAttemptRequest): RecoveryDecision {
    const state = this.getState(req.subtaskId)

    if (NON_AUTO_RECOVERABLE_CATEGORIES.has(req.failureCategory)) {
      return {
        allowed: false,
        reason: `Failure category "${req.failureCategory}" is not eligible for automatic recovery.`,
        totalUsed: state.totalUsed,
        maxTotal: this.maxTotalRepairs
      }
    }

    if (state.seenFailureEvents.has(req.failureEventId)) {
      return {
        allowed: false,
        reason: `Failure event "${req.failureEventId}" already handled (concurrent callback deduplicated).`,
        totalUsed: state.totalUsed,
        maxTotal: this.maxTotalRepairs,
        deduplicated: true
      }
    }

    const isReplayableTransient =
      req.failureCategory === 'transient_service' && req.confirmedReplayable === true
    if (
      (!req.conditionChangedSinceLastAttempt ||
        state.seenFingerprints.has(req.conditionFingerprint)) &&
      !isReplayableTransient
    ) {
      return {
        allowed: false,
        reason: 'Identical failure condition with no change; raw retry is forbidden.',
        totalUsed: state.totalUsed,
        maxTotal: this.maxTotalRepairs
      }
    }

    const catCount = state.usedByCategory.get(req.failureCategory) ?? 0
    if (catCount >= this.maxPerCategory) {
      return {
        allowed: false,
        reason: `Category budget exhausted for "${req.failureCategory}" (${catCount}/${this.maxPerCategory}).`,
        totalUsed: state.totalUsed,
        maxTotal: this.maxTotalRepairs
      }
    }

    const isRetrievalRequery = req.failureCategory === 'retrieval_empty'
    if (!isRetrievalRequery && state.totalUsed >= this.maxTotalRepairs) {
      return {
        allowed: false,
        reason: `Subtask recovery budget exhausted (${state.totalUsed}/${this.maxTotalRepairs}).`,
        totalUsed: state.totalUsed,
        maxTotal: this.maxTotalRepairs
      }
    }

    state.seenFailureEvents.add(req.failureEventId)
    state.seenFingerprints.add(req.conditionFingerprint)
    state.usedByCategory.set(req.failureCategory, catCount + 1)
    if (!isRetrievalRequery) {
      state.totalUsed += 1
    }

    return {
      allowed: true,
      reason: 'Recovery authorized within subtask budget.',
      totalUsed: state.totalUsed,
      maxTotal: this.maxTotalRepairs
    }
  }

  rollbackRecovery(req: {
    readonly subtaskId: string
    readonly failureCategory: FailureCategory
    readonly conditionFingerprint: string
    readonly failureEventId: string
  }): void {
    const state = this.bySubtask.get(req.subtaskId)
    if (!state) return
    if (state.seenFailureEvents.delete(req.failureEventId)) {
      if (req.failureCategory !== 'retrieval_empty') {
        state.totalUsed = Math.max(0, state.totalUsed - 1)
      }
      const prevCat = state.usedByCategory.get(req.failureCategory) ?? 0
      if (prevCat <= 1) state.usedByCategory.delete(req.failureCategory)
      else state.usedByCategory.set(req.failureCategory, prevCat - 1)
      state.seenFingerprints.delete(req.conditionFingerprint)
    }
  }

  getUsedCount(subtaskId?: string): number {
    if (subtaskId !== undefined) {
      return this.bySubtask.get(subtaskId)?.totalUsed ?? 0
    }
    let total = 0
    for (const state of this.bySubtask.values()) total += state.totalUsed
    return total
  }

  serialize(): SubtaskRecoveryBudgetSnapshot {
    const subtasks: Record<string, SerializedSubtaskBudgetState> = {}
    for (const [subtaskId, state] of this.bySubtask.entries()) {
      subtasks[subtaskId] = {
        totalUsed: state.totalUsed,
        usedByCategory: Object.fromEntries(state.usedByCategory.entries()),
        seenFailureEvents: [...state.seenFailureEvents],
        seenFingerprints: [...state.seenFingerprints]
      }
    }
    return {
      maxTotalRepairs: this.maxTotalRepairs,
      maxPerCategory: this.maxPerCategory,
      subtasks
    }
  }

  restore(snapshot: SubtaskRecoveryBudgetSnapshot): void {
    this.bySubtask.clear()
    for (const [subtaskId, raw] of Object.entries(snapshot.subtasks ?? {})) {
      if (!raw || typeof raw !== 'object') continue
      const usedByCategory = new Map<FailureCategory, number>()
      for (const [cat, count] of Object.entries(raw.usedByCategory ?? {})) {
        if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
          usedByCategory.set(cat as FailureCategory, count)
        }
      }
      this.bySubtask.set(subtaskId, {
        totalUsed:
          typeof raw.totalUsed === 'number' && Number.isFinite(raw.totalUsed) ? raw.totalUsed : 0,
        usedByCategory,
        seenFailureEvents: new Set(
          Array.isArray(raw.seenFailureEvents)
            ? raw.seenFailureEvents.filter((v): v is string => typeof v === 'string')
            : []
        ),
        seenFingerprints: new Set(
          Array.isArray(raw.seenFingerprints)
            ? raw.seenFingerprints.filter((v): v is string => typeof v === 'string')
            : []
        )
      })
    }
  }
}

export interface SerializedSubtaskBudgetState {
  readonly totalUsed: number
  readonly usedByCategory: Readonly<Record<string, number>>
  readonly seenFailureEvents: readonly string[]
  readonly seenFingerprints: readonly string[]
}

export interface SubtaskRecoveryBudgetSnapshot {
  readonly maxTotalRepairs: number
  readonly maxPerCategory: number
  readonly subtasks: Readonly<Record<string, SerializedSubtaskBudgetState>>
}

export interface PartialRedoNode {
  readonly stepId: string
  readonly dependsOn: readonly string[]
  readonly inputDigestRecorded: string
  readonly inputDigestCurrent: string
  readonly outputVerified: boolean
}

export interface PartialRedoPlanResult {
  readonly redoStepIds: readonly string[]
  readonly reusedStepIds: readonly string[]
}

const EMPTY_STEP_IDS: readonly string[] = Object.freeze([])
const EMPTY_REDO_RESULT: PartialRedoPlanResult = Object.freeze({
  redoStepIds: EMPTY_STEP_IDS,
  reusedStepIds: EMPTY_STEP_IDS
})

interface CachedPartialRedoGraph {
  readonly deeplyFrozen: boolean
  readonly stepIds: readonly string[]
  readonly dependsOnRefs: ReadonlyArray<readonly string[]>
  readonly lastRecordedRefs: Array<string | undefined>
  readonly lastCurrentRefs: Array<string | undefined>
  readonly lastVerifiedFlags: Uint8Array
  readonly topological: boolean
  readonly depOffsets?: Int32Array
  readonly depTargets?: Int32Array
  readonly revOffsets?: Int32Array
  readonly revTargets?: Int32Array
  readonly scratchFlags: Uint8Array
  readonly scratchDirty: Uint8Array
  readonly scratchQueue?: Int32Array
  lastResult?: PartialRedoPlanResult
}

function isDataPropertyNode(node: PartialRedoNode): boolean {
  if (!Object.isFrozen(node) || !Object.isFrozen(node.dependsOn)) return false
  const d1 = Object.getOwnPropertyDescriptor(node, 'stepId')
  const d2 = Object.getOwnPropertyDescriptor(node, 'dependsOn')
  const d3 = Object.getOwnPropertyDescriptor(node, 'inputDigestRecorded')
  const d4 = Object.getOwnPropertyDescriptor(node, 'inputDigestCurrent')
  const d5 = Object.getOwnPropertyDescriptor(node, 'outputVerified')
  return Boolean(
    d1 &&
    'value' in d1 &&
    d2 &&
    'value' in d2 &&
    d3 &&
    'value' in d3 &&
    d4 &&
    'value' in d4 &&
    d5 &&
    'value' in d5
  )
}

const partialRedoNodeOrderCache = new WeakMap<readonly PartialRedoNode[], CachedPartialRedoGraph>()
let mruRedoNodes0: readonly PartialRedoNode[] | null = null
let mruRedoGraph0: CachedPartialRedoGraph | null = null
let mruRedoNodes1: readonly PartialRedoNode[] | null = null
let mruRedoGraph1: CachedPartialRedoGraph | null = null

function compilePartialRedoGraph(nodes: readonly PartialRedoNode[]): CachedPartialRedoGraph {
  const n = nodes.length
  const stepIds = new Array<string>(n)
  const dependsOnRefs = new Array<readonly string[]>(n)
  const indexById = new Map<string, number>()
  let deeplyFrozen = Object.isFrozen(nodes)
  for (let i = 0; i < n; i += 1) {
    const node = nodes[i]!
    if (deeplyFrozen && !isDataPropertyNode(node)) deeplyFrozen = false
    stepIds[i] = node.stepId
    dependsOnRefs[i] = node.dependsOn
    indexById.set(node.stepId, i)
  }

  let topological = true
  let totalValidEdges = 0
  for (let i = 0; i < n; i += 1) {
    const deps = dependsOnRefs[i]!
    for (let d = 0; d < deps.length; d += 1) {
      const depIdx = indexById.get(deps[d]!)
      if (depIdx === undefined) continue
      totalValidEdges += 1
      if (depIdx >= i) topological = false
    }
  }

  if (topological) {
    const depOffsets = new Int32Array(n + 1)
    const depTargets = new Int32Array(totalValidEdges)
    let cursor = 0
    for (let i = 0; i < n; i += 1) {
      depOffsets[i] = cursor
      const deps = dependsOnRefs[i]!
      for (let d = 0; d < deps.length; d += 1) {
        const depIdx = indexById.get(deps[d]!)
        if (depIdx !== undefined) depTargets[cursor++] = depIdx
      }
    }
    depOffsets[n] = cursor
    return {
      deeplyFrozen,
      stepIds,
      dependsOnRefs,
      lastRecordedRefs: new Array<string | undefined>(n),
      lastCurrentRefs: new Array<string | undefined>(n),
      lastVerifiedFlags: new Uint8Array(n),
      topological: true,
      depOffsets,
      depTargets,
      scratchFlags: new Uint8Array(n),
      scratchDirty: new Uint8Array(n)
    }
  }

  const outCounts = new Int32Array(n)
  for (let i = 0; i < n; i += 1) {
    const deps = dependsOnRefs[i]!
    for (let d = 0; d < deps.length; d += 1) {
      const depIdx = indexById.get(deps[d]!)
      if (depIdx !== undefined) outCounts[depIdx] += 1
    }
  }
  const revOffsets = new Int32Array(n + 1)
  let sum = 0
  for (let i = 0; i < n; i += 1) {
    revOffsets[i] = sum
    sum += outCounts[i]!
  }
  revOffsets[n] = sum
  const writeHeads = revOffsets.slice(0, n)
  const revTargets = new Int32Array(totalValidEdges)
  for (let i = 0; i < n; i += 1) {
    const deps = dependsOnRefs[i]!
    for (let d = 0; d < deps.length; d += 1) {
      const depIdx = indexById.get(deps[d]!)
      if (depIdx !== undefined) {
        const pos = writeHeads[depIdx]!
        revTargets[pos] = i
        writeHeads[depIdx] = pos + 1
      }
    }
  }
  return {
    deeplyFrozen,
    stepIds,
    dependsOnRefs,
    lastRecordedRefs: new Array<string | undefined>(n),
    lastCurrentRefs: new Array<string | undefined>(n),
    lastVerifiedFlags: new Uint8Array(n),
    topological: false,
    revOffsets,
    revTargets,
    scratchFlags: new Uint8Array(n),
    scratchDirty: new Uint8Array(n),
    scratchQueue: new Int32Array(n)
  }
}

function getOrCompilePartialRedoGraph(nodes: readonly PartialRedoNode[]): CachedPartialRedoGraph {
  if (nodes === mruRedoNodes0 && mruRedoGraph0) return mruRedoGraph0
  if (nodes === mruRedoNodes1 && mruRedoGraph1) return mruRedoGraph1
  let graph = partialRedoNodeOrderCache.get(nodes)
  if (!graph) {
    graph = compilePartialRedoGraph(nodes)
    partialRedoNodeOrderCache.set(nodes, graph)
  }
  mruRedoNodes1 = mruRedoNodes0
  mruRedoGraph1 = mruRedoGraph0
  mruRedoNodes0 = nodes
  mruRedoGraph0 = graph
  return graph
}

function matchesCachedInputsByPointer(
  nodes: readonly PartialRedoNode[],
  graph: CachedPartialRedoGraph
): boolean {
  if (!graph.lastResult) return false
  if (graph.deeplyFrozen) return true
  const n = nodes.length
  const stepIds = graph.stepIds
  if (stepIds.length !== n) return false
  const dependsOnRefs = graph.dependsOnRefs
  const recRefs = graph.lastRecordedRefs
  const curRefs = graph.lastCurrentRefs
  const verFlags = graph.lastVerifiedFlags
  for (let i = 0; i < n; i += 1) {
    const node = nodes[i]!
    if (
      node.inputDigestRecorded !== recRefs[i] ||
      node.inputDigestCurrent !== curRefs[i] ||
      (node.outputVerified ? 1 : 0) !== verFlags[i] ||
      node.stepId !== stepIds[i] ||
      node.dependsOn !== dependsOnRefs[i]
    ) {
      return false
    }
  }
  return true
}

export function planPartialRedo(nodes: readonly PartialRedoNode[]): PartialRedoPlanResult {
  const n = nodes.length
  if (n === 0) return EMPTY_REDO_RESULT

  let graph = getOrCompilePartialRedoGraph(nodes)
  if (matchesCachedInputsByPointer(nodes, graph)) {
    return graph.lastResult!
  }

  if (graph.stepIds.length !== n) {
    graph = compilePartialRedoGraph(nodes)
    partialRedoNodeOrderCache.set(nodes, graph)
    mruRedoNodes0 = nodes
    mruRedoGraph0 = graph
  } else {
    const stepIdsCheck = graph.stepIds
    const depsCheck = graph.dependsOnRefs
    for (let i = 0; i < n; i += 1) {
      const node = nodes[i]!
      if (node.stepId !== stepIdsCheck[i] || node.dependsOn !== depsCheck[i]) {
        graph = compilePartialRedoGraph(nodes)
        partialRedoNodeOrderCache.set(nodes, graph)
        if (mruRedoNodes0 === nodes) mruRedoGraph0 = graph
        else if (mruRedoNodes1 === nodes) mruRedoGraph1 = graph
        break
      }
    }
  }

  const stepIds = graph.stepIds
  const recRefs = graph.lastRecordedRefs
  const curRefs = graph.lastCurrentRefs
  const verFlags = graph.lastVerifiedFlags
  const scratchDirty = graph.scratchDirty
  let firstDirtyIdx = -1

  for (let i = 0; i < n; i += 1) {
    const node = nodes[i]!
    const rec = node.inputDigestRecorded
    const cur = node.inputDigestCurrent
    const ver = node.outputVerified ? 1 : 0
    recRefs[i] = rec
    curRefs[i] = cur
    verFlags[i] = ver
    const isDirty = ver === 0 || rec !== cur ? 1 : 0
    scratchDirty[i] = isDirty
    if (isDirty === 1 && firstDirtyIdx === -1) {
      firstDirtyIdx = i
    }
  }

  if (firstDirtyIdx === -1) {
    const result: PartialRedoPlanResult = Object.freeze({
      redoStepIds: EMPTY_STEP_IDS,
      reusedStepIds: Object.freeze(stepIds.slice())
    })
    graph.lastResult = result
    return result
  }

  const redoFlags = graph.scratchFlags
  redoFlags.fill(0)
  let redoCount = 0

  if (graph.topological) {
    const depOffsets = graph.depOffsets!
    const depTargets = graph.depTargets!
    for (let i = firstDirtyIdx; i < n; i += 1) {
      if (scratchDirty[i] === 1) {
        redoFlags[i] = 1
        redoCount += 1
        continue
      }
      const end = depOffsets[i + 1]!
      for (let e = depOffsets[i]!; e < end; e += 1) {
        if (redoFlags[depTargets[e]!] === 1) {
          redoFlags[i] = 1
          redoCount += 1
          break
        }
      }
    }
  } else {
    const revOffsets = graph.revOffsets!
    const revTargets = graph.revTargets!
    const queue = graph.scratchQueue!
    let tail = 0
    for (let i = firstDirtyIdx; i < n; i += 1) {
      if (scratchDirty[i] === 1) {
        redoFlags[i] = 1
        redoCount += 1
        queue[tail++] = i
      }
    }
    let head = 0
    while (head < tail) {
      const cur = queue[head++]!
      const end = revOffsets[cur + 1]!
      for (let e = revOffsets[cur]!; e < end; e += 1) {
        const child = revTargets[e]!
        if (redoFlags[child] === 0) {
          redoFlags[child] = 1
          redoCount += 1
          queue[tail++] = child
        }
      }
    }
  }

  const redoStepIds = new Array<string>(redoCount)
  const reusedStepIds = new Array<string>(n - redoCount)
  let rIdx = 0
  let uIdx = 0
  for (let i = 0; i < n; i += 1) {
    if (redoFlags[i] === 1) redoStepIds[rIdx++] = stepIds[i]!
    else reusedStepIds[uIdx++] = stepIds[i]!
  }
  const result: PartialRedoPlanResult = Object.freeze({
    redoStepIds: redoCount > 0 ? Object.freeze(redoStepIds) : EMPTY_STEP_IDS,
    reusedStepIds: n - redoCount > 0 ? Object.freeze(reusedStepIds) : EMPTY_STEP_IDS
  })
  graph.lastResult = result
  return result
}
