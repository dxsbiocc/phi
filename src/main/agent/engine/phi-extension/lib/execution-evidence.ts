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

/**
 * Idempotent, order-tolerant store aggregating `ToolExecutionReceipt`s into
 * `ExecutionEvidenceRecord`s keyed by `executionId` (§3.2).
 */
export class ExecutionEvidenceStore {
  private readonly records = new Map<string, ExecutionEvidenceRecord>()
  private readonly seenEvents = new Set<string>()
  private readonly artifactsById = new Map<string, ArtifactEvidenceRecord>()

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

    // Once a terminal receipt has been confirmed, lock terminal status against both
    // late non-terminal events and conflicting duplicate terminal receipts.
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

    // Once a terminal receipt has been recorded, lock all authoritative fields against
    // ALL subsequent receipts (including duplicate terminal receipts). Conversely, when
    // the FIRST terminal receipt arrives, it is authoritative over prior non-terminal
    // receipts even if an out-of-order status/artifact_register had a higher seq.
    const isFirstTerminal = !existing?.terminalReceived && receipt.kind === 'terminal'
    const preferExisting = Boolean(existing?.terminalReceived || (!isFirstTerminal && isStaleSeq))

    // Only terminal / artifact_register receipts may register artifact ownership;
    // status and wait polls NEVER acquire artifact ownership (§3.2).
    const nextArtifacts = [...(existing?.artifacts ?? [])]
    if (
      (receipt.kind === 'terminal' || receipt.kind === 'artifact_register') &&
      receipt.artifacts &&
      receipt.artifacts.length > 0
    ) {
      for (const art of receipt.artifacts) {
        if (art.producedByExecutionId !== receipt.executionId) continue
        const existingGlobal = this.artifactsById.get(art.artifactId)
        // Reject cross-execution artifactId collision so another execution cannot clobber ownership
        if (existingGlobal && existingGlobal.producedByExecutionId !== receipt.executionId) {
          continue
        }
        const existingIdx = nextArtifacts.findIndex((a) => a.artifactId === art.artifactId)
        if (existingIdx === -1) {
          nextArtifacts.push(art)
          this.artifactsById.set(art.artifactId, art)
        } else {
          const prev = nextArtifacts[existingIdx]!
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
          nextArtifacts[existingIdx] = merged
          this.artifactsById.set(art.artifactId, merged)
        }
      }
    }

    const nextResultRefs = [...(existing?.resultRefs ?? [])]
    if (receipt.resultRef && !nextResultRefs.includes(receipt.resultRef)) {
      nextResultRefs.push(receipt.resultRef)
    }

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
          : (incomingInputs ?? existingInputs)) ?? [],
      effectiveParamsDigest: pick(receipt.effectiveParamsDigest, existing?.effectiveParamsDigest),
      controlHost: pick(receipt.controlHost, existing?.controlHost),
      computeHost: pick(receipt.computeHost, existing?.computeHost),
      envFingerprint: pick(receipt.envFingerprint, existing?.envFingerprint),
      artifacts: nextArtifacts,
      resultRefs: nextResultRefs,
      processedEventIds: [...(existing?.processedEventIds ?? []), receipt.eventId],
      lastSeq: Math.max(existing?.lastSeq ?? -1, receipt.seq)
    }

    this.records.set(receipt.executionId, nextRecord)
    return { applied: true, record: nextRecord }
  }

  getExecution(executionId: string): ExecutionEvidenceRecord | undefined {
    return this.records.get(executionId)
  }

  getArtifact(artifactId: string): ArtifactEvidenceRecord | undefined {
    return this.artifactsById.get(artifactId)
  }

  listExecutions(): ExecutionEvidenceRecord[] {
    return [...this.records.values()]
  }

  evictPlanRun(planRunId: string): void {
    for (const [execId, rec] of this.records.entries()) {
      if (rec.planRunId !== planRunId) continue
      this.records.delete(execId)
      for (const art of rec.artifacts) {
        this.artifactsById.delete(art.artifactId)
      }
      for (const evId of rec.processedEventIds) {
        this.seenEvents.delete(`${execId}\0${evId}`)
      }
    }
  }

  /**
   * Hydrates persisted execution records (e.g. after app restart) without
   * overwriting fresher in-memory records for the same `executionId`.
   */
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
      this.records.set(record.executionId, record)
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

/**
 * Computes the achieved evidence level (L0–L4) and separately classifies
 * method/input mismatch vs artifact/provenance failure (§3.2, §3.3, §5.1).
 */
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

  const gaps: string[] = []
  let methodFailed = false
  let productFailed = false

  // Check expected inputs match actual resolved inputs
  if (input.expectedInputs && input.expectedInputs.length > 0) {
    for (const expected of input.expectedInputs) {
      const matched = record.actualInputs.some(
        (actual) =>
          actual.host === expected.host &&
          actual.canonicalPath === expected.canonicalPath &&
          actual.contentDigest === expected.contentDigest
      )
      if (!matched) {
        methodFailed = true
        gaps.push(
          `Expected input ${expected.host}:${expected.canonicalPath} (${expected.contentDigest.slice(0, 12)}) was not matched by actual execution inputs.`
        )
      }
    }
  }

  // Check effective parameters digest
  if (input.expectedParamsDigest && record.effectiveParamsDigest !== input.expectedParamsDigest) {
    methodFailed = true
    gaps.push(
      `Effective parameters digest mismatch (expected ${input.expectedParamsDigest.slice(0, 12)}, got ${record.effectiveParamsDigest?.slice(0, 12) ?? 'missing'}).`
    )
  }

  if (methodFailed) {
    return { level: 'L1', ok: false, gaps, productFailed: false, methodFailed: true }
  }

  // At least L2 achieved (confirmed succeeded execution with verified inputs & params)
  // Check MCP result citation independently of file-artifact presence
  let mcpCitationSatisfied = false
  if (
    record.capability?.kind === 'mcp' &&
    (input.requiresArtifacts || input.referencedMcpResultRefs !== undefined)
  ) {
    const cited = new Set(input.referencedMcpResultRefs ?? [])
    const hasCitedResult = record.resultRefs.some((ref) => cited.has(ref))
    if (!hasCitedResult) {
      productFailed = true
      gaps.push(
        'MCP tool call succeeded, but deliverable lacks a verifiable reference to its returned result.'
      )
      return { level: 'L2', ok: false, gaps, productFailed: true, methodFailed: false }
    }
    mcpCitationSatisfied = true
  }

  if (!input.requiresArtifacts) {
    const level: EvidenceLevel = input.independentAuditPassed ? 'L4' : 'L2'
    return { level, ok: true, gaps: [], productFailed: false, methodFailed: false }
  }

  if (record.artifacts.length === 0) {
    if (mcpCitationSatisfied) {
      const level: EvidenceLevel = input.independentAuditPassed ? 'L4' : 'L3'
      return { level, ok: true, gaps: [], productFailed: false, methodFailed: false }
    }
    productFailed = true
    gaps.push('No primary or derived artifacts registered by this execution instance.')
    return { level: 'L2', ok: false, gaps, productFailed: true, methodFailed: false }
  }

  for (const art of record.artifacts) {
    if (art.overwrittenOrUnattributed) {
      productFailed = true
      gaps.push(`Artifact "${art.path}" has unattributed or concurrent overwrite.`)
    }
    if (art.verified === false || !art.contentDigest || art.contentDigest === 'unverified') {
      productFailed = true
      gaps.push(`Artifact "${art.path}" failed content/schema verification.`)
    }
    if (input.currentArtifactDigests) {
      if (!Object.hasOwn(input.currentArtifactDigests, art.artifactId)) {
        productFailed = true
        gaps.push(`Artifact "${art.path}" is missing from live digest verification.`)
      } else {
        const liveDigest = input.currentArtifactDigests[art.artifactId]
        if (!liveDigest || liveDigest !== art.contentDigest) {
          productFailed = true
          gaps.push(
            `Artifact "${art.path}" digest changed after registration (possible overwrite).`
          )
        }
      }
    }
    const verifyDerivedAncestry = (
      current: ArtifactEvidenceRecord,
      visiting: Set<string>,
      visited: Set<string>
    ): void => {
      if (visited.has(current.artifactId)) return
      if (!current.upstreamArtifactIds || current.upstreamArtifactIds.length === 0) {
        productFailed = true
        gaps.push(`Derived artifact "${current.path}" is missing upstream artifact references.`)
        return
      }
      visiting.add(current.artifactId)
      for (const upId of current.upstreamArtifactIds) {
        if (visiting.has(upId)) {
          productFailed = true
          gaps.push(
            `Derived artifact "${current.path}" has a cyclic upstream reference to "${upId}".`
          )
          continue
        }
        const recordedUpDigest = current.upstreamDigests?.[upId]
        if (!recordedUpDigest) {
          productFailed = true
          gaps.push(
            `Derived artifact "${current.path}" is missing recorded digest for upstream "${upId}".`
          )
        }
        if (
          recordedUpDigest &&
          input.currentArtifactDigests &&
          Object.hasOwn(input.currentArtifactDigests, upId) &&
          input.currentArtifactDigests[upId] !== recordedUpDigest
        ) {
          productFailed = true
          gaps.push(`Upstream artifact "${upId}" digest changed after derivation.`)
        }
        if (input.store) {
          const upstream = input.store.getArtifact(upId)
          if (!upstream) {
            productFailed = true
            gaps.push(`Derived artifact "${current.path}" references unknown upstream "${upId}".`)
          } else {
            if (upstream.verified === false) {
              productFailed = true
              gaps.push(`Upstream artifact "${upstream.path}" failed verification.`)
            }
            if (upstream.overwrittenOrUnattributed) {
              productFailed = true
              gaps.push(`Upstream artifact "${upstream.path}" was overwritten or unattributed.`)
            }
            const upExec = input.store.getExecution(upstream.producedByExecutionId)
            if (!upExec) {
              productFailed = true
              gaps.push(
                `Upstream execution "${upstream.producedByExecutionId}" is missing from the evidence store.`
              )
            } else if (
              !upExec.terminalReceived ||
              upExec.status !== 'succeeded' ||
              upExec.schemaValid === false
            ) {
              productFailed = true
              gaps.push(
                `Upstream execution "${upstream.producedByExecutionId}" is not a confirmed valid succeeded execution (${upExec.status}).`
              )
            }
            if (recordedUpDigest && recordedUpDigest !== upstream.contentDigest) {
              productFailed = true
              gaps.push(`Derived artifact "${current.path}" upstream "${upId}" digest is stale.`)
            }
            if (
              input.currentArtifactDigests &&
              Object.hasOwn(input.currentArtifactDigests, upId) &&
              input.currentArtifactDigests[upId] !== upstream.contentDigest
            ) {
              productFailed = true
              gaps.push(
                `Original upstream artifact "${upstream.path}" was modified or overwritten.`
              )
            }
            if (upstream.role === 'derived') {
              verifyDerivedAncestry(upstream, visiting, visited)
            }
          }
        }
      }
      visiting.delete(current.artifactId)
      visited.add(current.artifactId)
    }

    if (art.role === 'derived') {
      verifyDerivedAncestry(art, new Set<string>(), new Set<string>())
    }
  }

  if (productFailed) {
    return { level: 'L2', ok: false, gaps, productFailed: true, methodFailed: false }
  }

  const level: EvidenceLevel = input.independentAuditPassed ? 'L4' : 'L3'
  return { level, ok: true, gaps: [], productFailed: false, methodFailed: false }
}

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

/**
 * Determines disconnect/resume reconciliation order (§3.4):
 * never treats in-flight or missing-receipt state as compute failure to resubmit.
 */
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
  /** Fingerprint of (input, capability, env, params, failureCategory) to prevent identical retries. */
  readonly conditionFingerprint: string
  /** Stable identifier for the failure event so concurrent callbacks deduplicate cleanly. */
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

/**
 * Atomic per-subtask recovery budget shared across main, child runs, reconnects,
 * and auto-replans (§4.4 & §5.1): max 2 auto-repairs per subtask, max 1 per
 * failure category, deduplicating concurrent callbacks and forbidding unchanged retries.
 */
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

    // Reserve atomically before executing recovery.
    // Per §4.4, retrieval re-queries have their own per-category cap and do NOT
    // consume the execution repair budget (`totalUsed`).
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

/**
 * Computes the minimal set of steps to redo (§3.3, §4.4, §5.1):
 * reuses verified upstream steps whose inputs are unchanged, and re-evaluates
 * only failed steps or branches whose input digests drifted plus their dependents.
 */
export function planPartialRedo(nodes: readonly PartialRedoNode[]): {
  readonly redoStepIds: readonly string[]
  readonly reusedStepIds: readonly string[]
} {
  const redoSet = new Set<string>()
  const byId = new Map(nodes.map((n) => [n.stepId, n]))

  // 1. Mark directly stale or unverified nodes
  for (const node of nodes) {
    if (!node.outputVerified || node.inputDigestRecorded !== node.inputDigestCurrent) {
      redoSet.add(node.stepId)
    }
  }

  // 2. Propagate downstream to dependents until fixed point
  let changed = true
  while (changed) {
    changed = false
    for (const node of nodes) {
      if (redoSet.has(node.stepId)) continue
      if (node.dependsOn.some((dep) => redoSet.has(dep) && byId.has(dep))) {
        redoSet.add(node.stepId)
        changed = true
      }
    }
  }

  const redoStepIds = nodes.filter((n) => redoSet.has(n.stepId)).map((n) => n.stepId)
  const reusedStepIds = nodes.filter((n) => !redoSet.has(n.stepId)).map((n) => n.stepId)
  return { redoStepIds, reusedStepIds }
}
