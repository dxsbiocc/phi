/**
 * Session-scoped execution-evidence ingestion, hydration, disk persistence,
 * and winning-attempt filtering for `PlanRunService` (§3.3 / §3.4).
 */

import type { PlanRunState } from '../../../shared/planRunTypes'
import {
  SubtaskRecoveryBudget,
  planPartialRedo,
  type ArtifactEvidenceRecord,
  type ExecutionEvidenceRecord,
  type ExecutionEvidenceStore,
  type FailureCategory,
  type PartialRedoNode,
  type ToolExecutionReceipt
} from '../engine/phi-extension/lib/execution-evidence'
import {
  capabilityRefsMatch,
  type AuthorizedConstraintChange
} from '../engine/phi-extension/lib/method-constraints'
import type { PlanRunServiceStore } from './plan-run-service-contract'

export interface PlanRunEvidenceBridgeDeps {
  readonly evidenceStore: ExecutionEvidenceStore
  readonly store: PlanRunServiceStore
  readonly getActiveRun: (runId: string) => PlanRunState | undefined
  readonly logError: (error: unknown, metadata: { runId: string; source: string }) => void
}

function classifyStepRetryFailure(error: string): FailureCategory {
  if (
    /\b(?:user\s+denied|permission\s+denied|rejected\s+by\s+user|cancelled\s+by\s+user|approval\s+denied)\b|用户拒绝|已取消/i.test(
      error
    )
  ) {
    return 'user_denied_or_cancelled'
  }
  if (
    /\b(?:scientific\s+incompatibility|runtime\s+audit\s+escalation|forbidden\s+method|eacces|eperm|unauthorized)\b/i.test(
      error
    )
  ) {
    return 'scientific_or_permission_block'
  }
  if (
    /\b(?:post-step\s+verification|verification\s+failed|table_schema|file_exists|non_empty_file|json_valid|deliverable|artifact\s+failed|method\s+constraint)\b/i.test(
      error
    )
  ) {
    return 'verification_failed'
  }
  if (
    /\b(?:invalid\s+param(?:eter)?|missing\s+required\s+param|unknown\s+option|unrecognized\s+argument|cli\s+error|bad\s+flag|schema\s+error)\b/i.test(
      error
    )
  ) {
    return 'param_error'
  }
  if (
    /\b(?:modulenotfounderror|importerror|no\s+module\s+named|package\s+not\s+found|missing\s+dependency|command\s+not\s+found|environment\s+not\s+ready)\b/i.test(
      error
    )
  ) {
    return 'env_missing_dep'
  }
  if (
    /\b(?:timeout|timed\s+out|econnreset|econnrefused|etimedout|epipe|429|502|503|504|rate\s*limit|temporarily\s+unavailable|network\s+error)\b/i.test(
      error
    )
  ) {
    return 'transient_service'
  }
  return 'unknown'
}

export interface WrapperReconcileStatus {
  readonly state:
    'running' | 'queued' | 'pending' | 'completed' | 'succeeded' | 'failed' | 'cancelled' | 'lost'
  readonly producedArtifacts?: readonly ArtifactEvidenceRecord[]
  readonly error?: string
}

/** Maps a host `wrapperJob.status` payload into a `WrapperReconcileStatus`. */
export function normalizeWrapperJobStatusForReconcile(
  raw: unknown
): WrapperReconcileStatus | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const rawState = typeof rec.state === 'string' ? rec.state : ''
  let state: WrapperReconcileStatus['state']
  switch (rawState) {
    case 'completed':
    case 'succeeded':
    case 'failed':
    case 'cancelled':
    case 'lost':
    case 'running':
    case 'queued':
    case 'pending':
      state = rawState
      break
    case 'created':
    case 'validating':
    case 'provisioning':
    case 'collecting':
    case 'cancelling':
      state = 'running'
      break
    default:
      return undefined
  }
  const runId = typeof rec.runId === 'string' && rec.runId.trim() ? rec.runId.trim() : 'wrapper'
  const remoteHost =
    rec.remote &&
    typeof rec.remote === 'object' &&
    typeof (rec.remote as Record<string, unknown>).host === 'string'
      ? String((rec.remote as Record<string, unknown>).host).trim()
      : undefined
  const producedArtifacts: ArtifactEvidenceRecord[] = []
  if (Array.isArray(rec.outputs)) {
    for (const item of rec.outputs) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const out = item as Record<string, unknown>
      if (out.exists === false) continue
      if (typeof out.path !== 'string' || !out.path.trim()) continue
      const trimmedPath = out.path.trim()
      const digest =
        typeof out.contentDigest === 'string' && out.contentDigest.trim()
          ? out.contentDigest.trim()
          : typeof out.sha256 === 'string' && out.sha256.trim()
            ? out.sha256.trim()
            : ''
      producedArtifacts.push({
        artifactId:
          typeof out.id === 'string' && out.id.trim()
            ? `${runId}:${out.id.trim()}`
            : `${runId}:${trimmedPath}`,
        producedByExecutionId: runId,
        host:
          out.location === 'remote'
            ? (typeof out.connectionId === 'string' && out.connectionId.trim()) ||
              remoteHost ||
              'remote'
            : 'local',
        path: trimmedPath,
        contentDigest: digest,
        role: 'primary',
        ...(digest.length > 0 && digest !== 'unverified' ? { verified: true } : {})
      })
    }
  }
  const error =
    state === 'failed' || state === 'cancelled' || state === 'lost'
      ? typeof rec.error === 'string' && rec.error.trim()
        ? rec.error.trim()
        : typeof rec.logTail === 'string' && rec.logTail.trim()
          ? rec.logTail.trim().slice(-400)
          : `Wrapper job ended with state "${state}"`
      : undefined
  return {
    state,
    ...(producedArtifacts.length > 0 ? { producedArtifacts } : {}),
    ...(error ? { error } : {})
  }
}

export class PlanRunExecutionEvidenceBridge {
  private readonly hydratedRuns = new Set<string>()
  private readonly recoveryBudgets = new Map<string, SubtaskRecoveryBudget>()
  private readonly recoveryBudgetOwners = new Map<string, string>()
  private readonly authorizedConstraintChanges = new Map<string, AuthorizedConstraintChange[]>()
  private recoveryEventSeq = 0

  constructor(private readonly deps: PlanRunEvidenceBridgeDeps) {}

  private persistRecoveryBudget(runId: string, sessionId?: string): void {
    const resolvedSessionId = sessionId ?? this.deps.getActiveRun(runId)?.sessionId
    const tracker = this.recoveryBudgets.get(runId)
    if (!resolvedSessionId || !tracker || !this.deps.store.writeRecoveryBudgets) return
    try {
      const maybePromise = this.deps.store.writeRecoveryBudgets(
        resolvedSessionId,
        runId,
        tracker.serialize()
      )
      if (maybePromise && typeof (maybePromise as PromiseLike<void>).then === 'function') {
        void (maybePromise as PromiseLike<void>).then(undefined, (err) =>
          this.deps.logError(err, { runId, source: 'writeRecoveryBudgets' })
        )
      }
    } catch (err) {
      this.deps.logError(err, { runId, source: 'writeRecoveryBudgets' })
    }
  }

  getRecoveryBudget(runId: string, sessionId?: string): SubtaskRecoveryBudget {
    let tracker = this.recoveryBudgets.get(runId)
    if (!tracker) {
      tracker = new SubtaskRecoveryBudget()
      const resolvedSessionId = sessionId ?? this.deps.getActiveRun(runId)?.sessionId
      if (resolvedSessionId) {
        if (this.deps.store.readRecoveryBudgets) {
          const persisted = this.deps.store.readRecoveryBudgets(resolvedSessionId, runId)
          if (persisted) tracker.restore(persisted)
        }
        this.recoveryBudgets.set(runId, tracker)
        this.recoveryBudgetOwners.set(runId, resolvedSessionId)
      }
      // Do not cache an unhydrated tracker when sessionId is unknown so a later call
      // with sessionId still loads the persisted disk budget.
    }
    return tracker
  }

  evictSession(sessionId: string): void {
    const prefix = `${sessionId}\0`
    for (const key of [...this.hydratedRuns]) {
      if (!key.startsWith(prefix)) continue
      const runId = key.slice(prefix.length)
      this.hydratedRuns.delete(key)
      this.recoveryBudgets.delete(runId)
      this.recoveryBudgetOwners.delete(runId)
      this.authorizedConstraintChanges.delete(key)
      this.deps.evidenceStore.evictPlanRun(runId)
    }
    for (const [runId, owner] of [...this.recoveryBudgetOwners.entries()]) {
      if (owner === sessionId) {
        this.recoveryBudgets.delete(runId)
        this.recoveryBudgetOwners.delete(runId)
      }
    }
    for (const key of [...this.authorizedConstraintChanges.keys()]) {
      if (key.startsWith(prefix)) this.authorizedConstraintChanges.delete(key)
    }
  }

  readAuthorizedConstraintChanges(
    sessionId: string,
    runId: string
  ): readonly AuthorizedConstraintChange[] {
    const key = `${sessionId}\0${runId}`
    let cached = this.authorizedConstraintChanges.get(key)
    if (!cached) {
      cached = this.deps.store.readAuthorizedConstraintChanges?.(sessionId, runId) ?? []
      this.authorizedConstraintChanges.set(key, [...cached])
    }
    return cached
  }

  recordAuthorizedConstraintChange(
    sessionId: string,
    runId: string,
    change: AuthorizedConstraintChange
  ): void {
    const key = `${sessionId}\0${runId}`
    const current = [...this.readAuthorizedConstraintChanges(sessionId, runId)]
    const idx = current.findIndex((item) => item.originalIntentId === change.originalIntentId)
    if (idx >= 0) current[idx] = change
    else current.push(change)
    this.authorizedConstraintChanges.set(key, current)
    if (!this.deps.store.writeAuthorizedConstraintChanges) return
    try {
      const maybePromise = this.deps.store.writeAuthorizedConstraintChanges(
        sessionId,
        runId,
        current
      )
      if (maybePromise && typeof (maybePromise as PromiseLike<void>).then === 'function') {
        void (maybePromise as PromiseLike<void>).then(undefined, (err) =>
          this.deps.logError(err, { runId, source: 'writeAuthorizedConstraintChanges' })
        )
      }
    } catch (err) {
      this.deps.logError(err, { runId, source: 'writeAuthorizedConstraintChanges' })
    }
  }

  /**
   * Checks and consumes shared subtask recovery budget for agent-initiated retries (§4.4).
   * User-initiated manual retries bypass the automatic recovery budget.
   */
  tryConsumeAgentRetryBudget(input: {
    sessionId?: string
    runId: string
    stepId: string
    category: FailureCategory
    signature: string
    conditionChanged: boolean
    action: string
    userDenied?: boolean
    confirmedReplayable?: boolean
    failureEventId?: string
  }): { allowed: boolean; reason?: string } {
    const tracker = this.getRecoveryBudget(input.runId, input.sessionId)
    this.recoveryEventSeq += 1
    const failureCategory = input.userDenied ? 'user_denied_or_cancelled' : input.category
    const decision = tracker.requestRecovery({
      subtaskId: `${input.runId}:${input.stepId}`,
      failureCategory,
      conditionFingerprint: input.signature,
      failureEventId:
        input.failureEventId ?? `retry:${input.runId}:${input.stepId}:${this.recoveryEventSeq}`,
      conditionChangedSinceLastAttempt: input.conditionChanged,
      ...(input.confirmedReplayable ? { confirmedReplayable: true } : {})
    })
    if (decision.allowed) {
      this.persistRecoveryBudget(input.runId, input.sessionId)
    }
    return decision.allowed ? { allowed: true } : { allowed: false, reason: decision.reason }
  }

  /** Evaluates and consumes agent retry budget from live step state, returning a rollback handle if the subsequent transition throws. */
  evaluateStepAgentRetry(
    state: PlanRunState | undefined,
    runId: string,
    stepId: string,
    guidance?: string
  ): { allowed: boolean; reason?: string; rollback?: () => void } {
    const stepState = state?.steps[stepId]
    if (!state || state.status !== 'paused' || !stepState) {
      return { allowed: true }
    }
    if (
      state.approvedReplacement ||
      state.stopRequested ||
      state.pause?.reason === 'user' ||
      (stepState.status !== 'failed' && stepState.status !== 'interrupted') ||
      stepState.report?.status === 'blocked' ||
      stepState.report?.status === 'not_found'
    ) {
      return { allowed: true }
    }
    const lastError = stepState.error ?? ''
    const category = classifyStepRetryFailure(lastError)
    let prevGuidance = stepState.previousAttempt?.guidance?.trim() ?? ''
    if (!prevGuidance && stepState.failureHistory?.length) {
      for (let i = stepState.failureHistory.length - 1; i >= 0; i -= 1) {
        const g = stepState.failureHistory[i]?.guidance?.trim()
        if (g) {
          prevGuidance = g
          break
        }
      }
    }
    const nextGuidance = guidance?.trim() ?? ''
    const conditionChanged = nextGuidance.length > 0 && nextGuidance !== prevGuidance
    const normalizedErr = lastError.trim().replace(/\s+/gu, ' ')
    const signature = `${stepId}|${category}|${normalizedErr}|${nextGuidance}`
    const failureEventId = `${runId}:${stepId}:attempt-${stepState.attempts}:${stepState.finishedAt ?? 'none'}`
    const decision = this.tryConsumeAgentRetryBudget({
      sessionId: state.sessionId,
      runId,
      stepId,
      category,
      signature,
      conditionChanged,
      confirmedReplayable: category === 'transient_service',
      action: nextGuidance || 'agent_retry',
      failureEventId
    })
    if (!decision.allowed) return decision
    return {
      allowed: true,
      rollback: () => {
        this.getRecoveryBudget(runId, state.sessionId).rollbackRecovery({
          subtaskId: `${runId}:${stepId}`,
          failureCategory: category,
          conditionFingerprint: signature,
          failureEventId
        })
        this.persistRecoveryBudget(runId, state.sessionId)
      }
    }
  }

  /** Computes minimal partial-redo step set when upstream inputs/artifacts drift (§3.2/§4.4). */
  computePartialRedo(nodes: readonly PartialRedoNode[]): {
    readonly redoStepIds: readonly string[]
    readonly reusedStepIds: readonly string[]
  } {
    return planPartialRedo(nodes)
  }

  /**
   * Reconciles a terminal async Wrapper job state directly into `ExecutionEvidence` (§3.2/§3.4)
   * so disconnect/reconnect never requires resubmission or relies solely on `wrapper_wait`.
   */
  reconcileWrapperTerminal(input: {
    sessionId: string
    planRunId: string
    wrapperRunId: string
    executionId?: string
    state: 'completed' | 'succeeded' | 'failed' | 'cancelled' | 'lost'
    producedArtifacts?: readonly ArtifactEvidenceRecord[]
    error?: string
    timestamp?: string
  }): { reconciled: boolean; record?: ExecutionEvidenceRecord } {
    if (!this.ownsPlanRun(input.sessionId, input.planRunId)) {
      return { reconciled: false }
    }
    this.hydrateRun(input.sessionId, input.planRunId)
    const existing = input.executionId
      ? this.deps.evidenceStore.getExecution(input.executionId)
      : this.findByWrapperRunId(input.sessionId, input.planRunId, input.wrapperRunId)
    if (!existing || existing.planRunId !== input.planRunId) {
      return { reconciled: false }
    }
    if (existing.wrapperRunId && existing.wrapperRunId !== input.wrapperRunId) {
      return { reconciled: false }
    }
    if (existing.terminalReceived) {
      return { reconciled: false, record: existing }
    }
    const status =
      input.state === 'completed' || input.state === 'succeeded'
        ? 'succeeded'
        : input.state === 'cancelled'
          ? 'cancelled'
          : 'failed'
    const normalizedArtifacts =
      status === 'succeeded'
        ? input.producedArtifacts?.map((art) =>
            !art.producedByExecutionId || art.producedByExecutionId === input.wrapperRunId
              ? { ...art, producedByExecutionId: existing.executionId }
              : art
          )
        : undefined
    const receipt: ToolExecutionReceipt = {
      eventId: `wrapper-terminal:${existing.executionId}:${input.wrapperRunId}:${status}`,
      executionId: existing.executionId,
      seq: existing.lastSeq + 1,
      kind: 'terminal',
      timestamp: input.timestamp ?? new Date().toISOString(),
      planRunId: existing.planRunId,
      ...(existing.stepId ? { stepId: existing.stepId } : {}),
      ...(existing.agentRunId ? { agentRunId: existing.agentRunId } : {}),
      wrapperRunId: input.wrapperRunId,
      ...(existing.capability ? { capability: existing.capability } : {}),
      status,
      schemaValid: status === 'succeeded',
      ...(status === 'failed' && input.error
        ? { failureCategory: classifyStepRetryFailure(input.error) }
        : {}),
      ...(normalizedArtifacts?.length ? { artifacts: normalizedArtifacts } : {})
    }
    const ingested = this.recordToolReceipt(receipt, input.sessionId)
    return { reconciled: ingested.applied, record: ingested.record }
  }

  /** Reconciles all pending wrapper executions in a run against a live status reader on reconnect. */
  async reconcilePendingWrappers(
    sessionId: string,
    planRunId: string,
    queryStatus: (wrapperRunId: string) => Promise<
      | {
          state:
            | 'running'
            | 'queued'
            | 'pending'
            | 'completed'
            | 'succeeded'
            | 'failed'
            | 'cancelled'
            | 'lost'
          producedArtifacts?: readonly ArtifactEvidenceRecord[]
          error?: string
        }
      | undefined
    >
  ): Promise<number> {
    if (!this.ownsPlanRun(sessionId, planRunId)) return 0
    this.hydrateRun(sessionId, planRunId)
    const pending = this.deps.evidenceStore
      .listExecutions()
      .filter(
        (rec) =>
          rec.planRunId === planRunId &&
          !rec.terminalReceived &&
          typeof rec.wrapperRunId === 'string' &&
          rec.wrapperRunId.length > 0
      )
    let reconciledCount = 0
    for (const rec of pending) {
      const live = await queryStatus(rec.wrapperRunId!).catch(() => undefined)
      if (
        !live ||
        live.state === 'running' ||
        live.state === 'queued' ||
        live.state === 'pending'
      ) {
        continue
      }
      const res = this.reconcileWrapperTerminal({
        sessionId,
        planRunId,
        wrapperRunId: rec.wrapperRunId!,
        executionId: rec.executionId,
        state: live.state,
        ...(live.producedArtifacts ? { producedArtifacts: live.producedArtifacts } : {}),
        ...(live.error ? { error: live.error } : {})
      })
      if (res.reconciled) reconciledCount += 1
    }
    return reconciledCount
  }

  private ownsPlanRun(sessionId: string, planRunId: string): boolean {
    const activeOwner = this.deps.getActiveRun(planRunId)?.sessionId
    return activeOwner
      ? activeOwner === sessionId
      : Boolean(this.deps.store.read(sessionId, planRunId))
  }

  hydrateRun(phiSessionId: string, runId: string): void {
    const key = `${phiSessionId}\0${runId}`
    if (this.hydratedRuns.has(key)) return
    this.hydratedRuns.add(key)
    const persisted = this.deps.store.readExecutionEvidence?.(phiSessionId, runId)
    if (persisted && persisted.length > 0) {
      this.deps.evidenceStore.hydrateRecords(persisted)
    }
  }

  recordToolReceipt(
    receipt: ToolExecutionReceipt,
    sessionId?: string
  ): { applied: boolean; record: ExecutionEvidenceRecord } {
    const planRunId = receipt.planRunId
    let resolvedSessionId = sessionId
    const rejectedRecord = (): { applied: false; record: ExecutionEvidenceRecord } => ({
      applied: false,
      record: {
        executionId: receipt.executionId,
        ...(planRunId ? { planRunId } : {}),
        status: 'unknown',
        submitted: false,
        terminalReceived: false,
        lastSeq: 0,
        actualInputs: [],
        artifacts: [],
        resultRefs: [],
        processedEventIds: []
      }
    })
    if (planRunId) {
      if (sessionId && !this.ownsPlanRun(sessionId, planRunId)) {
        return rejectedRecord()
      }
      if (!resolvedSessionId) {
        resolvedSessionId = this.deps.getActiveRun(planRunId)?.sessionId
      }
      if (resolvedSessionId) {
        this.hydrateRun(resolvedSessionId, planRunId)
      }
    }
    const existingRecord = this.deps.evidenceStore.getExecution(receipt.executionId)
    if (existingRecord?.planRunId && existingRecord.planRunId !== planRunId) {
      return rejectedRecord()
    }
    const result = this.deps.evidenceStore.ingestReceipt(receipt)
    if (
      result.applied &&
      planRunId &&
      resolvedSessionId &&
      this.deps.store.writeExecutionEvidence
    ) {
      const runRecords = this.deps.evidenceStore
        .listExecutions()
        .filter((rec) => rec.planRunId === planRunId)
      try {
        const maybePromise = this.deps.store.writeExecutionEvidence(
          resolvedSessionId,
          planRunId,
          runRecords
        )
        if (maybePromise && typeof (maybePromise as PromiseLike<void>).then === 'function') {
          void (maybePromise as PromiseLike<void>).then(undefined, (err) =>
            this.deps.logError(err, { runId: planRunId, source: 'writeExecutionEvidence' })
          )
        }
      } catch (err) {
        this.deps.logError(err, { runId: planRunId, source: 'writeExecutionEvidence' })
      }
    }
    return result
  }

  findByWrapperRunId(
    sessionId: string,
    planRunId: string,
    wrapperRunId: string
  ): ExecutionEvidenceRecord | undefined {
    if (!this.ownsPlanRun(sessionId, planRunId)) return undefined
    this.hydrateRun(sessionId, planRunId)
    return this.deps.evidenceStore
      .listExecutions()
      .find((rec) => rec.planRunId === planRunId && rec.wrapperRunId === wrapperRunId)
  }

  readStepEvidence(runId: string, stepId: string): ExecutionEvidenceRecord[] {
    const runState = this.deps.getActiveRun(runId)
    const stepAgentRunId = runState?.steps[stepId]?.agentRunId
    const forbiddenIntents = (runState?.spec.methodIntents ?? []).filter(
      (intent) => intent.mode === 'forbidden'
    )
    return this.deps.evidenceStore.listExecutions().filter((rec) => {
      if (rec.planRunId !== runId || rec.stepId !== stepId) return false
      if (!stepAgentRunId || !rec.agentRunId || rec.agentRunId === stepAgentRunId) return true
      // Preserve cross-attempt reconciled async wrapper receipts (§3.4)
      if (rec.wrapperRunId && rec.terminalReceived) return true
      // Never hide prior-attempt forbidden tool executions from verification (§3.1)
      if (
        rec.capability &&
        rec.capability.kind !== 'specialist' &&
        forbiddenIntents.some(
          (intent) =>
            intent.target.kind !== 'methodology' &&
            capabilityRefsMatch(
              intent.target,
              rec.capability as import('../../../shared/planRunTypes').PlanCapabilityRef,
              'broad'
            )
        )
      ) {
        return true
      }
      return false
    })
  }

  readProvenanceEvidence(phiSessionId: string, state: PlanRunState): ExecutionEvidenceRecord[] {
    this.hydrateRun(phiSessionId, state.id)
    const forbiddenIntents = (state.spec.methodIntents ?? []).filter(
      (intent) => intent.mode === 'forbidden'
    )
    return this.deps.evidenceStore.listExecutions().filter((rec) => {
      if (rec.planRunId !== state.id) return false
      if (!rec.stepId) return true
      const step = state.steps[rec.stepId]
      if (!step) return false
      const stepAgentRunId = step.agentRunId
      if (!stepAgentRunId || !rec.agentRunId || rec.agentRunId === stepAgentRunId) return true
      if (rec.wrapperRunId && rec.terminalReceived) return true
      if (
        rec.capability &&
        rec.capability.kind !== 'specialist' &&
        forbiddenIntents.some(
          (intent) =>
            intent.target.kind !== 'methodology' &&
            capabilityRefsMatch(
              intent.target,
              rec.capability as import('../../../shared/planRunTypes').PlanCapabilityRef,
              'broad'
            )
        )
      ) {
        return true
      }
      return false
    })
  }
}
