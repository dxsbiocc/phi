import { IPC } from '../../shared/ipcChannels'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { BrowserWindow } from 'electron'
import {
  BUILTIN_READ_ONLY_TOOL_CLASSIFICATIONS,
  decideToolPolicy,
  hasGlobalSecurityRules,
  type ToolClassification,
  type ToolPolicySnapshot
} from '../../shared/tool-policy'
import { writeAppLog } from './app-logger'
import { readAppSettings } from './app-settings'
import {
  stripLeadingBashOwnershipHeaders,
  stripLeadingPowershellOwnershipHeaders
} from './engine/phi-extension'
import type { InlineExtension } from './runtime/runtime-adapter'
import {
  clearSessionOutsideProjectGrants,
  describeOutsideProjectApproval,
  hasSessionOutsideProjectGrant,
  inferOutsideProjectDirectoryScope,
  isOutsideProjectFileWriteTool,
  listSessionOutsideProjectGrants,
  notifyOutsideProjectGrantChanged,
  onSessionOutsideProjectGrantChanged,
  sharedSessionOutsideProjectGrants,
  waitForOutsideProjectGrantSync,
  type OutsideProjectApprovalMetadata
} from './outside-project-session-grants'
import { isProtectedWritePath } from './engine/phi-extension/lib/trust-zones'

export {
  clearSessionOutsideProjectGrants,
  hasSessionOutsideProjectGrant,
  listSessionOutsideProjectGrants,
  onSessionOutsideProjectGrantChanged,
  waitForOutsideProjectGrantSync
}

export interface ToolApprovalResponseOptions {
  alwaysAllowInSession?: boolean
}

import type { ToolApprovalCapabilityMetadata } from '../../shared/capabilityApproval'

export type { ToolApprovalCapabilityMetadata }

export interface ToolApprovalRequest {
  requestId: string
  toolCallId?: string
  agentRunId?: string
  approvalDigest?: string
  sessionId?: string
  sessionPath?: string
  sessionGeneration?: number
  runId?: string
  cwd?: string
  projectName?: string
  toolName: string
  command?: string
  summary: string
  capabilityInstall?: ToolApprovalCapabilityMetadata
  policyVersion?: number
  policyReason?: string
  policyEnforcedByKernel?: boolean
  outsideProject?: OutsideProjectApprovalMetadata
  browser?: {
    origin: string
    action: 'click' | 'typeText' | 'scroll' | 'keypress'
    consequence: 'read' | 'write' | 'irreversible'
    reason: 'external_origin' | 'form_submission' | 'irreversible'
  }
}

type ApprovalWindow = BrowserWindow

interface CreateApprovalExtensionOptions {
  signal?: AbortSignal
  shouldGate?: () => boolean
  getWindow?: () => ApprovalWindow | null
  getContext?: (event: {
    approvalId?: string
    agentRunId?: string
    runId?: string
  }) => ToolApprovalContext | null
  validateRequest?: (event: {
    approvalId?: string
    agentRunId?: string
    runId?: string
  }) => { valid: true } | { valid: false; reason: string }
  /**
   * Extra gate for tools the host classifies per call (`skill_run`, script tools).
   * `exec` and `write` are approved like `bash`. `read` and `undefined` leave the
   * built-in risky-tool list unchanged.
   */
  classifyTool?: (
    toolName: string,
    input: Record<string, unknown>,
    meta?: { readonly kernelSessionId?: string }
  ) => 'exec' | 'read' | 'write' | undefined
  onApprovalRequested?: (request: ToolApprovalRequest) => void
  onApprovalResolved?: (
    request: ToolApprovalRequest,
    approved: boolean,
    input?: Record<string, unknown>,
    meta?: { readonly kernelSessionId?: string }
  ) => void
  onApprovalCancelled?: (request: ToolApprovalRequest) => void
}

interface PendingApproval {
  request: ToolApprovalRequest
  /** Only the window showing the request may answer it; null while no window shows it. */
  responder: unknown
  detachWindow: () => void
  settle: (decision: ApprovalDecision) => void
  promise: Promise<ApprovalDecision>
}

export interface ToolApprovalContext {
  sessionId: string
  sessionPath?: string
  sessionGeneration?: number
  runId: string
  cwd: string
  projectName?: string
  scopeNote?: string
  writeScopeNote?: string
}

interface ApprovalDecision {
  approved: boolean
  cancelled: boolean
}

const pendingApprovals = new Map<string, PendingApproval>()
const sessionOutsideProjectGrants = sharedSessionOutsideProjectGrants

// Without the instruction models retry the denied action or route around it.
export const TOOL_DENIED_REASON =
  '用户拒绝了该操作。不要重试，也不要改用其他工具或方式完成同一操作；请停下来询问用户希望如何继续。'

function summarizeSkillRun(input: Record<string, unknown>): string {
  const skill = typeof input.skill === 'string' ? input.skill : ''
  const script = typeof input.script === 'string' ? input.script : ''
  const args = Array.isArray(input.args)
    ? input.args.filter((item): item is string => typeof item === 'string')
    : []
  return [`${skill}/${script}`, ...args].join(' ')
}

function summarizeClassifiedToolCall(toolName: string, input: Record<string, unknown>): string {
  if (toolName === 'skill_run') return summarizeSkillRun(input)
  return JSON.stringify(input)
}

function displayShellCommand(toolName: 'bash' | 'powershell', command: string): string {
  const stripped =
    toolName === 'bash'
      ? stripLeadingBashOwnershipHeaders(command)
      : stripLeadingPowershellOwnershipHeaders(command)
  return stripped.trim().length > 0 ? stripped : command
}

function summarizeToolCall(toolName: string, input: Record<string, unknown>): string {
  if (toolName === 'bash' || toolName === 'powershell') {
    if (typeof input.command !== 'string') return JSON.stringify(input)
    return [
      displayShellCommand(toolName, input.command),
      ...(typeof input.cwd === 'string' ? [`cwd: ${input.cwd}`] : []),
      ...(typeof input.timeout === 'number' ? [`timeout: ${input.timeout}s`] : []),
      ...(input.env && typeof input.env === 'object' && !Array.isArray(input.env)
        ? [`env keys: ${Object.keys(input.env).sort().join(', ')}`]
        : [])
    ].join('\n')
  }
  if (toolName === 'write' || toolName === 'edit') {
    return typeof input.path === 'string' ? input.path : JSON.stringify(input)
  }
  if (toolName === 'eval' && typeof input.code === 'string') {
    return typeof input.language === 'string' ? `${input.language}\n${input.code}` : input.code
  }
  return JSON.stringify(input)
}

/** Bind an approval to every execution-affecting Bash argument, independent of key order. */
export function bashApprovalDigest(input: Record<string, unknown>): string {
  const env =
    input.env && typeof input.env === 'object' && !Array.isArray(input.env)
      ? Object.fromEntries(
          Object.entries(input.env).sort(([left], [right]) => left.localeCompare(right))
        )
      : input.env
  return createHash('sha256')
    .update(
      JSON.stringify({
        command: input.command,
        cwd: input.cwd,
        timeout: input.timeout,
        env,
        pty: input.pty,
        async: input.async
      })
    )
    .digest('hex')
}

/** A remote write approval is bound to both destination and exact UTF-8 content. */
export function writeApprovalDigest(input: Record<string, unknown>): string {
  return createHash('sha256')
    .update(JSON.stringify({ path: input.path, content: input.content, operation: 'write' }))
    .digest('hex')
}

export function editApprovalDigest(input: Record<string, unknown>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        path: input.path,
        old_string: input.old_string,
        new_string: input.new_string,
        replace_all: input.replace_all,
        operation: 'edit'
      })
    )
    .digest('hex')
}

function getActiveWindow(): BrowserWindow | null {
  return (
    BrowserWindow.getFocusedWindow() ??
    BrowserWindow.getAllWindows().find((window) => !window.isDestroyed()) ??
    null
  )
}

function isUsableWindow(window: ApprovalWindow | null): window is ApprovalWindow {
  return Boolean(window && !window.isDestroyed() && !window.webContents.isDestroyed?.())
}

const POLICY_UPDATED_DENY_REASON = 'policy_updated_deny'

function isPolicyUpdatedDenyAbort(signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false
  const reason: unknown = signal.reason
  if (reason === POLICY_UPDATED_DENY_REASON) return true
  return reason instanceof Error && reason.message === POLICY_UPDATED_DENY_REASON
}

function createAbortErrorMessage(signal: AbortSignal | undefined): string {
  if (isPolicyUpdatedDenyAbort(signal)) return '操作被策略拒绝'
  return signal?.aborted ? '操作已取消' : TOOL_DENIED_REASON
}

function notifyApprovalAutoDismissed(responder: unknown, requestId: string): void {
  const send =
    typeof responder === 'object' && responder !== null
      ? (responder as { send?: unknown }).send
      : undefined
  if (typeof send !== 'function') return
  try {
    send.call(responder, IPC.tool.approvalCancelled, requestId)
  } catch {
    // Window may have already closed; the pending request is already settled.
  }
}

function autoApproveMatchingOutsideProjectPendings(sessionId: string, responder: unknown): void {
  for (const other of [...pendingApprovals.values()]) {
    // Kernel-authoritative (`minor >= 5`) approvals are settled by the kernel via `session.policy.set`.
    if (other.request.policyVersion !== undefined || other.request.policyEnforcedByKernel === true)
      continue
    const outside = other.request.outsideProject
    if (
      other.responder !== responder ||
      other.request.sessionId !== sessionId ||
      !outside?.readOnly ||
      !sessionOutsideProjectGrants.isAllowed(
        sessionId,
        other.request.toolName,
        outside.path,
        other.request.cwd
      )
    ) {
      continue
    }
    other.settle({ approved: true, cancelled: false })
    notifyApprovalAutoDismissed(responder, other.request.requestId)
  }
}

function isExplicitPathString(value: string): boolean {
  return (
    value.length > 0 &&
    !value.includes('\0') &&
    !value.includes('\n') &&
    !value.includes('\r') &&
    (value.startsWith('/') || value.startsWith('~/') || value.startsWith('~\\') || /^[A-Za-z]:[\\/]/.test(value))
  )
}

const REUSABLE_EXTERNAL_WRITE_POLICY_REASONS: ReadonlySet<string> = new Set([
  'external_user_write',
  'outside_project'
])

function externalFileWriteTarget(request: Readonly<ToolApprovalRequest>): string | undefined {
  if (!isOutsideProjectFileWriteTool(request.toolName)) return undefined
  if (
    !request.policyReason ||
    !REUSABLE_EXTERNAL_WRITE_POLICY_REASONS.has(request.policyReason)
  ) {
    return undefined
  }
  if (request.outsideProject?.readOnly === true) return undefined
  const outsidePath = request.outsideProject?.path
  if (outsidePath && isExplicitPathString(outsidePath.trim())) return outsidePath.trim()
  if (request.policyReason === 'external_user_write' && isExplicitPathString(request.summary.trim())) {
    return request.summary.trim()
  }
  return undefined
}

function isProtectedExternalWriteTarget(
  request: Readonly<ToolApprovalRequest>,
  targetPath: string
): boolean {
  const agentDir = process.env.PI_CODING_AGENT_DIR || undefined
  return isProtectedWritePath(request.cwd ?? '', targetPath, agentDir)
}

function grantSessionOutsideDirectoryIfRequested(
  request: ToolApprovalRequest,
  approved: boolean,
  options: ToolApprovalResponseOptions | undefined
): string | undefined {
  if (!approved || !request.sessionId) return undefined
  if (
    options?.alwaysAllowInSession === true &&
    request.outsideProject?.readOnly &&
    request.outsideProject.directory
  ) {
    sessionOutsideProjectGrants.grant(request.sessionId, request.outsideProject.directory)
    return request.sessionId
  }
  const writeTarget = externalFileWriteTarget(request)
  if (writeTarget && !isProtectedExternalWriteTarget(request, writeTarget)) {
    // Grant exact file path only so approving one file edit never widens to its parent folder.
    sessionOutsideProjectGrants.grantWrite(request.sessionId, writeTarget, { cwd: request.cwd })
  }
  return undefined
}

export function resolveToolApproval(
  requestId: string,
  approved: boolean,
  responder: unknown,
  options?: ToolApprovalResponseOptions
): boolean {
  if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 256)
    return false
  if (typeof approved !== 'boolean') return false
  const pending = pendingApprovals.get(requestId)
  if (!pending || pending.responder !== responder) return false

  const grantedSessionId = grantSessionOutsideDirectoryIfRequested(
    pending.request,
    approved,
    options
  )
  if (grantedSessionId) {
    // Trigger policy push BEFORE settling pending approvals so downstream `approval.respond`
    // and tool continuation await the updated outside-project grant on the kernel.
    void notifyOutsideProjectGrantChanged(grantedSessionId, requestId)
  }
  pending.settle({ approved, cancelled: false })
  if (grantedSessionId) {
    autoApproveMatchingOutsideProjectPendings(grantedSessionId, responder)
  }
  return true
}

export function hasPendingToolApprovals(sessionId: string): boolean {
  for (const pending of pendingApprovals.values()) {
    if (pending.request.sessionId === sessionId) return true
  }
  return false
}

export function cancelToolApprovals(scope?: {
  requestId?: string
  sessionId?: string
  runId?: string
  toolCallId?: string
}): ToolApprovalRequest[] {
  const cancelled: ToolApprovalRequest[] = []
  for (const pending of [...pendingApprovals.values()]) {
    if (scope?.requestId && pending.request.requestId !== scope.requestId) continue
    if (scope?.sessionId && pending.request.sessionId !== scope.sessionId) continue
    if (scope?.runId && pending.request.runId !== scope.runId) continue
    if (scope?.toolCallId && pending.request.toolCallId !== scope.toolCallId) continue
    cancelled.push(pending.request)
    pending.settle({ approved: false, cancelled: true })
  }
  return cancelled
}

export function cancelPendingApprovalById(approvalId: string): ToolApprovalRequest | undefined {
  if (typeof approvalId !== 'string' || approvalId.length === 0 || approvalId.length > 256) {
    return undefined
  }
  const pending = pendingApprovals.get(approvalId)
  if (!pending) return undefined
  const responder = pending.responder
  pending.settle({ approved: false, cancelled: true })
  notifyApprovalAutoDismissed(responder, approvalId)
  writeAppLog({
    event: 'approval_ui_cancelled',
    sessionId: pending.request.sessionId,
    runId: pending.request.runId,
    metadata: {
      approvalId,
      stage: 'ui_cancel',
      reason: 'cancelled_by_id'
    }
  })
  return pending.request
}

/**
 * Shows a pending request in `window`. Losing that window does not cancel the request: the run
 * keeps waiting, and the next window to load receives it again.
 */
function showApproval(pending: PendingApproval, window: ApprovalWindow): void {
  pending.detachWindow()
  const responder = window.webContents
  pending.responder = responder
  const release = (): void => {
    pending.detachWindow()
    if (pending.responder === responder) pending.responder = null
  }
  pending.detachWindow = addWindowUnavailableListener(window, release)
  try {
    responder.send(IPC.tool.approvalRequested, pending.request)
  } catch {
    release()
  }
}

/** A newly loaded window takes over every approval still waiting for an answer. */
export function showPendingApprovals(window: ApprovalWindow): void {
  if (!isUsableWindow(window)) return
  for (const pending of pendingApprovals.values()) showApproval(pending, window)
}

function waitForApproval(
  request: ToolApprovalRequest,
  window: ApprovalWindow | null,
  signals: ReadonlyArray<AbortSignal | undefined>
): Promise<ApprovalDecision> {
  if (pendingApprovals.has(request.requestId)) {
    return Promise.resolve({ approved: false, cancelled: true })
  }
  let resolveDecision!: (decision: ApprovalDecision) => void
  const promise = new Promise<ApprovalDecision>((resolve) => {
    resolveDecision = resolve
  })
  let settled = false
  const cleanupFns: Array<() => void> = []

  const settle = (decision: ApprovalDecision): void => {
    if (settled) return
    settled = true
    pendingApprovals.delete(request.requestId)
    for (const cleanup of cleanupFns.splice(0)) {
      cleanup()
    }
    resolveDecision(decision)
  }

  const pending: PendingApproval = {
    request,
    responder: null,
    detachWindow: () => undefined,
    settle,
    promise
  }
  pendingApprovals.set(request.requestId, pending)
  cleanupFns.push(() => pending.detachWindow())

  for (const signal of signals) {
    if (!signal) continue
    if (signal.aborted) {
      settle({ approved: false, cancelled: true })
      return promise
    }
    const onAbort = (): void => {
      const responder = pending.responder
      settle({ approved: false, cancelled: true })
      notifyApprovalAutoDismissed(responder, request.requestId)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    cleanupFns.push(() => signal.removeEventListener('abort', onAbort))
  }

  if (isUsableWindow(window)) {
    showApproval(pending, window)
    writeAppLog({
      event: 'approval_ui_displayed',
      sessionId: request.sessionId,
      runId: request.runId,
      metadata: {
        approvalId: request.requestId,
        stage: 'ui_display',
        ...(request.agentRunId ? { agentRunId: request.agentRunId } : {})
      }
    })
  }
  return promise
}

export interface RequestToolApprovalOptions {
  signal?: AbortSignal
  getWindow?: () => ApprovalWindow | null
  requestId?: () => string
  context: ToolApprovalContext
  toolCallId: string
  browser: NonNullable<ToolApprovalRequest['browser']>
  onApprovalRequested?: (request: ToolApprovalRequest) => void
  onApprovalResolved?: (
    request: ToolApprovalRequest,
    approved: boolean,
    input?: Record<string, unknown>
  ) => void
  onApprovalCancelled?: (request: ToolApprovalRequest) => void
}

function safeBrowserApprovalMetadata(
  value: RequestToolApprovalOptions['browser']
): NonNullable<ToolApprovalRequest['browser']> | null {
  try {
    const parsed = new URL(value.origin)
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password ||
      parsed.origin !== value.origin ||
      !['click', 'typeText', 'scroll', 'keypress'].includes(value.action) ||
      !['read', 'write', 'irreversible'].includes(value.consequence) ||
      !['external_origin', 'form_submission', 'irreversible'].includes(value.reason)
    ) {
      return null
    }
    return { ...value }
  } catch {
    return null
  }
}

function browserApprovalSummary(browser: NonNullable<ToolApprovalRequest['browser']>): string {
  const actionLabels = {
    click: '点击',
    typeText: '输入文本',
    scroll: '滚动',
    keypress: '按键'
  }
  const consequenceLabels = {
    read: '读取/导航',
    write: '修改页面状态',
    irreversible: '不可逆操作'
  }
  const reasonLabels = {
    external_origin: '外部网站操作',
    form_submission: '提交表单',
    irreversible: '不可逆操作'
  }
  return [
    `来源：${browser.origin}`,
    `操作：${actionLabels[browser.action]}`,
    `影响：${consequenceLabels[browser.consequence]}`,
    `原因：${reasonLabels[browser.reason]}`
  ].join('\n')
}

export async function requestToolApproval(
  options: RequestToolApprovalOptions
): Promise<'approved' | 'denied' | 'cancelled'> {
  const browser = safeBrowserApprovalMetadata(options.browser)
  if (!browser || options.signal?.aborted) return 'cancelled'
  const window = options.getWindow ? options.getWindow() : getActiveWindow()
  const requestId = options.requestId ? options.requestId() : randomUUID()
  if (!requestId || requestId.length > 256 || pendingApprovals.has(requestId)) return 'cancelled'
  const request: ToolApprovalRequest = {
    requestId,
    toolCallId: options.toolCallId,
    sessionId: options.context.sessionId,
    ...(options.context.sessionPath ? { sessionPath: options.context.sessionPath } : {}),
    ...(typeof options.context.sessionGeneration === 'number'
      ? { sessionGeneration: options.context.sessionGeneration }
      : {}),
    runId: options.context.runId,
    cwd: options.context.cwd,
    ...(options.context.projectName ? { projectName: options.context.projectName } : {}),
    toolName: 'browser',
    summary: browserApprovalSummary(browser),
    browser
  }
  options.onApprovalRequested?.(request)
  const decision = await waitForApproval(request, window, [options.signal])
  if (decision.cancelled) options.onApprovalCancelled?.(request)
  else options.onApprovalResolved?.(request, decision.approved)
  return decision.cancelled ? 'cancelled' : decision.approved ? 'approved' : 'denied'
}

function normalizeRuntimeRequest(request: Readonly<ToolApprovalRequest>): ToolApprovalRequest {
  if (!request.outsideProject?.readOnly || request.outsideProject.directory) return { ...request }
  const directory = inferOutsideProjectDirectoryScope(request.outsideProject.path, {
    cwd: request.cwd
  })
  return {
    ...request,
    outsideProject: { ...request.outsideProject, ...(directory ? { directory } : {}) }
  }
}

/** Main-owned RPC requests retain their attested session/run identity in the existing UI. */
export async function requestRuntimeToolApproval(
  request: Readonly<ToolApprovalRequest>,
  signal: AbortSignal,
  getWindow: () => ApprovalWindow | null = getActiveWindow
): Promise<'approved' | 'denied' | 'cancelled'> {
  if (
    signal.aborted ||
    !request.requestId ||
    request.requestId.length > 256 ||
    !request.sessionId ||
    !request.runId ||
    pendingApprovals.has(request.requestId)
  )
    return 'cancelled'
  const outside = request.outsideProject
  if (
    outside?.readOnly &&
    sessionOutsideProjectGrants.isAllowed(
      request.sessionId,
      request.toolName,
      outside.path,
      request.cwd
    )
  )
    return 'approved'
  const writeTarget = externalFileWriteTarget(request)
  if (
    writeTarget &&
    !isProtectedExternalWriteTarget(request, writeTarget) &&
    sessionOutsideProjectGrants.isWriteAllowed(
      request.sessionId,
      request.toolName,
      writeTarget,
      request.cwd
    )
  )
    return 'approved'
  const decision = await waitForApproval(normalizeRuntimeRequest(request), getWindow(), [signal])
  if (decision.approved) {
    await waitForOutsideProjectGrantSync(request.sessionId)
  }
  return decision.cancelled ? 'cancelled' : decision.approved ? 'approved' : 'denied'
}

function addWindowUnavailableListener(window: ApprovalWindow, callback: () => void): () => void {
  const webContents = window.webContents
  const onUnavailable = (): void => callback()
  const onNavigation = (...args: unknown[]): void => {
    const isInPlace = args[2]
    const isMainFrame = args[3]
    if (isInPlace === true || isMainFrame === false) return
    callback()
  }

  window.once('closed', onUnavailable)
  webContents.once('destroyed', onUnavailable)
  webContents.once('render-process-gone', onUnavailable)
  webContents.on('did-start-navigation', onNavigation)

  return () => {
    window.removeListener('closed', onUnavailable)
    webContents.removeListener('destroyed', onUnavailable)
    webContents.removeListener('render-process-gone', onUnavailable)
    webContents.removeListener('did-start-navigation', onNavigation)
  }
}

function eventPolicyMetadata(event: unknown): {
  readonly policyVersion?: number
  readonly policyReason?: string
  readonly kernelAuthoritativeAsk: boolean
} {
  if (typeof event !== 'object' || event === null) {
    return { kernelAuthoritativeAsk: false }
  }
  const record = event as {
    policyVersion?: unknown
    policyReason?: unknown
    policyEnforcedByKernel?: unknown
  }
  const policyVersion =
    typeof record.policyVersion === 'number' &&
    Number.isInteger(record.policyVersion) &&
    record.policyVersion >= 1
      ? record.policyVersion
      : undefined
  const policyReason =
    typeof record.policyReason === 'string' && record.policyReason.length > 0
      ? record.policyReason
      : undefined
  return {
    ...(policyVersion !== undefined ? { policyVersion } : {}),
    ...(policyReason ? { policyReason } : {}),
    kernelAuthoritativeAsk: policyVersion !== undefined || record.policyEnforcedByKernel === true
  }
}

/**
 * Verified read-only Phi custom tools (`approval: 'read'`) used by the legacy `protocolMinor < 5`
 * local fallback so fail-closed `decideToolPolicy` does not spuriously prompt on known read-only
 * Phi tools while still failing closed on unknown or mutating tools.
 */
const LEGACY_PHI_READ_ONLY_TOOL_CLASSIFICATIONS: Readonly<Record<string, ToolClassification>> =
  Object.freeze({
    agent_status: 'read',
    agent_steer: 'read',
    agent_stop: 'read',
    agent_wait: 'read',
    ask_user_question: 'read',
    browser: 'read',
    capability_activate: 'read',
    capability_install: 'read',
    capability_search: 'read',
    check_environment: 'read',
    enter_plan_mode: 'read',
    env_build: 'read',
    env_diagnose: 'read',
    env_request: 'read',
    env_setup_wsl: 'read',
    find_skills: 'read',
    inspect_dataset: 'read',
    learn: 'read',
    lib_audit: 'read',
    lib_find: 'read',
    lib_list: 'read',
    notebook_list: 'read',
    notebook_read: 'read',
    palette_suggest: 'read',
    phi_decide: 'read',
    present_files: 'read',
    propose_plan_steps: 'read',
    render_blocks: 'read',
    resource_search: 'read',
    retry_plan_step: 'read',
    wrapper_inspect: 'read',
    wrapper_search: 'read',
    wrapper_status: 'read',
    wrapper_wait: 'read'
  })

/**
 * @deprecated Legacy fallback for kernels with `protocolMinor < 5` (or direct local unit tests).
 * Delegates to the shared pure `decideToolPolicy` engine so Local and SSH evaluate identical rules.
 * Remove once the minimum supported kernel protocol minor is >= 5.
 */
function evaluateLegacyLocalPolicy(input: {
  event: { toolName: string; input: Record<string, unknown> }
  classified: ToolClassification | undefined
  shouldGate?: () => boolean
  outsideProject?: string
  sessionId?: string
  cwd?: string
}): { readonly action: 'allow' | 'ask' | 'deny'; readonly reason: string } {
  const { event, classified, shouldGate, outsideProject, sessionId, cwd } = input
  const toolClassifications: Record<string, ToolClassification> = {
    ...BUILTIN_READ_ONLY_TOOL_CLASSIFICATIONS,
    ...LEGACY_PHI_READ_ONLY_TOOL_CLASSIFICATIONS,
    ...(classified ? { [event.toolName]: classified } : {})
  }
  const grantDirs = sessionId ? sessionOutsideProjectGrants.list(sessionId) : []
  const globalRules = readAppSettings().globalSecurityPolicy
  const snapshot: ToolPolicySnapshot = {
    version: 1,
    permissionMode: shouldGate && !shouldGate() ? 'auto' : 'ask',
    ...(cwd ? { projectRoot: cwd } : {}),
    toolClassifications,
    ...(grantDirs.length > 0
      ? {
          outsideProjectGrants: grantDirs.map((directory) => ({
            toolName: '*',
            directory,
            readOnly: true as const
          }))
        }
      : {}),
    ...(hasGlobalSecurityRules(globalRules) ? { globalRules } : {})
  }
  const decision = decideToolPolicy(snapshot, {
    toolName: event.toolName,
    input: event.input,
    ...(outsideProject ? { outsideProject } : {}),
    ...(cwd ? { cwd } : {}),
    // Legacy `minor < 5` kernels do not convey remote `planModeActive`; preserve pre-Wave-2
    // local:// and xd://propose pass-through for legacy fallback only.
    planModeActive: true,
    homeDir: homedir()
  })
  return { action: decision.action, reason: decision.reason }
}

function outsideProjectPath(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null) return undefined
  const path = (event as { outsideProject?: unknown }).outsideProject
  return typeof path === 'string' && path ? path : undefined
}

function eventApprovalMeta(event: unknown): { readonly kernelSessionId?: string } | undefined {
  if (typeof event !== 'object' || event === null) return undefined
  const kernelSessionId = (event as { kernelSessionId?: unknown }).kernelSessionId
  return typeof kernelSessionId === 'string' && kernelSessionId ? { kernelSessionId } : undefined
}

function approvalDigestFields(
  toolName: string,
  input: Record<string, unknown>
): Partial<Pick<ToolApprovalRequest, 'command' | 'approvalDigest'>> {
  if (toolName === 'bash' && typeof input.command === 'string') {
    return { command: input.command, approvalDigest: bashApprovalDigest(input) }
  }
  if (toolName === 'write' && typeof input.path === 'string' && typeof input.content === 'string') {
    return { approvalDigest: writeApprovalDigest(input) }
  }
  if (
    toolName === 'edit' &&
    typeof input.path === 'string' &&
    typeof input.old_string === 'string' &&
    typeof input.new_string === 'string'
  ) {
    return { approvalDigest: editApprovalDigest(input) }
  }
  return {}
}

function buildToolApprovalRequest(input: {
  event: {
    toolName: string
    input: Record<string, unknown>
    approvalId?: unknown
    toolCallId?: unknown
    agentRunId?: unknown
    runId?: unknown
  }
  classified: 'exec' | 'read' | 'write' | undefined
  context: ToolApprovalContext | null
  outsideMeta?: OutsideProjectApprovalMetadata
  policyVersion?: number
  policyReason?: string
  policyEnforcedByKernel?: boolean
}): ToolApprovalRequest {
  const {
    event,
    classified,
    context,
    outsideMeta,
    policyVersion,
    policyReason,
    policyEnforcedByKernel
  } = input
  const protocolApprovalId =
    typeof event.approvalId === 'string' &&
    event.approvalId.length > 0 &&
    event.approvalId.length <= 256
      ? event.approvalId
      : undefined
  return {
    requestId: protocolApprovalId ?? randomUUID(),
    ...(typeof event.toolCallId === 'string' ? { toolCallId: event.toolCallId } : {}),
    ...(typeof event.agentRunId === 'string' ? { agentRunId: event.agentRunId } : {}),
    ...(context
      ? {
          sessionId: context.sessionId,
          ...(context.sessionPath ? { sessionPath: context.sessionPath } : {}),
          ...(typeof context.sessionGeneration === 'number'
            ? { sessionGeneration: context.sessionGeneration }
            : {}),
          runId: context.runId,
          cwd: context.cwd,
          ...(context.projectName ? { projectName: context.projectName } : {})
        }
      : typeof event.runId === 'string' && event.runId
        ? { runId: event.runId }
        : {}),
    toolName: event.toolName,
    ...(policyVersion !== undefined ? { policyVersion } : {}),
    ...(policyReason ? { policyReason } : {}),
    ...(policyEnforcedByKernel ? { policyEnforcedByKernel: true } : {}),
    ...(outsideMeta ? { outsideProject: outsideMeta } : {}),
    ...approvalDigestFields(event.toolName, event.input),
    summary: [
      event.toolName === 'write' || event.toolName === 'edit'
        ? context?.writeScopeNote
        : context?.scopeNote,
      classified === 'exec' || classified === 'write'
        ? summarizeClassifiedToolCall(event.toolName, event.input)
        : summarizeToolCall(event.toolName, event.input)
    ]
      .filter(Boolean)
      .join('\n')
  }
}

// Gates local mutations, Composio execution/connection calls, and skill tools
// classified as exec or write on an explicit renderer approval. Read-only tools
// and script tools classified as read stay auto-approved. Used for projects whose
// permissionMode is 'ask' (see projects.ts).
export function createApprovalExtension(
  options: CreateApprovalExtensionOptions = {}
): InlineExtension {
  return {
    name: 'phi-tool-approval',
    hidden: true,
    factory: (pi) => {
      pi.on('tool_call', async (event, ctx) => {
        const approvalMeta = eventApprovalMeta(event)
        const policyMeta = eventPolicyMetadata(event)
        const classified = options.classifyTool?.(event.toolName, event.input, approvalMeta)
        // A call reaching outside the project is asked about in every permission mode.
        const outsideProject = outsideProjectPath(event)

        if (!policyMeta.kernelAuthoritativeAsk && !outsideProject) {
          // @deprecated Legacy fallback (`protocolMinor < 5`): evaluate locally before prompting.
          const legacyDecision = evaluateLegacyLocalPolicy({
            event,
            classified,
            shouldGate: options.shouldGate
          })
          if (legacyDecision.action === 'allow') return undefined
          if (legacyDecision.action === 'deny') {
            return { block: true, reason: `Policy denied (${legacyDecision.reason})` }
          }
        }

        if (options.signal?.aborted || ctx.signal?.aborted) {
          ;(ctx as { markCancelled?: () => void }).markCancelled?.()
          return {
            block: true,
            reason: createAbortErrorMessage(options.signal?.aborted ? options.signal : ctx.signal)
          }
        }

        const validation = options.validateRequest?.(event)
        if (validation && !validation.valid) {
          return { block: true, reason: validation.reason }
        }

        const context = options.getContext?.(event) ?? null
        const outsideMeta = outsideProject
          ? describeOutsideProjectApproval(event.toolName, outsideProject, context?.cwd)
          : undefined
        if (!policyMeta.kernelAuthoritativeAsk && outsideProject) {
          const legacyDecision = evaluateLegacyLocalPolicy({
            event,
            classified,
            shouldGate: options.shouldGate,
            outsideProject,
            sessionId: context?.sessionId,
            cwd: context?.cwd
          })
          if (legacyDecision.action === 'allow') return undefined
          if (legacyDecision.action === 'deny') {
            return { block: true, reason: `Policy denied (${legacyDecision.reason})` }
          }
        }

        const window = options.getWindow ? options.getWindow() : getActiveWindow()
        const request = buildToolApprovalRequest({
          event,
          classified,
          context,
          outsideMeta,
          ...(policyMeta.policyVersion !== undefined
            ? { policyVersion: policyMeta.policyVersion }
            : {}),
          ...(policyMeta.policyReason ? { policyReason: policyMeta.policyReason } : {}),
          ...(policyMeta.kernelAuthoritativeAsk ? { policyEnforcedByKernel: true } : {})
        })
        const existingPending = pendingApprovals.get(request.requestId)
        if (existingPending) {
          writeAppLog({
            event: 'approval_ui_duplicate_suppressed',
            sessionId: request.sessionId,
            runId: request.runId,
            metadata: {
              approvalId: request.requestId,
              stage: 'ui_display',
              reason: 'already_pending'
            }
          })
          const decision = await existingPending.promise
          if (decision.cancelled) (ctx as { markCancelled?: () => void }).markCancelled?.()
          return decision.approved
            ? undefined
            : {
                block: true,
                reason: createAbortErrorMessage(
                  options.signal?.aborted ? options.signal : ctx.signal
                )
              }
        }
        options.onApprovalRequested?.(request)
        const decision = await waitForApproval(request, window, [options.signal, ctx.signal])
        if (decision.approved && request.sessionId) {
          await waitForOutsideProjectGrantSync(request.sessionId)
        }
        if (decision.cancelled) {
          ;(ctx as { markCancelled?: () => void }).markCancelled?.()
          const cancelledByUserStop =
            Boolean(options.signal?.aborted) && !isPolicyUpdatedDenyAbort(options.signal)
          if (
            !cancelledByUserStop &&
            (isPolicyUpdatedDenyAbort(options.signal) || isPolicyUpdatedDenyAbort(ctx.signal))
          ) {
            options.onApprovalResolved?.(request, false, event.input, approvalMeta)
          } else {
            options.onApprovalCancelled?.(request)
          }
        } else {
          options.onApprovalResolved?.(request, decision.approved, event.input, approvalMeta)
        }

        return decision.approved
          ? undefined
          : {
              block: true,
              reason: createAbortErrorMessage(options.signal?.aborted ? options.signal : ctx.signal)
            }
      })
    }
  }
}
