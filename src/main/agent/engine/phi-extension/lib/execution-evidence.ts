/**
 * Execution evidence aggregation, artifact provenance verification,
 * disconnect reconciliation, bounded failure recovery, and partial-redo
 * planning (§3.2, §3.3, §3.4, §4.4, §5.1 of
 * docs/design/capability-routing-and-env-parity.zh-CN.md).
 *
 * Pure TypeScript module inside `phi-extension/lib`.
 */

import type { CanonicalCapabilityRef } from './capability-discovery'

export type ExecutionStatus =
  'submitted_only' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'

export type EvidenceLevel = 'L0' | 'L1' | 'L2' | 'L3' | 'L4'

export type FailureCategory =
  | 'retrieval_empty'
  | 'not_activated'
  | 'env_missing_dep'
  | 'param_error'
  | 'input_format_adaptable'
  | 'transient_service'
  | 'verification_failed'
  | 'scientific_or_permission_block'
  | 'user_denied_or_cancelled'
  | 'unknown'

export interface ExecutionInputRef {
  readonly host: string
  readonly canonicalPath: string
  readonly contentDigest: string
  readonly contextVersion?: string
}

export interface ArtifactEvidenceRecord {
  readonly artifactId: string
  readonly producedByExecutionId: string
  readonly host: string
  readonly path: string
  readonly contentDigest: string
  readonly role: 'primary' | 'derived'
  readonly upstreamArtifactIds?: readonly string[]
  readonly upstreamDigests?: Readonly<Record<string, string>>
  readonly verified?: boolean
  readonly overwrittenOrUnattributed?: boolean
}

export interface ToolExecutionReceipt {
  readonly eventId: string
  readonly executionId: string
  readonly seq: number
  readonly kind: 'submit' | 'status' | 'wait' | 'terminal' | 'artifact_register'
  readonly timestamp: string
  readonly planRunId?: string
  readonly planRevision?: number
  readonly stepId?: string
  readonly attempt?: number
  readonly sessionRunId?: string
  readonly agentRunId?: string
  readonly toolCallId?: string
  readonly requestId?: string
  readonly wrapperRunId?: string
  readonly capability?: CanonicalCapabilityRef
  readonly capabilityVersion?: string
  readonly status?: ExecutionStatus
  readonly schemaValid?: boolean
  readonly failureCategory?: FailureCategory
  readonly actualInputs?: readonly ExecutionInputRef[]
  readonly effectiveParamsDigest?: string
  readonly controlHost?: string
  readonly computeHost?: string
  readonly envFingerprint?: string
  readonly artifacts?: readonly ArtifactEvidenceRecord[]
  readonly resultRef?: string
}

export interface ExecutionEvidenceRecord {
  readonly executionId: string
  readonly requestId?: string
  readonly agentRunId?: string
  readonly wrapperRunId?: string
  readonly planRunId?: string
  readonly planRevision?: number
  readonly stepId?: string
  readonly attempt?: number
  readonly sessionRunId?: string
  readonly capability?: CanonicalCapabilityRef
  readonly capabilityVersion?: string
  readonly status: ExecutionStatus
  readonly submitted: boolean
  readonly terminalReceived: boolean
  readonly schemaValid?: boolean
  readonly failureCategory?: FailureCategory
  readonly actualInputs: readonly ExecutionInputRef[]
  readonly effectiveParamsDigest?: string
  readonly controlHost?: string
  readonly computeHost?: string
  readonly envFingerprint?: string
  readonly artifacts: readonly ArtifactEvidenceRecord[]
  readonly resultRefs: readonly string[]
  readonly processedEventIds: readonly string[]
  readonly lastSeq: number
}

const TERMINAL_STATUSES = new Set<ExecutionStatus>(['succeeded', 'failed', 'cancelled'])
const EMPTY_INPUTS: readonly ExecutionInputRef[] = Object.freeze([])
const EMPTY_ARTIFACTS: readonly ArtifactEvidenceRecord[] = Object.freeze([])
const EMPTY_RESULT_REFS: readonly string[] = Object.freeze([])
const EMPTY_GAP_LIST: readonly string[] = Object.freeze([])
const OK_L3_RESULT: EvidenceVerificationResult = Object.freeze({
  level: 'L3',
  ok: true,
  gaps: EMPTY_GAP_LIST,
  productFailed: false,
  methodFailed: false
})
const OK_L4_RESULT: EvidenceVerificationResult = Object.freeze({
  level: 'L4',
  ok: true,
  gaps: EMPTY_GAP_LIST,
  productFailed: false,
  methodFailed: false
})
const OK_L2_RESULT: EvidenceVerificationResult = Object.freeze({
  level: 'L2',
  ok: true,
  gaps: EMPTY_GAP_LIST,
  productFailed: false,
  methodFailed: false
})

const EMPTY_EXECUTION_LIST: ExecutionEvidenceRecord[] = []

function inputIdentityKey(ref: ExecutionInputRef): string {
  return `${ref.host}\0${ref.canonicalPath}\0${ref.contentDigest}`
}

const actualInputKeySetCache = new WeakMap<readonly ExecutionInputRef[], ReadonlySet<string>>()
const expectedInputKeysCache = new WeakMap<readonly ExecutionInputRef[], readonly string[]>()
const verifiedInputsMatchCache = new WeakMap<
  readonly ExecutionInputRef[],
  WeakSet<readonly ExecutionInputRef[]>
>()
const intrinsicallyValidPrimaryArtifactArrays = new WeakSet<readonly ArtifactEvidenceRecord[]>()
let mruVerifiedActualInputs: readonly ExecutionInputRef[] | null = null
let mruVerifiedExpectedInputs: readonly ExecutionInputRef[] | null = null

function getActualInputKeySet(inputs: readonly ExecutionInputRef[]): ReadonlySet<string> {
  let set = actualInputKeySetCache.get(inputs)
  if (!set) {
    const built = new Set<string>()
    for (let i = 0; i < inputs.length; i += 1) {
      built.add(inputIdentityKey(inputs[i]!))
    }
    set = built
    actualInputKeySetCache.set(inputs, set)
  }
  return set
}

function getExpectedInputKeys(inputs: readonly ExecutionInputRef[]): readonly string[] {
  let keys = expectedInputKeysCache.get(inputs)
  if (!keys) {
    const built = new Array<string>(inputs.length)
    for (let i = 0; i < inputs.length; i += 1) {
      built[i] = inputIdentityKey(inputs[i]!)
    }
    keys = built
    expectedInputKeysCache.set(inputs, keys)
  }
  return keys
}

interface ScopedRunEvidenceIndex {
  readonly executionIds: Set<string>
  readonly stepIds: Map<string, Set<string>>
  readonly wrapperExecIds: Map<string, string>
  cachedRunSlice?: ExecutionEvidenceRecord[]
  readonly cachedStepSlices: Map<string, ExecutionEvidenceRecord[]>
  readonly cachedWrapperRecords: Map<string, ExecutionEvidenceRecord>
}

export class ExecutionEvidenceStore {
  private readonly records = new Map<string, ExecutionEvidenceRecord>()
  private readonly seenEvents = new Set<string>()
  private readonly artifactsById = new Map<string, ArtifactEvidenceRecord>()
  private readonly byPlanRun = new Map<string, ScopedRunEvidenceIndex>()
  private mruRunId: string | null = null
  private mruRunIndex: ScopedRunEvidenceIndex | null = null

  private getRunIndex(planRunId: string): ScopedRunEvidenceIndex | undefined {
    if (planRunId === this.mruRunId && this.mruRunIndex) return this.mruRunIndex
    const hit = this.byPlanRun.get(planRunId)
    if (hit) {
      this.mruRunId = planRunId
      this.mruRunIndex = hit
    }
    return hit
  }

  private getOrCreateRunIndex(planRunId: string): ScopedRunEvidenceIndex {
    const existing = this.getRunIndex(planRunId)
    if (existing) return existing
    const created: ScopedRunEvidenceIndex = {
      executionIds: new Set<string>(),
      stepIds: new Map<string, Set<string>>(),
      wrapperExecIds: new Map<string, string>(),
      cachedStepSlices: new Map<string, ExecutionEvidenceRecord[]>(),
      cachedWrapperRecords: new Map<string, ExecutionEvidenceRecord>()
    }
    this.byPlanRun.set(planRunId, created)
    this.mruRunId = planRunId
    this.mruRunIndex = created
    return created
  }

  private invalidateScopedSlices(
    planRunId: string | undefined,
    stepId: string | undefined,
    wrapperRunId?: string
  ): void {
    if (!planRunId) return
    const runIndex = this.getRunIndex(planRunId)
    if (!runIndex) return
    runIndex.cachedRunSlice = undefined
    if (stepId) runIndex.cachedStepSlices.delete(stepId)
    if (wrapperRunId) runIndex.cachedWrapperRecords.delete(wrapperRunId)
  }

  private unindexRecord(record: ExecutionEvidenceRecord | undefined): void {
    if (!record?.planRunId) return
    const runIndex = this.getRunIndex(record.planRunId)
    if (!runIndex) return
    runIndex.cachedRunSlice = undefined
    runIndex.executionIds.delete(record.executionId)
    if (record.stepId) {
      runIndex.cachedStepSlices.delete(record.stepId)
      const stepSet = runIndex.stepIds.get(record.stepId)
      if (stepSet) {
        stepSet.delete(record.executionId)
        if (stepSet.size === 0) runIndex.stepIds.delete(record.stepId)
      }
    }
    if (record.wrapperRunId) {
      runIndex.cachedWrapperRecords.delete(record.wrapperRunId)
      if (runIndex.wrapperExecIds.get(record.wrapperRunId) === record.executionId) {
        runIndex.wrapperExecIds.delete(record.wrapperRunId)
      }
    }
    if (runIndex.executionIds.size === 0) {
      this.byPlanRun.delete(record.planRunId)
      if (this.mruRunId === record.planRunId) {
        this.mruRunId = null
        this.mruRunIndex = null
      }
    }
  }

  private indexRecord(record: ExecutionEvidenceRecord): void {
    if (!record.planRunId) return
    const runIndex = this.getOrCreateRunIndex(record.planRunId)
    runIndex.cachedRunSlice = undefined
    runIndex.executionIds.add(record.executionId)
    if (record.stepId) {
      runIndex.cachedStepSlices.delete(record.stepId)
      let stepSet = runIndex.stepIds.get(record.stepId)
      if (!stepSet) {
        stepSet = new Set<string>()
        runIndex.stepIds.set(record.stepId, stepSet)
      }
      stepSet.add(record.executionId)
    }
    if (record.wrapperRunId) {
      runIndex.wrapperExecIds.set(record.wrapperRunId, record.executionId)
      runIndex.cachedWrapperRecords.set(record.wrapperRunId, record)
    }
  }

  ingestReceipt(receipt: ToolExecutionReceipt): {
    applied: boolean
    record: ExecutionEvidenceRecord
  } {
    const dedupeKey = `${receipt.executionId}\0${receipt.eventId}`
    const existing = this.records.get(receipt.executionId)
    if (this.seenEvents.has(dedupeKey) && existing) {
      return { applied: false, record: existing }
    }
    this.seenEvents.add(dedupeKey)

    const prevStatus: ExecutionStatus = existing?.status ?? 'submitted_only'
    let nextStatus = prevStatus
    let terminalReceived = existing?.terminalReceived ?? false
    const submitted = (existing?.submitted ?? false) || receipt.kind === 'submit'
    const isStaleSeq = existing !== undefined && receipt.seq < existing.lastSeq

    if (
      !terminalReceived &&
      receipt.kind === 'terminal' &&
      receipt.status &&
      TERMINAL_STATUSES.has(receipt.status)
    ) {
      nextStatus = receipt.status
      terminalReceived = true
    } else if (!terminalReceived && !isStaleSeq && receipt.status) {
      nextStatus = receipt.status
    }

    const isFirstTerminal = !existing?.terminalReceived && receipt.kind === 'terminal'
    const preferExisting = Boolean(existing?.terminalReceived || (!isFirstTerminal && isStaleSeq))

    let nextArtifacts: readonly ArtifactEvidenceRecord[] = existing?.artifacts ?? EMPTY_ARTIFACTS
    if (
      (receipt.kind === 'terminal' || receipt.kind === 'artifact_register') &&
      receipt.artifacts &&
      receipt.artifacts.length > 0
    ) {
      let mutableArtifacts: ArtifactEvidenceRecord[] | null = null
      for (const art of receipt.artifacts) {
        if (art.producedByExecutionId !== receipt.executionId) continue
        const existingGlobal = this.artifactsById.get(art.artifactId)
        if (existingGlobal && existingGlobal.producedByExecutionId !== receipt.executionId) {
          continue
        }
        mutableArtifacts ??= [...nextArtifacts]
        const existingIdx = mutableArtifacts.findIndex((a) => a.artifactId === art.artifactId)
        if (existingIdx === -1) {
          mutableArtifacts.push(art)
          this.artifactsById.set(art.artifactId, art)
        } else {
          const prev = mutableArtifacts[existingIdx]!
          const merged: ArtifactEvidenceRecord = preferExisting
            ? {
                ...art,
                ...prev,
                verified:
                  prev.verified === false || art.verified === false
                    ? false
                    : (prev.verified ?? art.verified),
                overwrittenOrUnattributed:
                  Boolean(prev.overwrittenOrUnattributed) || Boolean(art.overwrittenOrUnattributed)
              }
            : {
                ...prev,
                ...art,
                verified:
                  prev.verified === false || art.verified === false
                    ? false
                    : (art.verified ?? prev.verified),
                overwrittenOrUnattributed:
                  Boolean(prev.overwrittenOrUnattributed) || Boolean(art.overwrittenOrUnattributed)
              }
          mutableArtifacts[existingIdx] = merged
          this.artifactsById.set(art.artifactId, merged)
        }
      }
      if (mutableArtifacts) nextArtifacts = mutableArtifacts
    }

    const prevRefs = existing?.resultRefs ?? EMPTY_RESULT_REFS
    const nextResultRefs =
      receipt.resultRef && !prevRefs.includes(receipt.resultRef)
        ? [...prevRefs, receipt.resultRef]
        : prevRefs

    const pick = <T>(incoming: T | undefined, current: T | undefined): T | undefined =>
      preferExisting ? (current ?? incoming) : (incoming ?? current)
    const incomingInputs =
      receipt.actualInputs && receipt.actualInputs.length > 0 ? receipt.actualInputs : undefined
    const existingInputs =
      existing?.actualInputs && existing.actualInputs.length > 0 ? existing.actualInputs : undefined

    const nextRecord: ExecutionEvidenceRecord = {
      executionId: receipt.executionId,
      requestId: pick(receipt.requestId, existing?.requestId),
      agentRunId: pick(receipt.agentRunId, existing?.agentRunId),
      wrapperRunId: pick(receipt.wrapperRunId, existing?.wrapperRunId),
      planRunId: pick(receipt.planRunId, existing?.planRunId),
      planRevision: pick(receipt.planRevision, existing?.planRevision),
      stepId: pick(receipt.stepId, existing?.stepId),
      attempt: pick(receipt.attempt, existing?.attempt),
      sessionRunId: pick(receipt.sessionRunId, existing?.sessionRunId),
      capability: pick(receipt.capability, existing?.capability),
      capabilityVersion: pick(receipt.capabilityVersion, existing?.capabilityVersion),
      status: nextStatus,
      submitted,
      terminalReceived,
      schemaValid: pick(receipt.schemaValid, existing?.schemaValid),
      failureCategory: pick(receipt.failureCategory, existing?.failureCategory),
      actualInputs:
        (preferExisting
          ? (existingInputs ?? incomingInputs)
          : (incomingInputs ?? existingInputs)) ?? EMPTY_INPUTS,
      effectiveParamsDigest: pick(receipt.effectiveParamsDigest, existing?.effectiveParamsDigest),
      controlHost: pick(receipt.controlHost, existing?.controlHost),
      computeHost: pick(receipt.computeHost, existing?.computeHost),
      envFingerprint: pick(receipt.envFingerprint, existing?.envFingerprint),
      artifacts: nextArtifacts,
      resultRefs: nextResultRefs,
      processedEventIds: existing
        ? [...existing.processedEventIds, receipt.eventId]
        : [receipt.eventId],
      lastSeq: Math.max(existing?.lastSeq ?? -1, receipt.seq)
    }

    if (
      existing?.planRunId !== nextRecord.planRunId ||
      existing?.stepId !== nextRecord.stepId ||
      existing?.wrapperRunId !== nextRecord.wrapperRunId
    ) {
      this.unindexRecord(existing)
      this.indexRecord(nextRecord)
    } else if (!existing) {
      this.indexRecord(nextRecord)
    } else {
      this.invalidateScopedSlices(nextRecord.planRunId, nextRecord.stepId, nextRecord.wrapperRunId)
      if (nextRecord.planRunId && nextRecord.wrapperRunId) {
        this.getRunIndex(nextRecord.planRunId)?.cachedWrapperRecords.set(
          nextRecord.wrapperRunId,
          nextRecord
        )
      }
    }
    this.records.set(receipt.executionId, nextRecord)
    return { applied: true, record: nextRecord }
  }

  getExecution(executionId: string): ExecutionEvidenceRecord | undefined {
    return this.records.get(executionId)
  }

  getExecutionByWrapperRun(
    planRunId: string,
    wrapperRunId: string
  ): ExecutionEvidenceRecord | undefined {
    const runIndex = this.getRunIndex(planRunId)
    if (!runIndex) return undefined
    const cached = runIndex.cachedWrapperRecords.get(wrapperRunId)
    if (cached) return cached
    const execId = runIndex.wrapperExecIds.get(wrapperRunId)
    if (!execId) return undefined
    const rec = this.records.get(execId)
    if (rec) runIndex.cachedWrapperRecords.set(wrapperRunId, rec)
    return rec
  }

  getArtifact(artifactId: string): ArtifactEvidenceRecord | undefined {
    return this.artifactsById.get(artifactId)
  }

  listExecutions(): ExecutionEvidenceRecord[] {
    return [...this.records.values()]
  }

  listExecutionsForPlanRun(planRunId: string): ExecutionEvidenceRecord[] {
    const runIndex = this.getRunIndex(planRunId)
    if (!runIndex || runIndex.executionIds.size === 0) return EMPTY_EXECUTION_LIST
    if (runIndex.cachedRunSlice) return runIndex.cachedRunSlice
    const out: ExecutionEvidenceRecord[] = []
    for (const id of runIndex.executionIds) {
      const rec = this.records.get(id)
      if (rec) out.push(rec)
    }
    runIndex.cachedRunSlice = out
    return out
  }

  listExecutionsForPlanStep(planRunId: string, stepId: string): ExecutionEvidenceRecord[] {
    const runIndex = this.getRunIndex(planRunId)
    if (!runIndex) return EMPTY_EXECUTION_LIST
    const cached = runIndex.cachedStepSlices.get(stepId)
    if (cached) return cached
    const ids = runIndex.stepIds.get(stepId)
    if (!ids || ids.size === 0) return EMPTY_EXECUTION_LIST
    const out: ExecutionEvidenceRecord[] = []
    for (const id of ids) {
      const rec = this.records.get(id)
      if (rec) out.push(rec)
    }
    runIndex.cachedStepSlices.set(stepId, out)
    return out
  }

  evictPlanRun(planRunId: string): void {
    const runIndex = this.getRunIndex(planRunId)
    if (!runIndex || runIndex.executionIds.size === 0) return
    for (const execId of [...runIndex.executionIds]) {
      const rec = this.records.get(execId)
      if (!rec) continue
      this.records.delete(execId)
      for (const art of rec.artifacts) {
        this.artifactsById.delete(art.artifactId)
      }
      for (const evId of rec.processedEventIds) {
        this.seenEvents.delete(`${execId}\0${evId}`)
      }
    }
    this.byPlanRun.delete(planRunId)
    if (this.mruRunId === planRunId) {
      this.mruRunId = null
      this.mruRunIndex = null
    }
  }

  hydrateRecords(records: readonly ExecutionEvidenceRecord[]): number {
    let hydrated = 0
    for (const record of records) {
      if (
        !record ||
        typeof record.executionId !== 'string' ||
        !record.executionId ||
        typeof record.lastSeq !== 'number' ||
        !Number.isFinite(record.lastSeq)
      ) {
        continue
      }
      const existing = this.records.get(record.executionId)
      if (
        existing &&
        (existing.terminalReceived ||
          (!record.terminalReceived && existing.lastSeq >= record.lastSeq))
      ) {
        continue
      }
      this.unindexRecord(existing)
      this.records.set(record.executionId, record)
      this.indexRecord(record)
      for (const eventId of record.processedEventIds ?? []) {
        if (typeof eventId === 'string' && eventId.length > 0) {
          this.seenEvents.add(`${record.executionId}\0${eventId}`)
        }
      }
      for (const art of record.artifacts ?? []) {
        if (
          !art ||
          typeof art.artifactId !== 'string' ||
          !art.artifactId ||
          art.producedByExecutionId !== record.executionId
        ) {
          continue
        }
        const prevArt = this.artifactsById.get(art.artifactId)
        if (!prevArt || prevArt.producedByExecutionId === record.executionId) {
          this.artifactsById.set(art.artifactId, art)
        }
      }
      hydrated += 1
    }
    return hydrated
  }
}

export interface EvidenceVerificationInput {
  readonly record: ExecutionEvidenceRecord | undefined
  readonly expectedInputs?: readonly ExecutionInputRef[]
  readonly expectedParamsDigest?: string
  readonly requiresArtifacts?: boolean
  readonly currentArtifactDigests?: Readonly<Record<string, string | undefined>>
  readonly referencedMcpResultRefs?: readonly string[]
  readonly independentAuditPassed?: boolean
  readonly store?: ExecutionEvidenceStore
}

export interface EvidenceVerificationResult {
  readonly level: EvidenceLevel
  readonly ok: boolean
  readonly gaps: readonly string[]
  readonly productFailed: boolean
  readonly methodFailed: boolean
}

function appendVerificationGap(gaps: string[] | null, msg: string): string[] {
  if (gaps) {
    gaps.push(msg)
    return gaps
  }
  return [msg]
}

interface DerivedAncestryContext {
  readonly input: EvidenceVerificationInput
  visitedDerived: Set<string> | null
  visiting: Set<string>
  gaps: string[] | null
  productFailed: boolean
}

function verifyDerivedAncestryNode(
  ctx: DerivedAncestryContext,
  current: ArtifactEvidenceRecord
): void {
  ctx.visitedDerived ??= new Set<string>()
  if (ctx.visitedDerived.has(current.artifactId)) return
  if (!current.upstreamArtifactIds || current.upstreamArtifactIds.length === 0) {
    ctx.productFailed = true
    ctx.gaps = appendVerificationGap(
      ctx.gaps,
      `Derived artifact "${current.path}" is missing upstream artifact references.`
    )
    return
  }
  ctx.visiting.add(current.artifactId)
  const { input } = ctx
  for (const upId of current.upstreamArtifactIds) {
    if (ctx.visiting.has(upId)) {
      ctx.productFailed = true
      ctx.gaps = appendVerificationGap(
        ctx.gaps,
        `Derived artifact "${current.path}" has a cyclic upstream reference to "${upId}".`
      )
      continue
    }
    const recordedUpDigest = current.upstreamDigests?.[upId]
    if (!recordedUpDigest) {
      ctx.productFailed = true
      ctx.gaps = appendVerificationGap(
        ctx.gaps,
        `Derived artifact "${current.path}" is missing recorded digest for upstream "${upId}".`
      )
    }
    if (
      recordedUpDigest &&
      input.currentArtifactDigests &&
      Object.hasOwn(input.currentArtifactDigests, upId) &&
      input.currentArtifactDigests[upId] !== recordedUpDigest
    ) {
      ctx.productFailed = true
      ctx.gaps = appendVerificationGap(
        ctx.gaps,
        `Upstream artifact "${upId}" digest changed after derivation.`
      )
    }
    if (input.store) {
      const upstream = input.store.getArtifact(upId)
      if (!upstream) {
        ctx.productFailed = true
        ctx.gaps = appendVerificationGap(
          ctx.gaps,
          `Derived artifact "${current.path}" references unknown upstream "${upId}".`
        )
      } else {
        if (upstream.verified === false) {
          ctx.productFailed = true
          ctx.gaps = appendVerificationGap(
            ctx.gaps,
            `Upstream artifact "${upstream.path}" failed verification.`
          )
        }
        if (upstream.overwrittenOrUnattributed) {
          ctx.productFailed = true
          ctx.gaps = appendVerificationGap(
            ctx.gaps,
            `Upstream artifact "${upstream.path}" was overwritten or unattributed.`
          )
        }
        const upExec = input.store.getExecution(upstream.producedByExecutionId)
        if (!upExec) {
          ctx.productFailed = true
          ctx.gaps = appendVerificationGap(
            ctx.gaps,
            `Upstream execution "${upstream.producedByExecutionId}" is missing from the evidence store.`
          )
        } else if (
          !upExec.terminalReceived ||
          upExec.status !== 'succeeded' ||
          upExec.schemaValid === false
        ) {
          ctx.productFailed = true
          ctx.gaps = appendVerificationGap(
            ctx.gaps,
            `Upstream execution "${upstream.producedByExecutionId}" is not a confirmed valid succeeded execution (${upExec.status}).`
          )
        }
        if (recordedUpDigest && recordedUpDigest !== upstream.contentDigest) {
          ctx.productFailed = true
          ctx.gaps = appendVerificationGap(
            ctx.gaps,
            `Derived artifact "${current.path}" upstream "${upId}" digest is stale.`
          )
        }
        if (
          input.currentArtifactDigests &&
          Object.hasOwn(input.currentArtifactDigests, upId) &&
          input.currentArtifactDigests[upId] !== upstream.contentDigest
        ) {
          ctx.productFailed = true
          ctx.gaps = appendVerificationGap(
            ctx.gaps,
            `Original upstream artifact "${upstream.path}" was modified or overwritten.`
          )
        }
        if (upstream.role === 'derived') {
          verifyDerivedAncestryNode(ctx, upstream)
        }
      }
    }
  }
  ctx.visiting.delete(current.artifactId)
  ctx.visitedDerived.add(current.artifactId)
}

export function verifyExecutionEvidence(
  input: EvidenceVerificationInput
): EvidenceVerificationResult {
  const { record } = input
  if (!record) {
    return {
      level: 'L0',
      ok: false,
      gaps: ['No runtime execution receipt recorded (model claim only).'],
      productFailed: false,
      methodFailed: true
    }
  }

  if (
    !record.terminalReceived ||
    record.status === 'submitted_only' ||
    record.status === 'running'
  ) {
    return {
      level: 'L1',
      ok: false,
      gaps: [
        `Execution ${record.executionId} has not reached a confirmed terminal state (${record.status}).`
      ],
      productFailed: false,
      methodFailed: true
    }
  }

  if (record.status !== 'succeeded') {
    return {
      level: 'L1',
      ok: false,
      gaps: [`Execution ${record.executionId} ended with status "${record.status}".`],
      productFailed: false,
      methodFailed: true
    }
  }

  if (record.schemaValid === false) {
    return {
      level: 'L1',
      ok: false,
      gaps: [`Execution ${record.executionId} failed output schema validation.`],
      productFailed: false,
      methodFailed: true
    }
  }

  let gaps: string[] | null = null
  let methodFailed = false
  let productFailed = false

  if (input.expectedInputs && input.expectedInputs.length > 0) {
    if (
      input.expectedInputs !== record.actualInputs &&
      !(
        record.actualInputs === mruVerifiedActualInputs &&
        input.expectedInputs === mruVerifiedExpectedInputs
      )
    ) {
      let matchedPairSet = verifiedInputsMatchCache.get(record.actualInputs)
      if (matchedPairSet?.has(input.expectedInputs)) {
        mruVerifiedActualInputs = record.actualInputs
        mruVerifiedExpectedInputs = input.expectedInputs
      } else {
        const useIndexedLookup = input.expectedInputs.length * record.actualInputs.length >= 12
        const actualSet = useIndexedLookup ? getActualInputKeySet(record.actualInputs) : null
        const expectedKeys = actualSet ? getExpectedInputKeys(input.expectedInputs) : null
        let allInputsMatched = true
        for (let i = 0; i < input.expectedInputs.length; i += 1) {
          const expected = input.expectedInputs[i]!
          const matched =
            actualSet && expectedKeys
              ? actualSet.has(expectedKeys[i]!)
              : record.actualInputs.some(
                  (actual) =>
                    actual.host === expected.host &&
                    actual.canonicalPath === expected.canonicalPath &&
                    actual.contentDigest === expected.contentDigest
                )
          if (!matched) {
            allInputsMatched = false
            methodFailed = true
            gaps = appendVerificationGap(
              gaps,
              `Expected input ${expected.host}:${expected.canonicalPath} (${expected.contentDigest.slice(0, 12)}) was not matched by actual execution inputs.`
            )
          }
        }
        if (allInputsMatched) {
          if (!matchedPairSet) {
            matchedPairSet = new WeakSet<readonly ExecutionInputRef[]>()
            verifiedInputsMatchCache.set(record.actualInputs, matchedPairSet)
          }
          matchedPairSet.add(input.expectedInputs)
          mruVerifiedActualInputs = record.actualInputs
          mruVerifiedExpectedInputs = input.expectedInputs
        }
      }
    }
  }

  if (input.expectedParamsDigest && record.effectiveParamsDigest !== input.expectedParamsDigest) {
    methodFailed = true
    gaps = appendVerificationGap(
      gaps,
      `Effective parameters digest mismatch (expected ${input.expectedParamsDigest.slice(0, 12)}, got ${record.effectiveParamsDigest?.slice(0, 12) ?? 'missing'}).`
    )
  }

  if (methodFailed) {
    return {
      level: 'L1',
      ok: false,
      gaps: gaps ?? EMPTY_GAP_LIST,
      productFailed: false,
      methodFailed: true
    }
  }

  let mcpCitationSatisfied = false
  if (
    record.capability?.kind === 'mcp' &&
    (input.requiresArtifacts || input.referencedMcpResultRefs !== undefined)
  ) {
    const cited = new Set(input.referencedMcpResultRefs ?? [])
    const hasCitedResult = record.resultRefs.some((ref) => cited.has(ref))
    if (!hasCitedResult) {
      return {
        level: 'L2',
        ok: false,
        gaps: [
          'MCP tool call succeeded, but deliverable lacks a verifiable reference to its returned result.'
        ],
        productFailed: true,
        methodFailed: false
      }
    }
    mcpCitationSatisfied = true
  }

  if (!input.requiresArtifacts) {
    return input.independentAuditPassed ? OK_L4_RESULT : OK_L2_RESULT
  }

  if (record.artifacts.length === 0) {
    if (mcpCitationSatisfied) {
      return input.independentAuditPassed ? OK_L4_RESULT : OK_L3_RESULT
    }
    return {
      level: 'L2',
      ok: false,
      gaps: ['No primary or derived artifacts registered by this execution instance.'],
      productFailed: true,
      methodFailed: false
    }
  }

  const liveDigests = input.currentArtifactDigests
  if (!liveDigests && intrinsicallyValidPrimaryArtifactArrays.has(record.artifacts)) {
    return input.independentAuditPassed ? OK_L4_RESULT : OK_L3_RESULT
  }

  let derivedCtx: DerivedAncestryContext | null = null
  let hasDerivedArtifact = false
  for (let i = 0; i < record.artifacts.length; i += 1) {
    const art = record.artifacts[i]!
    if (art.overwrittenOrUnattributed) {
      productFailed = true
      gaps = appendVerificationGap(
        gaps,
        `Artifact "${art.path}" has unattributed or concurrent overwrite.`
      )
    }
    if (art.verified === false || !art.contentDigest || art.contentDigest === 'unverified') {
      productFailed = true
      gaps = appendVerificationGap(
        gaps,
        `Artifact "${art.path}" failed content/schema verification.`
      )
    }
    if (liveDigests) {
      if (!Object.hasOwn(liveDigests, art.artifactId)) {
        productFailed = true
        gaps = appendVerificationGap(
          gaps,
          `Artifact "${art.path}" is missing from live digest verification.`
        )
      } else {
        const liveDigest = liveDigests[art.artifactId]
        if (!liveDigest || liveDigest !== art.contentDigest) {
          productFailed = true
          gaps = appendVerificationGap(
            gaps,
            `Artifact "${art.path}" digest changed after registration (possible overwrite).`
          )
        }
      }
    }
    if (art.role === 'derived') {
      hasDerivedArtifact = true
      derivedCtx ??= {
        input,
        visitedDerived: null,
        visiting: new Set<string>(),
        gaps,
        productFailed
      }
      derivedCtx.gaps = gaps
      derivedCtx.productFailed = productFailed
      derivedCtx.visiting.clear()
      verifyDerivedAncestryNode(derivedCtx, art)
      gaps = derivedCtx.gaps
      productFailed = derivedCtx.productFailed
    }
  }

  if (productFailed) {
    return {
      level: 'L2',
      ok: false,
      gaps: gaps ?? EMPTY_GAP_LIST,
      productFailed: true,
      methodFailed: false
    }
  }

  if (!liveDigests && !hasDerivedArtifact && Object.isFrozen(record.artifacts)) {
    let allFrozen = true
    for (let i = 0; i < record.artifacts.length; i += 1) {
      if (!Object.isFrozen(record.artifacts[i]!)) {
        allFrozen = false
        break
      }
    }
    if (allFrozen) {
      intrinsicallyValidPrimaryArtifactArrays.add(record.artifacts)
    }
  }

  return input.independentAuditPassed ? OK_L4_RESULT : OK_L3_RESULT
}

export {
  SubtaskRecoveryBudget,
  planExecutionReconciliation,
  planPartialRedo,
  type PartialRedoNode,
  type PartialRedoPlanResult,
  type ReconcileAction,
  type RecoveryAttemptRequest,
  type RecoveryDecision,
  type SerializedSubtaskBudgetState,
  type SubtaskRecoveryBudgetSnapshot
} from './execution-recovery'
