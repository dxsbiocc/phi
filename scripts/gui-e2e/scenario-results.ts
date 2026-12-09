import type { AppLogEntry } from './jsonl'
import type { DryRunProbe } from './types'

export interface ScenarioEvaluation {
  passed: boolean
  reason?: string
  evidence: string[]
}

function metadataString(entry: AppLogEntry, key: string): string | undefined {
  const value = entry.metadata?.[key]
  return typeof value === 'string' ? value : undefined
}

function timestampAtOrAfter(entry: AppLogEntry, boundary: string): boolean {
  const eventTime = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN
  const boundaryTime = Date.parse(boundary)
  return Number.isFinite(eventTime) && Number.isFinite(boundaryTime) && eventTime >= boundaryTime
}

function terminalRunEvent(entries: AppLogEntry[], runId: string): AppLogEntry | undefined {
  return entries.findLast(
    (entry) =>
      entry.runId === runId &&
      ['run_completed', 'run_failed', 'run_interrupted'].includes(entry.event)
  )
}

function failure(reason: string, evidence: string[]): ScenarioEvaluation {
  return { passed: false, reason, evidence }
}

export function evaluateCompletedRuns(
  entries: AppLogEntry[],
  expectedRunIds: string[],
  visibleUiText = ''
): ScenarioEvaluation {
  const completed: string[] = []
  const failed: string[] = []
  const missing: string[] = []
  for (const runId of expectedRunIds) {
    const terminal = terminalRunEvent(entries, runId)
    if (!terminal) missing.push(runId)
    else if (terminal.event === 'run_completed') completed.push(runId)
    else failed.push(runId)
  }
  const refused = entries.some(
    (entry) =>
      entry.event === 'run_failed' && /ECONNREFUSED/i.test(metadataString(entry, 'error') ?? '')
  )
  const uiRefused = /ECONNREFUSED/i.test(visibleUiText)
  const evidence = [
    `completed runs: ${completed.length}/${expectedRunIds.length}`,
    `failed runs: ${failed.length}`,
    `missing terminal events: ${missing.length}`,
    `ECONNREFUSED observed: ${refused || uiRefused ? 'yes' : 'no'}`
  ]
  if (refused || uiRefused) return failure('ECONNREFUSED observed', evidence)
  if (failed.length > 0) return failure('one or more runs failed', evidence)
  if (missing.length > 0) return failure('one or more runs did not finish', evidence)
  return { passed: true, evidence }
}

export function evaluateStableServerSwitching(
  entries: AppLogEntry[],
  input: { serverTargets: string[]; switchingStartedAt: string; previousMessagesVisible: boolean }
): ScenarioEvaluation {
  const targets = new Set(input.serverTargets)
  const churn = entries.filter(
    (entry) =>
      (entry.event === 'remote_connection_opened' || entry.event === 'remote_connection_closed') &&
      timestampAtOrAfter(entry, input.switchingStartedAt) &&
      targets.has(metadataString(entry, 'target') ?? '')
  )
  const evidence = [
    `connection events during switching: ${churn.length}`,
    `previous messages visible without reconnect state: ${input.previousMessagesVisible ? 'yes' : 'no'}`
  ]
  if (churn.length > 0) return failure('remote connection churn occurred while switching', evidence)
  if (!input.previousMessagesVisible)
    return failure('previous messages were not immediately visible', evidence)
  return { passed: true, evidence }
}

export function evaluateRemoteFork(input: {
  entries: AppLogEntry[]
  forkRunId: string
  expectedHistoryVisible: boolean
}): ScenarioEvaluation {
  const runs = evaluateCompletedRuns(input.entries, [input.forkRunId])
  const evidence = [
    ...runs.evidence,
    `fork history visible: ${input.expectedHistoryVisible ? 'yes' : 'no'}`
  ]
  if (!runs.passed) return failure(runs.reason ?? 'fork run failed', evidence)
  if (!input.expectedHistoryVisible) return failure('fork history is incomplete', evidence)
  return { passed: true, evidence }
}

function normalizedColor(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '')
}

export function evaluatePlanMode(input: {
  entries: AppLogEntry[]
  runId: string
  reviewShown: boolean
  planVisible: boolean
  buttonColor: string
  selectedOptionColor: string
}): ScenarioEvaluation {
  const terminal = terminalRunEvent(input.entries, input.runId)
  const colorsMatch =
    normalizedColor(input.buttonColor) === normalizedColor(input.selectedOptionColor)
  const evidence = [
    `plan review shown: ${input.reviewShown ? 'yes' : 'no'}`,
    `plan visible: ${input.planVisible ? 'yes' : 'no'}`,
    `terminal event: ${terminal?.event ?? 'missing'}`,
    `mode colors match: ${colorsMatch ? 'yes' : 'no'}`
  ]
  if (!input.reviewShown) return failure('plan review was not shown', evidence)
  if (!input.planVisible) return failure('plan output was not visible', evidence)
  if (!terminal) return failure('plan run did not finish', evidence)
  if (terminal.event === 'run_failed') return failure('plan run failed', evidence)
  if (!colorsMatch) return failure('mode button color does not match the selected option', evidence)
  return { passed: true, evidence }
}

export function evaluateOutsideReadApproval(input: {
  denialRequested: boolean
  denialObserved: boolean
  deniedContentVisible: boolean
  approvalRequested: boolean
  approvalObserved: boolean
  approvedToolStatus: string | null
}): ScenarioEvaluation {
  const evidence = [
    `denial approval requested: ${input.denialRequested ? 'yes' : 'no'}`,
    `denial recorded: ${input.denialObserved ? 'yes' : 'no'}`,
    `content hidden after denial: ${input.deniedContentVisible ? 'no' : 'yes'}`,
    `approve approval requested: ${input.approvalRequested ? 'yes' : 'no'}`,
    `approval recorded: ${input.approvalObserved ? 'yes' : 'no'}`,
    `approved read tool status: ${input.approvedToolStatus ?? 'missing'}`
  ]
  if (!input.denialRequested) return failure('denial approval was not requested', evidence)
  if (!input.denialObserved) return failure('denial was not recorded', evidence)
  if (input.deniedContentVisible) return failure('outside content appeared after denial', evidence)
  if (!input.approvalRequested) return failure('approve approval was not requested', evidence)
  if (!input.approvalObserved) return failure('approval was not recorded', evidence)
  if (input.approvedToolStatus !== 'done')
    return failure('approved read tool did not finish successfully', evidence)
  return { passed: true, evidence }
}

export function evaluateNotebookSwitch(input: {
  contentVisibleAfterMs: number | null
  openingStateObserved: boolean
}): ScenarioEvaluation {
  const fastEnough =
    input.contentVisibleAfterMs !== null &&
    Number.isFinite(input.contentVisibleAfterMs) &&
    input.contentVisibleAfterMs <= 1_000
  const evidence = [
    `content visible within 1s: ${fastEnough ? 'yes' : 'no'}`,
    `opening state observed: ${input.openingStateObserved ? 'yes' : 'no'}`
  ]
  if (!fastEnough) return failure('notebook content was not visible within one second', evidence)
  if (input.openingStateObserved)
    return failure('notebook opening state appeared on return', evidence)
  return { passed: true, evidence }
}

export function evaluateDryRun(input: {
  probes: DryRunProbe[]
  modelRequests: number
  remoteConnections: number
}): ScenarioEvaluation {
  const missing = input.probes.filter((probe) => probe.state === 'missing')
  const evidence = [
    `selectors found: ${input.probes.filter((probe) => probe.state === 'found').length}`,
    `dynamic selectors deferred: ${input.probes.filter((probe) => probe.state === 'dynamic').length}`,
    `missing selectors: ${missing.map((probe) => probe.name).join(', ') || 'none'}`,
    `model requests used: ${input.modelRequests}`,
    `remote connections opened: ${input.remoteConnections}`
  ]
  if (missing.length > 0) return failure('one or more dry-run checks failed', evidence)
  if (input.modelRequests > 0) return failure('dry-run made a model request', evidence)
  if (input.remoteConnections > 0) return failure('dry-run opened a remote connection', evidence)
  return { passed: true, evidence }
}

export function evaluateInstallDuringTurn(input: {
  pluginInstalled: boolean
  invalidationDeferredLogged: boolean
  ledgerLastRunEvent: string | null
  ledgerHasApprovalCancelled: boolean
  ledgerHasRunInterrupted: boolean
  cancelledChipVisible: boolean
  doneMarkerVisible: boolean
  followUpTerminalEvent: string | null
  followUpSucceeded: boolean
  pluginVisibleInFollowUp: boolean
  extraEvidence?: string[]
}): ScenarioEvaluation {
  const evidence = [
    `plugin installed: ${input.pluginInstalled ? 'yes' : 'no'}`,
    `session_invalidation_deferred logged: ${input.invalidationDeferredLogged ? 'yes' : 'no'}`,
    `ledger last run event: ${input.ledgerLastRunEvent ?? 'missing'}`,
    `ledger approval_cancelled: ${input.ledgerHasApprovalCancelled ? 'yes' : 'no'}`,
    `ledger run_interrupted: ${input.ledgerHasRunInterrupted ? 'yes' : 'no'}`,
    `cancelled chip visible: ${input.cancelledChipVisible ? 'yes' : 'no'}`,
    `DONE_MARKER visible: ${input.doneMarkerVisible ? 'yes' : 'no'}`,
    `follow-up terminal event: ${input.followUpTerminalEvent ?? 'missing'}`,
    `follow-up succeeded: ${input.followUpSucceeded ? 'yes' : 'no'}`,
    `new plugin agent visible in follow-up: ${input.pluginVisibleInFollowUp ? 'yes' : 'no'}`,
    ...(input.extraEvidence ?? [])
  ]
  if (!input.pluginInstalled) return failure('local plugin install failed', evidence)
  if (input.cancelledChipVisible || input.ledgerHasApprovalCancelled) {
    return failure('cancelled approval or tool chip appeared during turn', evidence)
  }
  if (input.ledgerHasRunInterrupted || input.ledgerLastRunEvent !== 'run_completed') {
    return failure('turn did not end with run_completed in session ledger', evidence)
  }
  if (!input.doneMarkerVisible) return failure('DONE_MARKER was missing from final reply', evidence)
  if (!input.invalidationDeferredLogged) {
    return failure('session_invalidation_deferred was not logged', evidence)
  }
  if (input.followUpTerminalEvent !== 'run_completed' || !input.followUpSucceeded) {
    return failure('follow-up prompt in same session failed', evidence)
  }
  return { passed: true, evidence }
}

export function evaluateInstallDuringApproval(input: {
  approvalRequested: boolean
  pluginInstalled: boolean
  invalidationDeferredLogged: boolean
  approvalStillPendingAfterInstall: boolean
  cancelledChipVisible: boolean
  approvalApproved: boolean
  ledgerLastRunEvent: string | null
  ledgerHasApprovalCancelled: boolean
  ledgerHasRunInterrupted: boolean
  fileContentVisible: boolean
  followUpTerminalEvent: string | null
  extraEvidence?: string[]
}): ScenarioEvaluation {
  const evidence = [
    `approval requested: ${input.approvalRequested ? 'yes' : 'no'}`,
    `plugin installed: ${input.pluginInstalled ? 'yes' : 'no'}`,
    `session_invalidation_deferred logged: ${input.invalidationDeferredLogged ? 'yes' : 'no'}`,
    `approval still pending after install: ${input.approvalStillPendingAfterInstall ? 'yes' : 'no'}`,
    `cancelled chip visible: ${input.cancelledChipVisible ? 'yes' : 'no'}`,
    `approval approved: ${input.approvalApproved ? 'yes' : 'no'}`,
    `ledger last run event: ${input.ledgerLastRunEvent ?? 'missing'}`,
    `ledger approval_cancelled: ${input.ledgerHasApprovalCancelled ? 'yes' : 'no'}`,
    `ledger run_interrupted: ${input.ledgerHasRunInterrupted ? 'yes' : 'no'}`,
    `outside file content visible: ${input.fileContentVisible ? 'yes' : 'no'}`,
    `follow-up terminal event: ${input.followUpTerminalEvent ?? 'missing'}`,
    ...(input.extraEvidence ?? [])
  ]
  if (!input.approvalRequested) return failure('outside read approval was not requested', evidence)
  if (!input.pluginInstalled) return failure('local plugin install failed', evidence)
  if (input.cancelledChipVisible || input.ledgerHasApprovalCancelled) {
    return failure('pending approval was cancelled after plugin install', evidence)
  }
  if (!input.approvalStillPendingAfterInstall) {
    return failure('approval card did not remain pending after plugin install', evidence)
  }
  if (!input.approvalApproved) return failure('approval decision was not recorded', evidence)
  if (input.ledgerHasRunInterrupted || input.ledgerLastRunEvent !== 'run_completed') {
    return failure('approved run did not end with run_completed in session ledger', evidence)
  }
  if (!input.fileContentVisible) {
    return failure('outside file content was missing after approval', evidence)
  }
  if (!input.invalidationDeferredLogged) {
    return failure('session_invalidation_deferred was not logged', evidence)
  }
  if (input.followUpTerminalEvent !== 'run_completed') {
    return failure('follow-up prompt after approval did not complete', evidence)
  }
  return { passed: true, evidence }
}

export function evaluateInstallDuringAsyncJob(input: {
  initialRunTerminalEvent: string | null
  asyncJobActiveBeforeInstall: boolean
  pluginInstalled: boolean
  invalidationDeferredLogged: boolean
  asyncFileCreated: boolean
  followUpTerminalEvent: string | null
  followUpHasMarker: boolean
  extraEvidence?: string[]
}): ScenarioEvaluation {
  const evidence = [
    `initial run terminal event: ${input.initialRunTerminalEvent ?? 'missing'}`,
    `async job active before install: ${input.asyncJobActiveBeforeInstall ? 'yes' : 'no'}`,
    `plugin installed: ${input.pluginInstalled ? 'yes' : 'no'}`,
    `session_invalidation_deferred logged: ${input.invalidationDeferredLogged ? 'yes' : 'no'}`,
    `async.txt created with ASYNC_DONE: ${input.asyncFileCreated ? 'yes' : 'no'}`,
    `follow-up terminal event: ${input.followUpTerminalEvent ?? 'missing'}`,
    `follow-up observed ASYNC_DONE: ${input.followUpHasMarker ? 'yes' : 'no'}`,
    ...(input.extraEvidence ?? [])
  ]
  if (input.initialRunTerminalEvent !== 'run_completed') {
    return failure('initial async-job turn did not end with run_completed', evidence)
  }
  if (!input.asyncJobActiveBeforeInstall) {
    return failure('async bash job was not observed active before plugin install', evidence)
  }
  if (!input.pluginInstalled) return failure('local plugin install failed', evidence)
  if (!input.invalidationDeferredLogged) {
    return failure('session_invalidation_deferred was not logged', evidence)
  }
  if (!input.asyncFileCreated) {
    return failure('async job was killed or did not write async.txt', evidence)
  }
  if (input.followUpTerminalEvent !== 'run_completed' || !input.followUpHasMarker) {
    return failure('follow-up turn after async job failed to complete with marker', evidence)
  }
  return { passed: true, evidence }
}
