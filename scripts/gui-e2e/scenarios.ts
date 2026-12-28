import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Locator } from 'playwright-core'

import { readJsonlFile } from './jsonl'
import { readPersistedRequestEvents } from './request-budget'
import {
  evaluateCompletedRuns,
  evaluateInstallDuringApproval,
  evaluateInstallDuringAsyncJob,
  evaluateInstallDuringTurn,
  evaluateNotebookSwitch,
  evaluateOutsideReadApproval,
  evaluatePlanMode,
  evaluateRemoteFork,
  evaluateStableServerSwitching,
  type ScenarioEvaluation
} from './scenario-results'
import { logsSince, observeBudget, startObservedRun, waitForRunTerminal } from './run-observer'
import { ScenarioSkip, type HarnessContext, type RemoteProject, type ScenarioName } from './types'
import {
  approvePlanReview,
  clickApproval,
  createLocalProject,
  denyPendingApproval,
  clickLastFork,
  connectionProgressVisible,
  installLocalPlugin,
  listInstalledPhiPlugins,
  listNotebooks,
  listShellJobs,
  openNotebookFromFiles,
  openProjectHome,
  projectSessionRows,
  saveScenarioScreenshot,
  selectPlanMode,
  selectProjectSession,
  submitChatPrompt,
  submitHomePrompt
} from './ui'

export interface ScenarioOutcome {
  passed: boolean
  evidence: string[]
  reason?: string
}

const TOKENS = {
  switchA: 'PHI-OK-1',
  switchB: 'PHI-OK-2',
  reconnect1: 'PHI-OK-3',
  reconnect2: 'PHI-OK-4',
  reconnect3: 'PHI-OK-5',
  forkBase: 'PHI-OK-6',
  forkChild: 'PHI-OK-7'
} as const

function projectA(context: HarnessContext): RemoteProject {
  const project = context.projects[0]
  if (!project) throw new ScenarioSkip('server A project is missing')
  return project
}

function projectB(context: HarnessContext): RemoteProject {
  const first = projectA(context)
  const project = context.projects.find((candidate) => candidate.id !== first.id)
  if (!project) throw new ScenarioSkip('server B project is missing or matches server A')
  return project
}

function exactReply(token: string): string {
  return `Reply with exactly: ${token}`
}

async function createAndRun(
  context: HarnessContext,
  project: RemoteProject,
  prompt: string
): Promise<string> {
  await openProjectHome(context.page, project)
  const runId = await startObservedRun(
    context,
    () => submitHomePrompt(context.page, prompt, context.model),
    3
  )
  const terminal = await waitForRunTerminal(context, runId)
  if (terminal.sessionId) await waitForAutomaticTitle(context, terminal.sessionId)
  return runId
}

function automaticTitleSettled(context: HarnessContext, sessionId: string): boolean {
  const manifestPath = join(context.home, '.phi', 'sessions', sessionId, 'manifest.json')
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
      if (manifest.titleSource === 'auto') return true
    } catch {
      // Keep polling; the app may be atomically replacing the manifest.
    }
  }
  return logsSince(context.home, '1970-01-01T00:00:00.000Z').some(
    (entry) => entry.event === 'session_auto_title_unavailable' && entry.sessionId === sessionId
  )
}

async function waitForAutomaticTitle(context: HarnessContext, sessionId: string): Promise<void> {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    if (automaticTitleSettled(context, sessionId)) {
      observeBudget(context.home, context.budget)
      const snapshot = context.budget.snapshot()
      if (snapshot.overLimit) {
        throw new Error(
          `Model request ceiling exceeded (${snapshot.usedRequests}/${snapshot.maxRequests})`
        )
      }
      return
    }
    if (context.abortSignal.aborted) throw context.abortSignal.reason
    await context.page.waitForTimeout(100)
  }
  throw new Error(`Automatic title request did not settle for session ${sessionId}`)
}

function outcome(evaluation: ScenarioEvaluation): ScenarioOutcome {
  return {
    passed: evaluation.passed,
    evidence: evaluation.evidence,
    ...(evaluation.reason ? { reason: evaluation.reason } : {})
  }
}

async function tokenVisible(context: HarnessContext, token: string): Promise<boolean> {
  const text = context.page.getByText(token, { exact: true }).last()
  try {
    await text.waitFor({ state: 'visible', timeout: 1_500 })
    return !(await connectionProgressVisible(context.page))
  } catch {
    return false
  }
}

async function switchCycle(
  context: HarnessContext,
  first: RemoteProject,
  second: RemoteProject
): Promise<boolean> {
  let visible = true
  for (let cycle = 0; cycle < 3; cycle += 1) {
    for (const [project, token] of [
      [first, TOKENS.switchA],
      [second, TOKENS.switchB],
      [first, TOKENS.switchA],
      [second, TOKENS.switchB]
    ] as const) {
      await selectProjectSession(context.page, project, 0)
      visible = (await tokenVisible(context, token)) && visible
    }
  }
  return visible
}

async function switchServers(context: HarnessContext): Promise<ScenarioOutcome> {
  const startedAt = new Date().toISOString()
  const first = projectA(context)
  const second = projectB(context)
  const firstRun = await createAndRun(context, first, exactReply(TOKENS.switchA))
  const secondRun = await createAndRun(context, second, exactReply(TOKENS.switchB))
  const switchingStartedAt = new Date().toISOString()
  const previousMessagesVisible = await switchCycle(context, first, second)
  const entries = logsSince(context.home, startedAt)
  const targets = entries.flatMap((entry) => {
    const target = entry.metadata?.target
    return entry.event.startsWith('remote_connection_') && typeof target === 'string'
      ? [target]
      : []
  })
  const runs = evaluateCompletedRuns(entries, [firstRun, secondRun])
  const stable = evaluateStableServerSwitching(entries, {
    serverTargets: [...new Set(targets)],
    switchingStartedAt,
    previousMessagesVisible
  })
  return outcome({
    passed: runs.passed && stable.passed,
    reason: runs.reason ?? stable.reason,
    evidence: [...runs.evidence, ...stable.evidence]
  })
}

async function reconnectReturn(context: HarnessContext): Promise<ScenarioOutcome> {
  const startedAt = new Date().toISOString()
  const project = projectA(context)
  const firstRun = await createAndRun(context, project, exactReply(TOKENS.reconnect1))
  const secondRun = await createAndRun(context, project, exactReply(TOKENS.reconnect2))
  await selectProjectSession(context.page, project, 1)
  const thirdRun = await startObservedRun(context, () =>
    submitChatPrompt(context.page, exactReply(TOKENS.reconnect3))
  )
  await waitForRunTerminal(context, thirdRun)
  const uiText = await context.page.locator('body').innerText()
  return outcome(
    evaluateCompletedRuns(
      logsSince(context.home, startedAt),
      [firstRun, secondRun, thirdRun],
      uiText
    )
  )
}

async function remoteFork(context: HarnessContext): Promise<ScenarioOutcome> {
  const startedAt = new Date().toISOString()
  const project = projectA(context)
  await createAndRun(context, project, exactReply(TOKENS.forkBase))
  await clickLastFork(context.page)
  const expectedHistoryVisible = await tokenVisible(context, TOKENS.forkBase)
  const forkRunId = await startObservedRun(context, () =>
    submitChatPrompt(context.page, exactReply(TOKENS.forkChild))
  )
  await waitForRunTerminal(context, forkRunId)
  return outcome(
    evaluateRemoteFork({
      entries: logsSince(context.home, startedAt),
      forkRunId,
      expectedHistoryVisible
    })
  )
}

async function planMode(context: HarnessContext): Promise<ScenarioOutcome> {
  const startedAt = new Date().toISOString()
  await openProjectHome(context.page, projectA(context))
  const colors = await selectPlanMode(context.page)
  const prompt = 'Plan only: list two steps to print hello. Do not run anything.'
  const runId = await startObservedRun(
    context,
    () => submitHomePrompt(context.page, prompt, context.model),
    3
  )
  const review = await approvePlanReview(context.page)
  const terminal = await waitForRunTerminal(context, runId)
  if (terminal.sessionId) await waitForAutomaticTitle(context, terminal.sessionId)
  return outcome(
    evaluatePlanMode({
      entries: logsSince(context.home, startedAt),
      runId,
      reviewShown: review.reviewShown,
      planVisible: review.planVisible,
      buttonColor: colors.trigger,
      selectedOptionColor: colors.option
    })
  )
}

function sessionEvents(context: HarnessContext): Record<string, unknown>[] {
  return readPersistedRequestEvents(join(context.home, '.phi')).events
}

/** The read tool's result in the session journal; tool cards stay collapsed in the UI. */
function readToolStatus(context: HarnessContext, runId: string): string | null {
  const completed = sessionEvents(context)
    .filter(
      (event) =>
        event.runId === runId && event.type === 'tool_call_completed' && event.toolName === 'read'
    )
    .at(-1)
  if (!completed) return null
  return completed.isError === true ? 'error' : 'done'
}

function approvalRecorded(
  context: HarnessContext,
  runId: string,
  eventType: 'approval_requested' | 'approval_denied' | 'approval_approved'
): boolean {
  return sessionEvents(context).some((event) => event.runId === runId && event.type === eventType)
}

async function outsideReadApproval(context: HarnessContext): Promise<ScenarioOutcome> {
  let project = context.projects[0]
  let targetPath = '/etc/hostname'
  const cleanupPaths: string[] = []
  if (!project) {
    const temp = await createTempLocalProject(context, 'outside-read', 'ask')
    project = temp.project
    cleanupPaths.push(temp.projectDir)
    const outsideDir = mkdtempSync(join(realpathSync('/tmp'), 'phi-e2e-outside-'))
    cleanupPaths.push(outsideDir)
    targetPath = join(outsideDir, 'baseline.txt')
    writeFileSync(targetPath, 'PHI_OUTSIDE_READ_BASELINE_OK\n', 'utf8')
  }
  try {
    await openProjectHome(context.page, project)
    const prompt = `Use the read tool once to read ${targetPath}. Do not do anything else.`
    const toolOutput = context.page.locator('[data-testid="gui-e2e-tool-output"]:visible')
    const deniedRun = await startObservedRun(context, () =>
      submitHomePrompt(context.page, prompt, context.model)
    )
    await clickApproval(context.page, false)
    // After a denial the model may ask again with another path in the same run; deny those too.
    await waitForRunTerminal(context, deniedRun, () => denyPendingApproval(context.page))
    const deniedContentVisible = (await toolOutput.count()) > 0
    const approvedRun = await startObservedRun(
      context,
      () => submitChatPrompt(context.page, prompt),
      3
    )
    await clickApproval(context.page, true)
    const approvedTerminal = await waitForRunTerminal(context, approvedRun)
    if (approvedTerminal.sessionId) {
      await waitForAutomaticTitle(context, approvedTerminal.sessionId)
    }
    const approvedToolStatus = readToolStatus(context, approvedRun)
    return outcome(
      evaluateOutsideReadApproval({
        denialRequested: approvalRecorded(context, deniedRun, 'approval_requested'),
        denialObserved: approvalRecorded(context, deniedRun, 'approval_denied'),
        deniedContentVisible,
        approvalRequested: approvalRecorded(context, approvedRun, 'approval_requested'),
        approvalObserved: approvalRecorded(context, approvedRun, 'approval_approved'),
        approvedToolStatus
      })
    )
  } finally {
    for (const path of cleanupPaths) rmSync(path, { recursive: true, force: true })
  }
}

async function createTempLocalProject(
  context: HarnessContext,
  label: string,
  permissionMode: 'auto' | 'ask'
): Promise<{ project: RemoteProject; projectDir: string }> {
  const rawDir = mkdtempSync(join(tmpdir(), `phi-e2e-${label}-`))
  const projectDir = realpathSync(rawDir)
  const project = await createLocalProject(
    context.page,
    `e2e-${label}-${Date.now()}`,
    projectDir,
    permissionMode
  )
  return { project, projectDir }
}

function createTempPluginFixture(input: {
  id: string
  title: string
  toolPrefix: string
  agentName: string
  agentDescription: string
}): string {
  const pluginDir = mkdtempSync(join(tmpdir(), `phi-e2e-plugin-${input.id}-`))
  mkdirSync(join(pluginDir, 'agents'), { recursive: true })
  writeFileSync(
    join(pluginDir, 'phi-package.yaml'),
    [
      'schemaVersion: 1',
      `id: ${input.id}`,
      'type: plugin',
      'version: 1.0.0',
      `title: ${input.title}`,
      'summary: Local temporary E2E acceptance test plugin fixture.',
      `toolPrefix: ${input.toolPrefix}`,
      'components:',
      `  agents:`,
      `    - agents/${input.agentName}.md`,
      ''
    ].join('\n'),
    'utf8'
  )
  writeFileSync(
    join(pluginDir, 'agents', `${input.agentName}.md`),
    [
      '---',
      `name: ${input.agentName}`,
      `description: ${input.agentDescription}`,
      'tools:',
      '  - read',
      '---',
      `You are the ${input.agentName} test specialist agent. Reply concisely when delegated to.`,
      ''
    ].join('\n'),
    'utf8'
  )
  return pluginDir
}

async function waitForSessionIdForRun(
  context: HarnessContext,
  since: string,
  runId: string
): Promise<string> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const entry = logsSince(context.home, since).find(
      (item) => item.event === 'run_started' && item.runId === runId && item.sessionId
    )
    if (entry?.sessionId) return entry.sessionId
    if (context.abortSignal.aborted) throw context.abortSignal.reason
    await context.page.waitForTimeout(100)
  }
  throw new Error(`No sessionId logged for run ${runId}`)
}

function sessionLedgerRecords(home: string, sessionId: string): Record<string, unknown>[] {
  const ledgerPath = join(home, '.phi', 'sessions', sessionId, 'messages.jsonl')
  return readJsonlFile(ledgerPath).records.map((record) => record.value)
}

function ledgerTailSummary(records: Record<string, unknown>[], runId?: string): string[] {
  const scoped = runId ? records.filter((item) => item.runId === runId) : records
  return scoped.slice(-8).map((item) => {
    const parts = [
      typeof item.type === 'string' ? item.type : 'unknown',
      typeof item.toolName === 'string' ? `tool=${item.toolName}` : undefined,
      typeof item.status === 'string' ? `status=${item.status}` : undefined,
      typeof item.reason === 'string' ? `reason=${item.reason}` : undefined
    ]
    return parts.filter(Boolean).join(' ')
  })
}

async function waitForLedgerRecord(
  context: HarnessContext,
  sessionId: string,
  predicate: (record: Record<string, unknown>) => boolean,
  timeoutMs: number,
  description: string
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = sessionLedgerRecords(context.home, sessionId).find(predicate)
    if (match) return match
    if (context.abortSignal.aborted) throw context.abortSignal.reason
    await context.page.waitForTimeout(100)
  }
  throw new Error(`Timed out waiting for ledger record: ${description}`)
}

function deferredInvalidationLogs(
  home: string,
  since: string,
  sessionId?: string
): Array<{ timestamp?: string; sessionId?: string; metadata?: Record<string, unknown> }> {
  return logsSince(home, since).filter(
    (entry) =>
      entry.event === 'session_invalidation_deferred' &&
      (!sessionId || !entry.sessionId || entry.sessionId === sessionId)
  )
}

async function cancelledUiPresent(context: HarnessContext): Promise<boolean> {
  const cancelledCards = await context.page
    .locator('[data-phi-approval-state="cancelled"]:visible')
    .count()
  if (cancelledCards > 0) return true
  const bodyText = await context.page
    .locator('body')
    .innerText()
    .catch(() => '')
  return /\bCancelled\s*·|已取消\s*·/u.test(bodyText)
}

function assistantTextForRun(records: Record<string, unknown>[], runId: string): string {
  return records
    .filter((item) => item.runId === runId && item.type === 'assistant_message_finalized')
    .map((item) => (typeof item.content === 'string' ? item.content : ''))
    .join('\n')
}

async function waitUntilInstalledOnDisk(home: string, pluginId: string): Promise<boolean> {
  const regPath = join(home, '.phi', 'packages', 'plugins.json')
  if (!existsSync(regPath)) return false
  try {
    const parsed = JSON.parse(readFileSync(regPath, 'utf8')) as {
      plugins?: Record<string, unknown>
    }
    return Boolean(parsed.plugins && Object.hasOwn(parsed.plugins, pluginId))
  } catch {
    return false
  }
}

async function installDuringTurn(context: HarnessContext): Promise<ScenarioOutcome> {
  const startedAt = new Date().toISOString()
  const { project, projectDir } = await createTempLocalProject(context, 'turn', 'auto')
  const pluginId = `e2e-probe-turn-${Date.now().toString(36)}`
  const pluginDir = createTempPluginFixture({
    id: pluginId,
    title: 'E2E Probe Turn',
    toolPrefix: 'e2eturn',
    agentName: 'ProbeTurn',
    agentDescription: 'Temporary E2E specialist agent installed during an active foreground turn.'
  })
  try {
    await openProjectHome(context.page, project)
    const prompt =
      'Run exactly this bash command once: `sleep 30 && echo DONE_MARKER`. Wait for it to finish and reply with only its output.'
    const runId = await startObservedRun(
      context,
      () => submitHomePrompt(context.page, prompt, context.model),
      4
    )
    const sessionId = await waitForSessionIdForRun(context, startedAt, runId)
    await waitForLedgerRecord(
      context,
      sessionId,
      (record) =>
        record.runId === runId && record.type === 'tool_call_started' && record.toolName === 'bash',
      45_000,
      'bash tool_call_started'
    )
    await context.page.waitForTimeout(1_000)
    const beforeShot = await saveScenarioScreenshot(
      context.page,
      context.reportDir,
      'install-during-turn-before-install'
    )
    const installStartedAt = new Date().toISOString()
    const installResult = await installLocalPlugin(context.page, pluginDir)
    await context.page.waitForTimeout(1_500)
    const afterShot = await saveScenarioScreenshot(
      context.page,
      context.reportDir,
      'install-during-turn-after-install'
    )
    const terminal = await waitForRunTerminal(context, runId)
    const finalShot = await saveScenarioScreenshot(
      context.page,
      context.reportDir,
      'install-during-turn-final'
    )
    const records = sessionLedgerRecords(context.home, sessionId)
    const runEvents = records.filter((item) => item.runId === runId)
    const lastRunEvent = runEvents.at(-1)?.type
    const ledgerLastRunEvent = typeof lastRunEvent === 'string' ? lastRunEvent : null
    const ledgerHasApprovalCancelled = runEvents.some((item) => item.type === 'approval_cancelled')
    const ledgerHasRunInterrupted = runEvents.some((item) => item.type === 'run_interrupted')
    const cancelledChipVisible = await cancelledUiPresent(context)
    const bodyText = await context.page
      .locator('body')
      .innerText()
      .catch(() => '')
    const replyText = assistantTextForRun(records, runId)
    const doneMarkerVisible = replyText.includes('DONE_MARKER') && bodyText.includes('DONE_MARKER')
    const deferredLogs = deferredInvalidationLogs(context.home, installStartedAt, sessionId)
    const installedPlugins = await listInstalledPhiPlugins(context.page)
    const pluginInstalled =
      installResult.ok &&
      (installedPlugins.some((item) => item.id === pluginId) ||
        (await waitUntilInstalledOnDisk(context.home, pluginId)))

    let followUpTerminalEvent: string | null = null
    let followUpSucceeded = false
    let pluginVisibleInFollowUp = false
    let followUpShot: string | undefined
    if (
      terminal.terminalEvent === 'run_completed' &&
      ledgerLastRunEvent === 'run_completed' &&
      doneMarkerVisible &&
      !cancelledChipVisible
    ) {
      await waitForAutomaticTitle(context, sessionId).catch(() => undefined)
      const followUpPrompt =
        'Reply with the token FOLLOWUP_OK and tell me whether ProbeTurn is listed in your available specialist delegation tools (include the exact word ProbeTurn if visible).'
      const followUpRunId = await startObservedRun(
        context,
        () => submitChatPrompt(context.page, followUpPrompt),
        3
      )
      const followUpTerminal = await waitForRunTerminal(context, followUpRunId)
      followUpTerminalEvent = followUpTerminal.terminalEvent
      const followUpRecords = sessionLedgerRecords(context.home, sessionId)
      const followUpText = assistantTextForRun(followUpRecords, followUpRunId)
      followUpSucceeded = followUpText.includes('FOLLOWUP_OK')
      pluginVisibleInFollowUp = followUpText.includes('ProbeTurn')
      followUpShot = await saveScenarioScreenshot(
        context.page,
        context.reportDir,
        'install-during-turn-followup'
      )
    }

    const extraEvidence = [
      `sessionId=${sessionId} runId=${runId}`,
      `ledger tail: [${ledgerTailSummary(records, runId).join(' | ')}]`,
      ...deferredLogs.map(
        (entry) =>
          `deferred log: ${entry.timestamp ?? ''} session=${entry.sessionId ?? ''} ${JSON.stringify(entry.metadata ?? {})}`
      ),
      ...[beforeShot, afterShot, finalShot, followUpShot]
        .filter((shot): shot is string => Boolean(shot))
        .map((shot) => `screenshot: ${shot}`)
    ]

    return outcome(
      evaluateInstallDuringTurn({
        pluginInstalled,
        invalidationDeferredLogged: deferredLogs.length > 0,
        ledgerLastRunEvent,
        ledgerHasApprovalCancelled,
        ledgerHasRunInterrupted,
        cancelledChipVisible,
        doneMarkerVisible,
        followUpTerminalEvent,
        followUpSucceeded,
        pluginVisibleInFollowUp,
        extraEvidence
      })
    )
  } finally {
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(pluginDir, { recursive: true, force: true })
  }
}

async function installDuringApproval(context: HarnessContext): Promise<ScenarioOutcome> {
  const startedAt = new Date().toISOString()
  const { project, projectDir } = await createTempLocalProject(context, 'approval', 'ask')
  const outsideDir = mkdtempSync(join(realpathSync('/tmp'), 'phi-e2e-outside-'))
  const outsideFile = join(outsideDir, 'secret-note.txt')
  const marker = 'OUTSIDE_APPROVAL_MARKER_9482'
  writeFileSync(outsideFile, `${marker}\n`, 'utf8')
  const pluginId = `e2e-probe-approval-${Date.now().toString(36)}`
  const pluginDir = createTempPluginFixture({
    id: pluginId,
    title: 'E2E Probe Approval',
    toolPrefix: 'e2eapprove',
    agentName: 'ProbeApproval',
    agentDescription: 'Temporary E2E specialist agent installed while tool approval is pending.'
  })
  try {
    await openProjectHome(context.page, project)
    const prompt = `Use the read tool once to read ${outsideFile}. Reply with only the exact text inside that file.`
    const runId = await startObservedRun(
      context,
      () => submitHomePrompt(context.page, prompt, context.model),
      4
    )
    const sessionId = await waitForSessionIdForRun(context, startedAt, runId)
    const approvalCard = context.page
      .locator('[data-testid="gui-e2e-tool-approval"]:visible')
      .last()
    await approvalCard.waitFor({ state: 'visible', timeout: 45_000 })
    await waitForLedgerRecord(
      context,
      sessionId,
      (record) => record.runId === runId && record.type === 'approval_requested',
      15_000,
      'approval_requested'
    )
    const beforeShot = await saveScenarioScreenshot(
      context.page,
      context.reportDir,
      'install-during-approval-pending-before'
    )
    const installStartedAt = new Date().toISOString()
    const installResult = await installLocalPlugin(context.page, pluginDir)
    await context.page.waitForTimeout(2_000)
    const afterShot = await saveScenarioScreenshot(
      context.page,
      context.reportDir,
      'install-during-approval-pending-after'
    )
    const approvalStillPendingAfterInstall = (await approvalCard.count()) > 0
    const cancelledRightAfterInstall = await cancelledUiPresent(context)
    const installedPlugins = await listInstalledPhiPlugins(context.page)
    const pluginInstalled =
      installResult.ok &&
      (installedPlugins.some((item) => item.id === pluginId) ||
        (await waitUntilInstalledOnDisk(context.home, pluginId)))

    let finalShot: string | undefined
    let followUpTerminalEvent: string | null = null
    if (approvalStillPendingAfterInstall && !cancelledRightAfterInstall) {
      await clickApproval(context.page, true)
      await waitForRunTerminal(context, runId)
      finalShot = await saveScenarioScreenshot(
        context.page,
        context.reportDir,
        'install-during-approval-final'
      )
      await waitForAutomaticTitle(context, sessionId).catch(() => undefined)
      const followUpRunId = await startObservedRun(
        context,
        () => submitChatPrompt(context.page, 'Reply with exactly: APPROVAL_FOLLOWUP_OK'),
        2
      )
      const followUpTerminal = await waitForRunTerminal(context, followUpRunId)
      followUpTerminalEvent = followUpTerminal.terminalEvent
    } else {
      // Wait briefly so any buggy terminal event (e.g. run_completed on cancelled kernel) settles into the ledger.
      const settleDeadline = Date.now() + 8_000
      while (Date.now() < settleDeadline) {
        const events = sessionLedgerRecords(context.home, sessionId).filter(
          (item) => item.runId === runId
        )
        if (
          events.some((item) =>
            ['run_completed', 'run_failed', 'run_interrupted'].includes(String(item.type))
          )
        ) {
          break
        }
        await context.page.waitForTimeout(200)
      }
      finalShot = await saveScenarioScreenshot(
        context.page,
        context.reportDir,
        'install-during-approval-cancelled'
      )
    }

    const records = sessionLedgerRecords(context.home, sessionId)
    const runEvents = records.filter((item) => item.runId === runId)
    const lastRunEvent = runEvents.at(-1)?.type
    const ledgerLastRunEvent = typeof lastRunEvent === 'string' ? lastRunEvent : null
    const ledgerHasApprovalCancelled = runEvents.some((item) => item.type === 'approval_cancelled')
    const ledgerHasRunInterrupted = runEvents.some((item) => item.type === 'run_interrupted')
    const approvalRequested = runEvents.some((item) => item.type === 'approval_requested')
    const approvalApproved = runEvents.some((item) => item.type === 'approval_approved')
    const cancelledChipVisible = cancelledRightAfterInstall || (await cancelledUiPresent(context))
    const bodyText = await context.page
      .locator('body')
      .innerText()
      .catch(() => '')
    const replyText = assistantTextForRun(records, runId)
    const fileContentVisible = replyText.includes(marker) || bodyText.includes(marker)
    const deferredLogs = deferredInvalidationLogs(context.home, installStartedAt, sessionId)

    const extraEvidence = [
      `sessionId=${sessionId} runId=${runId}`,
      `ledger tail: [${ledgerTailSummary(records, runId).join(' | ')}]`,
      ...deferredLogs.map(
        (entry) =>
          `deferred log: ${entry.timestamp ?? ''} session=${entry.sessionId ?? ''} ${JSON.stringify(entry.metadata ?? {})}`
      ),
      ...[beforeShot, afterShot, finalShot]
        .filter((shot): shot is string => Boolean(shot))
        .map((shot) => `screenshot: ${shot}`)
    ]

    return outcome(
      evaluateInstallDuringApproval({
        approvalRequested,
        pluginInstalled,
        invalidationDeferredLogged: deferredLogs.length > 0,
        approvalStillPendingAfterInstall,
        cancelledChipVisible,
        approvalApproved,
        ledgerLastRunEvent,
        ledgerHasApprovalCancelled,
        ledgerHasRunInterrupted,
        fileContentVisible,
        followUpTerminalEvent,
        extraEvidence
      })
    )
  } finally {
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
    rmSync(pluginDir, { recursive: true, force: true })
  }
}

async function installDuringAsyncJob(context: HarnessContext): Promise<ScenarioOutcome> {
  const startedAt = new Date().toISOString()
  const { project, projectDir } = await createTempLocalProject(context, 'async', 'auto')
  const asyncFile = join(projectDir, 'async.txt')
  const pluginId = `e2e-probe-async-${Date.now().toString(36)}`
  const pluginDir = createTempPluginFixture({
    id: pluginId,
    title: 'E2E Probe Async',
    toolPrefix: 'e2easync',
    agentName: 'ProbeAsync',
    agentDescription: 'Temporary E2E specialist agent installed while an async bash job runs.'
  })
  try {
    await openProjectHome(context.page, project)
    const prompt = `Use the bash tool with timeout: 90 to run \`(sleep 35 && echo ASYNC_DONE > "${asyncFile}") &\`. Do not wait for completion; as soon as the background job starts, end your turn immediately and reply with only: ASYNC_STARTED`
    const runId = await startObservedRun(
      context,
      () => submitHomePrompt(context.page, prompt, context.model),
      4
    )
    const sessionId = await waitForSessionIdForRun(context, startedAt, runId)
    const initialTerminal = await waitForRunTerminal(context, runId)
    await waitForAutomaticTitle(context, sessionId).catch(() => undefined)
    const jobsBeforeInstall = await listShellJobs(context.page)
    const asyncJobActiveBeforeInstall =
      !existsSync(asyncFile) &&
      (jobsBeforeInstall.some((job) => job.state === 'running' || job.state === 'queued') ||
        sessionLedgerRecords(context.home, sessionId).some(
          (item) =>
            item.runId === runId && item.type === 'tool_call_started' && item.toolName === 'bash'
        ))
    const beforeShot = await saveScenarioScreenshot(
      context.page,
      context.reportDir,
      'install-during-async-job-before-install'
    )
    const installStartedAt = new Date().toISOString()
    const installResult = await installLocalPlugin(context.page, pluginDir)
    await context.page.waitForTimeout(1_500)
    const afterShot = await saveScenarioScreenshot(
      context.page,
      context.reportDir,
      'install-during-async-job-after-install'
    )

    const fileDeadline = Date.now() + 60_000
    let asyncFileCreated = false
    while (Date.now() < fileDeadline) {
      if (existsSync(asyncFile)) {
        const content = readFileSync(asyncFile, 'utf8')
        if (content.includes('ASYNC_DONE')) {
          asyncFileCreated = true
          break
        }
      }
      if (context.abortSignal.aborted) throw context.abortSignal.reason
      await context.page.waitForTimeout(250)
    }

    const installedPlugins = await listInstalledPhiPlugins(context.page)
    const pluginInstalled =
      installResult.ok &&
      (installedPlugins.some((item) => item.id === pluginId) ||
        (await waitUntilInstalledOnDisk(context.home, pluginId)))
    const deferredLogs = deferredInvalidationLogs(context.home, installStartedAt, sessionId)

    const followUpPrompt = `Read ${asyncFile} and reply with its exact contents plus ASYNC_FOLLOWUP_OK.`
    const followUpRunId = await startObservedRun(
      context,
      () => submitChatPrompt(context.page, followUpPrompt),
      3
    )
    const followUpTerminal = await waitForRunTerminal(context, followUpRunId)
    const finalShot = await saveScenarioScreenshot(
      context.page,
      context.reportDir,
      'install-during-async-job-final'
    )
    const records = sessionLedgerRecords(context.home, sessionId)
    const followUpText = assistantTextForRun(records, followUpRunId)
    const followUpHasMarker =
      followUpText.includes('ASYNC_DONE') && followUpText.includes('ASYNC_FOLLOWUP_OK')

    const extraEvidence = [
      `sessionId=${sessionId} runId=${runId} followUpRunId=${followUpRunId}`,
      `shellJobsBeforeInstall=${jobsBeforeInstall.length}`,
      `ledger tail: [${ledgerTailSummary(records).join(' | ')}]`,
      ...deferredLogs.map(
        (entry) =>
          `deferred log: ${entry.timestamp ?? ''} session=${entry.sessionId ?? ''} ${JSON.stringify(entry.metadata ?? {})}`
      ),
      ...[beforeShot, afterShot, finalShot]
        .filter((shot): shot is string => Boolean(shot))
        .map((shot) => `screenshot: ${shot}`)
    ]

    return outcome(
      evaluateInstallDuringAsyncJob({
        initialRunTerminalEvent: initialTerminal.terminalEvent,
        asyncJobActiveBeforeInstall,
        pluginInstalled,
        invalidationDeferredLogged: deferredLogs.length > 0,
        asyncFileCreated,
        followUpTerminalEvent: followUpTerminal.terminalEvent,
        followUpHasMarker,
        extraEvidence
      })
    )
  } finally {
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(pluginDir, { recursive: true, force: true })
  }
}

async function existingSession(context: HarnessContext, project: RemoteProject): Promise<Locator> {
  const rows = await projectSessionRows(context.page, project)
  if ((await rows.count()) === 0) throw new ScenarioSkip(`${project.name} has no existing session`)
  return rows.first()
}

async function waitForNotebookReturn(
  context: HarnessContext,
  started: number
): Promise<{
  elapsed: number | null
  opening: boolean
}> {
  let opening = false
  while (Date.now() - started <= 1_000) {
    opening =
      opening ||
      (await context.page.locator('[data-testid="gui-e2e-notebook-opening"]:visible').count()) > 0
    if (
      (await context.page.locator('[data-phi-notebook-virtual-list="true"]:visible').count()) > 0
    ) {
      return { elapsed: Date.now() - started, opening }
    }
    await context.page.waitForTimeout(50)
  }
  return { elapsed: null, opening }
}

async function notebookSwitch(context: HarnessContext): Promise<ScenarioOutcome> {
  const first = projectA(context)
  const second = projectB(context)
  observeBudget(context.home, context.budget)
  const beforeRequests = context.budget.snapshot().usedRequests
  await (await existingSession(context, first)).click()
  const notebooks = await listNotebooks(context.page, first.workingDirectory)
  const notebook = notebooks.find((item) => item.name.endsWith('.ipynb'))
  if (!notebook) throw new ScenarioSkip(`${first.name} has no .ipynb notebook`)
  await openNotebookFromFiles(context.page, notebook.name)
  await (await existingSession(context, second)).click()
  const firstRows = await projectSessionRows(context.page, first)
  const target = firstRows.first()
  const returnProbe = waitForNotebookReturn(context, Date.now())
  await target.click()
  const returned = await returnProbe
  observeBudget(context.home, context.budget)
  const afterRequests = context.budget.snapshot().usedRequests
  const evaluated = evaluateNotebookSwitch({
    contentVisibleAfterMs: returned.elapsed,
    openingStateObserved: returned.opening
  })
  const noRequests = afterRequests === beforeRequests
  return outcome({
    passed: evaluated.passed && noRequests,
    reason: evaluated.reason ?? (noRequests ? undefined : 'notebook scenario made a model request'),
    evidence: [...evaluated.evidence, `model requests used: ${afterRequests - beforeRequests}`]
  })
}

/** Answers every env_request "添加" question until `signal` aborts; returns how many it answered. */
async function answerEnvironmentQuestions(
  context: HarnessContext,
  signal: AbortSignal
): Promise<string[]> {
  const answered: string[] = []
  const page = context.page
  while (!signal.aborted) {
    const option = page.getByText('添加', { exact: true }).last()
    if (await option.isVisible().catch(() => false)) {
      const card = page.locator('text=环境').last()
      answered.push((await card.innerText().catch(() => '')).slice(0, 300))
      await saveScenarioScreenshot(
        page,
        context.reportDir,
        `cran-fallback-approval-${answered.length}`
      )
      await option.click().catch(() => undefined)
      const submit = page.getByRole('button', { name: /^(提交|Submit)$/ }).last()
      if (await submit.isVisible().catch(() => false)) await submit.click().catch(() => undefined)
      await page.waitForTimeout(2_000)
      continue
    }
    await page.waitForTimeout(1_000)
  }
  return answered
}

/** Real env_request for a CRAN-only R package on the remote server (omicwas is not on conda-forge). */
async function cranFallback(context: HarnessContext): Promise<ScenarioOutcome> {
  const project = projectA(context)
  await openProjectHome(context.page, project)
  const prompt = [
    'Environment check, do exactly this and nothing else:',
    '1. Call env_request once with packages ["r-omicwas"], environment "phi:r@1", reason "CRAN fallback acceptance".',
    '2. In the new environment run: Rscript -e \'library(omicwas); cat(exists("ctcisQTL"))\'',
    '3. If it prints TRUE reply with exactly CRAN_OK, otherwise reply CRAN_FAIL and the error.',
    'Do not use install.packages, do not download or re-implement the package.'
  ].join('\n')
  const answering = new AbortController()
  const answeredPromise = answerEnvironmentQuestions(context, answering.signal)
  let runId: string
  let terminal: Awaited<ReturnType<typeof waitForRunTerminal>>
  try {
    runId = await startObservedRun(
      context,
      () => submitHomePrompt(context.page, prompt, context.model),
      12
    )
    terminal = await waitForRunTerminal(context, runId)
  } finally {
    answering.abort()
  }
  const answered = await answeredPromise
  const finalShot = await saveScenarioScreenshot(
    context.page,
    context.reportDir,
    'cran-fallback-final'
  )
  const records = terminal.sessionId ? sessionLedgerRecords(context.home, terminal.sessionId) : []
  const runRecords = records.filter((item) => item.runId === runId)
  const envResults = runRecords.filter(
    (item) => item.type === 'tool_call_completed' && item.toolName === 'env_request'
  )
  const envOutputs = envResults.map((item) => String(item.output ?? ''))
  const fallbackUsed = envResults.some(
    (item) =>
      item.isError !== true && /built from CRAN source: omicwas/.test(String(item.output ?? ''))
  )
  const blockedInstall = runRecords.some(
    (item) =>
      item.type === 'tool_call_completed' &&
      /blocked unmanaged host package installation/.test(String(item.output ?? ''))
  )
  const reply = assistantTextForRun(records, runId)
  const loaded = /CRAN_OK/.test(reply)
  const passed =
    terminal.terminalEvent === 'run_completed' && fallbackUsed && loaded && envResults.length === 1
  return {
    passed,
    ...(passed
      ? {}
      : {
          reason: !fallbackUsed
            ? 'env_request did not report a CRAN source build for omicwas'
            : !loaded
              ? 'omicwas did not load in the new environment'
              : `run ended with ${terminal.terminalEvent}, env_request calls=${envResults.length}`
        }),
    evidence: [
      `sessionId=${terminal.sessionId ?? ''} runId=${runId} terminal=${terminal.terminalEvent}`,
      `env_request calls=${envResults.length} approvals answered=${answered.length} blockedInstall=${blockedInstall}`,
      ...envOutputs.map((text) => `env_request output: ${text.slice(0, 600)}`),
      `reply: ${reply.slice(-400)}`,
      `ledger tail: [${ledgerTailSummary(records, runId).join(' | ')}]`,
      `screenshot: ${finalShot}`
    ]
  }
}

const runners: Record<ScenarioName, (context: HarnessContext) => Promise<ScenarioOutcome>> = {
  'notebook-switch': notebookSwitch,
  'plan-mode': planMode,
  'switch-servers': switchServers,
  'remote-fork': remoteFork,
  'reconnect-return': reconnectReturn,
  'outside-read-approval': outsideReadApproval,
  'install-during-turn': installDuringTurn,
  'install-during-approval': installDuringApproval,
  'install-during-async-job': installDuringAsyncJob,
  'cran-fallback': cranFallback
}

export function runScenario(name: ScenarioName, context: HarnessContext): Promise<ScenarioOutcome> {
  return runners[name](context)
}
