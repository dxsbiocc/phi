import type { AgentRunFinishedEvent } from '../shared/agentRunNotice'
import { greekSymbolForRunName } from '../shared/agentAvatar'
import {
  formatCapabilityApprovalLabel,
  isToolApprovalCapabilityMetadata,
  type ToolApprovalCapabilityMetadata
} from '../shared/capabilityApproval'
import { normalizeUiLanguage, type UiLanguage } from '../shared/uiLanguage'
import { formatWrapperRunDuration, type WrapperRunFinishedEvent } from '../shared/wrapperRunNotice'
import type { PhiSessionManifest, StoredSessionEvent } from './agent/session/session-store'

export interface DesktopNotificationPayload {
  title: string
  body: string
  sessionId?: string
}

export interface DesktopNotificationControllerDeps {
  isAppFocused: () => boolean
  getUiLanguage: () => UiLanguage
  findSession: (sessionId: string) => Pick<PhiSessionManifest, 'projectId' | 'title'> | null
  getProjectName: (projectId: string) => string | undefined
  isSessionRunning: (sessionId: string) => boolean
  hasPendingApproval: (sessionId: string) => boolean
  hasPendingWakeup: (sessionId: string) => boolean
  hasUnfinishedPlan?: (sessionId: string) => boolean
  showOsNotification: (notification: DesktopNotificationPayload) => void
}

interface SessionScope {
  scope: string
  secondaryTitle?: string
}

const TITLE_PREVIEW_LIMIT = 50
const ACTION_PREVIEW_LIMIT = 110
const ERROR_PREVIEW_LIMIT = 140
const MAX_NOTIFIED_IDS = 128

function preview(value: string | undefined, limit: number): string | undefined {
  if (!value) return undefined
  const flat = value.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function durationTextFromSeconds(seconds: number, language: UiLanguage): string | undefined {
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined
  const formatted = formatWrapperRunDuration(Math.round(seconds), language)
  return language === 'en' ? `Elapsed ${formatted}` : `用时 ${formatted}`
}

function durationTextFromMs(durationMs: unknown, language: UiLanguage): string | undefined {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 1000) {
    return undefined
  }
  return durationTextFromSeconds(Math.round(durationMs / 1000), language)
}

function resolveSessionScope(
  sessionId: string | undefined,
  deps: Pick<DesktopNotificationControllerDeps, 'findSession' | 'getProjectName'>
): SessionScope {
  if (!sessionId) return { scope: 'Phi' }
  const manifest = deps.findSession(sessionId)
  const projectName = manifest?.projectId
    ? preview(deps.getProjectName(manifest.projectId), TITLE_PREVIEW_LIMIT)
    : undefined
  const sessionTitle = preview(manifest?.title, TITLE_PREVIEW_LIMIT)
  if (projectName) {
    return {
      scope: projectName,
      secondaryTitle: sessionTitle && sessionTitle !== projectName ? sessionTitle : undefined
    }
  }
  return sessionTitle ? { scope: sessionTitle } : { scope: 'Phi' }
}

function formatApprovalAction(
  toolName: string | undefined,
  summary: string | undefined,
  language: UiLanguage,
  capabilityInstall?: ToolApprovalCapabilityMetadata
): string {
  const capabilityLabel = toolName
    ? formatCapabilityApprovalLabel(toolName, summary, language, capabilityInstall)
    : undefined
  const cleanTool = preview(capabilityLabel ?? toolName, 40)
  const cleanSummary = preview(summary, ACTION_PREVIEW_LIMIT)
  if (cleanTool && cleanSummary) {
    if (cleanSummary.toLowerCase().startsWith(cleanTool.toLowerCase())) return cleanSummary
    return `${cleanTool}: ${cleanSummary}`
  }
  if (cleanSummary) return cleanSummary
  if (cleanTool) {
    return language === 'en'
      ? `Waiting for approval to run ${cleanTool}`
      : `等待批准执行 ${cleanTool}`
  }
  return language === 'en' ? 'Waiting for your approval to continue' : '等待您的批准后继续'
}

function formatWrapperFailureReason(event: WrapperRunFinishedEvent, language: UiLanguage): string {
  if (event.failureSummary) {
    return preview(event.failureSummary, ERROR_PREVIEW_LIMIT) ?? event.failureSummary
  }
  if (event.missingOutputs && event.missingOutputs.length > 0) {
    const joined = event.missingOutputs.join(language === 'en' ? ', ' : '、')
    return preview(
      language === 'en' ? `Missing expected outputs: ${joined}` : `缺少预期输出：${joined}`,
      ERROR_PREVIEW_LIMIT
    )!
  }
  if (event.exitCode !== undefined) {
    return language === 'en' ? `Exit code ${event.exitCode}` : `退出码 ${event.exitCode}`
  }
  return language === 'en' ? 'Run failed with an error' : '运行出现错误'
}

function formatApprovalNotification(
  sessionId: string,
  record: Record<string, unknown>,
  ctx: SessionScope,
  language: UiLanguage
): DesktopNotificationPayload {
  const capabilityInstall = isToolApprovalCapabilityMetadata(record.capabilityInstall)
    ? record.capabilityInstall
    : undefined
  const actionLine = formatApprovalAction(
    optionalString(record, 'toolName'),
    optionalString(record, 'summary'),
    language,
    capabilityInstall
  )
  const lines = ctx.secondaryTitle ? [actionLine, ctx.secondaryTitle] : [actionLine]
  return {
    title: language === 'en' ? `${ctx.scope} · Approval needed` : `${ctx.scope} · 需要批准`,
    body: lines.join('\n'),
    sessionId
  }
}

function formatInputNotification(
  sessionId: string,
  record: Record<string, unknown>,
  ctx: SessionScope,
  language: UiLanguage
): DesktopNotificationPayload {
  const message =
    preview(optionalString(record, 'message'), ACTION_PREVIEW_LIMIT) ??
    (language === 'en' ? 'Waiting for your response to continue' : '等待您的确认后继续')
  const lines = ctx.secondaryTitle ? [message, ctx.secondaryTitle] : [message]
  return {
    title: language === 'en' ? `${ctx.scope} · Input needed` : `${ctx.scope} · 需要确认`,
    body: lines.join('\n'),
    sessionId
  }
}

function formatCompletedNotification(
  sessionId: string,
  record: Record<string, unknown>,
  ctx: SessionScope,
  language: UiLanguage
): DesktopNotificationPayload {
  const duration = durationTextFromMs(record.durationMs, language)
  const summaryLine =
    [ctx.secondaryTitle, duration].filter(Boolean).join(' · ') ||
    (language === 'en' ? 'Task finished' : '任务已完成')
  return {
    title: language === 'en' ? `${ctx.scope} · Completed` : `${ctx.scope} · 执行完成`,
    body: summaryLine,
    sessionId
  }
}

function formatFailedNotification(
  sessionId: string,
  record: Record<string, unknown>,
  ctx: SessionScope,
  language: UiLanguage
): DesktopNotificationPayload {
  const reason =
    preview(optionalString(record, 'errorMessage'), ERROR_PREVIEW_LIMIT) ??
    (language === 'en' ? 'Run failed with an error' : '运行出现错误')
  const metaLine = [ctx.secondaryTitle, durationTextFromMs(record.durationMs, language)]
    .filter(Boolean)
    .join(' · ')
  const lines = metaLine ? [reason, metaLine] : [reason]
  return {
    title: language === 'en' ? `${ctx.scope} · Failed` : `${ctx.scope} · 执行失败`,
    body: lines.join('\n'),
    sessionId
  }
}

function formatBackgroundAgentNotification(
  event: AgentRunFinishedEvent,
  sessionId: string | undefined,
  ctx: SessionScope,
  language: UiLanguage
): DesktopNotificationPayload {
  const displayName = greekSymbolForRunName(event.agent) ?? event.agent
  const duration = durationTextFromSeconds(event.elapsedSeconds, language)
  const target = sessionId ? { sessionId } : {}
  if (event.state === 'error') {
    const reason =
      preview(event.error, ERROR_PREVIEW_LIMIT) ??
      (language === 'en' ? 'Background task failed' : '后台任务执行失败')
    const meta = [ctx.secondaryTitle, duration].filter(Boolean).join(' · ')
    return {
      title:
        language === 'en'
          ? `${ctx.scope} · ${displayName} failed`
          : `${ctx.scope} · ${displayName} 执行失败`,
      body: meta ? `${reason}\n${meta}` : reason,
      ...target
    }
  }
  const taskFallback = ctx.scope === 'Phi' ? preview(event.task, 60) : undefined
  const meta =
    [ctx.secondaryTitle ?? taskFallback, duration].filter(Boolean).join(' · ') ||
    (language === 'en' ? 'Task finished' : '任务已完成')
  return {
    title:
      language === 'en'
        ? `${ctx.scope} · ${displayName} completed`
        : `${ctx.scope} · ${displayName} 执行完成`,
    body: meta,
    ...target
  }
}

function formatBackgroundWrapperNotification(
  event: WrapperRunFinishedEvent,
  sessionId: string | undefined,
  ctx: SessionScope,
  language: UiLanguage
): DesktopNotificationPayload {
  const duration = durationTextFromSeconds(event.elapsedSeconds, language)
  const target = sessionId ? { sessionId } : {}

  if (event.researchQc?.disposition === 'needs_input') {
    const question =
      preview(event.researchQc.question.question, ACTION_PREVIEW_LIMIT) ??
      (language === 'en' ? 'Input needed before analysis' : '分析前需要您确认')
    return {
      title: language === 'en' ? `${ctx.scope} · Input needed` : `${ctx.scope} · 需要确认`,
      body: ctx.secondaryTitle ? `${question}\n${ctx.secondaryTitle}` : question,
      ...target
    }
  }
  if (event.state === 'failed') {
    const reason = formatWrapperFailureReason(event, language)
    const meta = [ctx.secondaryTitle, duration].filter(Boolean).join(' · ')
    return {
      title:
        language === 'en'
          ? `${ctx.scope} · ${event.wrapperId} failed`
          : `${ctx.scope} · ${event.wrapperId} 执行失败`,
      body: meta ? `${reason}\n${meta}` : reason,
      ...target
    }
  }
  const meta =
    [ctx.secondaryTitle, duration].filter(Boolean).join(' · ') ||
    (language === 'en' ? 'Run completed' : '运行已完成')
  return {
    title:
      language === 'en'
        ? `${ctx.scope} · ${event.wrapperId} completed`
        : `${ctx.scope} · ${event.wrapperId} 执行完成`,
    body: meta,
    ...target
  }
}

function claimBoundedId(set: Set<string>, id: string | undefined): boolean {
  if (!id) return true
  if (set.has(id)) return false
  set.add(id)
  if (set.size > MAX_NOTIFIED_IDS) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  return true
}

function buildSessionEventNotification(
  sessionId: string,
  event: StoredSessionEvent,
  deps: DesktopNotificationControllerDeps,
  dedup: { approvals: Set<string>; interactions: Set<string> }
): DesktopNotificationPayload | null {
  const language = normalizeUiLanguage(deps.getUiLanguage())
  const record = event as unknown as Record<string, unknown>
  const ctx = resolveSessionScope(sessionId, deps)

  if (event.type === 'approval_requested') {
    if (!claimBoundedId(dedup.approvals, optionalString(record, 'approvalId'))) return null
    return formatApprovalNotification(sessionId, record, ctx, language)
  }
  if (event.type === 'input_requested') {
    if (!claimBoundedId(dedup.interactions, optionalString(record, 'interactionId'))) return null
    return formatInputNotification(sessionId, record, ctx, language)
  }
  if (event.type === 'run_completed') {
    if (
      deps.hasPendingApproval(sessionId) ||
      deps.hasPendingWakeup(sessionId) ||
      deps.hasUnfinishedPlan?.(sessionId) === true
    ) {
      return null
    }
    return formatCompletedNotification(sessionId, record, ctx, language)
  }
  if (event.type === 'run_failed') {
    return formatFailedNotification(sessionId, record, ctx, language)
  }
  return null
}

export function createDesktopNotificationController(deps: DesktopNotificationControllerDeps): {
  notifySessionEvent: (sessionId: string, event: StoredSessionEvent) => void
  notifyBackgroundAgentFinished: (
    event: AgentRunFinishedEvent,
    origin: { phiSessionId: string; cwd: string } | undefined
  ) => void
  notifyBackgroundWrapperFinished: (
    event: WrapperRunFinishedEvent,
    origin: { phiSessionId: string; cwd: string } | undefined
  ) => void
} {
  const dedup = { approvals: new Set<string>(), interactions: new Set<string>() }

  function deliver(notification: DesktopNotificationPayload | null): void {
    if (!notification || deps.isAppFocused()) return
    try {
      deps.showOsNotification(notification)
    } catch {
      // Notifications are best-effort (unsupported platform, permission denied).
    }
  }

  function isSessionBusyOrWaking(sessionId: string | undefined): boolean {
    if (!sessionId) return false
    return (
      deps.isSessionRunning(sessionId) ||
      deps.hasPendingWakeup(sessionId) ||
      deps.hasUnfinishedPlan?.(sessionId) === true
    )
  }

  function notifySessionEvent(sessionId: string, event: StoredSessionEvent): void {
    try {
      if (deps.isAppFocused()) return
      deliver(buildSessionEventNotification(sessionId, event, deps, dedup))
    } catch {
      // Desktop notifications are best-effort and must never break session settlement.
    }
  }

  function notifyBackgroundAgentFinished(
    event: AgentRunFinishedEvent,
    origin: { phiSessionId: string; cwd: string } | undefined
  ): void {
    try {
      if (event.state === 'cancelled' || deps.isAppFocused()) return
      if (isSessionBusyOrWaking(origin?.phiSessionId)) return
      const language = normalizeUiLanguage(deps.getUiLanguage())
      const ctx = resolveSessionScope(origin?.phiSessionId, deps)
      deliver(formatBackgroundAgentNotification(event, origin?.phiSessionId, ctx, language))
    } catch {
      // Desktop notifications are best-effort and must never break background run handling.
    }
  }

  function notifyBackgroundWrapperFinished(
    event: WrapperRunFinishedEvent,
    origin: { phiSessionId: string; cwd: string } | undefined
  ): void {
    try {
      if (event.state === 'cancelled' || deps.isAppFocused()) return
      if (isSessionBusyOrWaking(origin?.phiSessionId)) return
      const language = normalizeUiLanguage(deps.getUiLanguage())
      const ctx = resolveSessionScope(origin?.phiSessionId, deps)
      deliver(formatBackgroundWrapperNotification(event, origin?.phiSessionId, ctx, language))
    } catch {
      // Desktop notifications are best-effort and must never break wrapper completion handling.
    }
  }

  return {
    notifySessionEvent,
    notifyBackgroundAgentFinished,
    notifyBackgroundWrapperFinished
  }
}

export interface OsNotificationInstance {
  on(event: 'close' | 'failed' | 'click', listener: () => void): unknown
  show(): void
}

export interface OsNotificationCtor {
  new (options: { title: string; body: string }): OsNotificationInstance
  isSupported(): boolean
}

export interface DesktopNotificationWindow {
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
  isDestroyed(): boolean
  webContents: {
    isLoading(): boolean
    once(event: 'did-finish-load', listener: () => void): unknown
  }
}

export interface DesktopNotificationPresenterDeps<W extends DesktopNotificationWindow> {
  Notification: OsNotificationCtor
  getActiveWindow: () => W | null
  createWindow: () => void
  focusSession: (window: W, sessionId: string) => void
  maxRetained?: number
}

export function createDesktopNotificationPresenter<W extends DesktopNotificationWindow>(
  deps: DesktopNotificationPresenterDeps<W>
): (notification: DesktopNotificationPayload) => void {
  const active = new Set<OsNotificationInstance>()
  const maxRetained = deps.maxRetained ?? 32
  return ({ title, body, sessionId }) => {
    if (!deps.Notification.isSupported()) return
    const notification = new deps.Notification({ title, body })
    active.add(notification)
    if (active.size > maxRetained) {
      const oldest = active.values().next().value
      if (oldest) active.delete(oldest)
    }
    const release = (): void => {
      active.delete(notification)
    }
    notification.on('close', release)
    notification.on('failed', release)
    notification.on('click', () => {
      release()
      let window = deps.getActiveWindow()
      let created = false
      if (!window) {
        deps.createWindow()
        window = deps.getActiveWindow()
        created = true
      }
      if (!window) return
      const targetWindow = window
      if (targetWindow.isMinimized()) targetWindow.restore()
      targetWindow.show()
      targetWindow.focus()
      if (!sessionId) return
      if (created || targetWindow.webContents.isLoading()) {
        targetWindow.webContents.once('did-finish-load', () => {
          if (!targetWindow.isDestroyed()) deps.focusSession(targetWindow, sessionId)
        })
        return
      }
      deps.focusSession(targetWindow, sessionId)
    })
    notification.show()
  }
}
