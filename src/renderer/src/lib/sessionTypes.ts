import type { ProjectLocation } from '../../../shared/projectLocation'
import type { ManualCompactionTarget } from '../../../shared/contextUsageTypes'
import type { PromptImageInput } from '../../../shared/promptImageTypes'
import type { SessionMode, WorkMode } from '../../../shared/sessionMode'
import type { SessionHistoryCursor } from '../../../shared/sessionHistoryTypes'

export type SessionStatus =
  | 'idle'
  | 'queued'
  | 'running'
  | 'needs_approval'
  | 'needs_input'
  | 'failed'
  | 'completed_unread'
export type UnreadKind = 'completed' | 'failed' | 'approval' | 'input'
export type LastRunOutcome = 'completed' | 'failed' | 'interrupted' | 'stopped'

export interface SessionRuntimeState {
  status: SessionStatus
  unreadKind: UnreadKind | null
  lastRunOutcome?: LastRunOutcome
  currentRunId?: string
  currentRunStartedAt?: string
  queuePosition?: number
  lastActivityAt?: string
}

export interface SessionSummary extends SessionRuntimeState {
  path: string
  id: string
  name?: string
  created: string
  modified: string
  messageCount: number
  firstMessage: string
  phiSessionId?: string
  legacyRemoteSession?: boolean
  backgroundRunning?: boolean
  backgroundStartedAt?: string
}

export interface SessionSwitchResult extends SessionRuntimeState {
  path: string
  phiSessionId?: string
  cwd: string
  displayCwd?: string
  projectId?: string
  projectLocation?: ProjectLocation
  legacyRemoteSession?: boolean
  sessionGeneration: number
  permissionMode: PermissionMode
  workMode?: WorkMode
  messages: unknown[]
  historyPage?: SessionHistoryCursor
}

export interface CurrentSession extends SessionRuntimeState {
  path: string | null
  phiSessionId?: string
  name?: string
  cwd: string
  displayCwd?: string
  projectId?: string
  projectLocation?: ProjectLocation
  legacyRemoteSession?: boolean
  sessionGeneration: number
  permissionMode: PermissionMode
  workMode?: WorkMode
  messages?: unknown[]
}

export interface PromptSuccessResult {
  path: string | null
  phiSessionId?: string
  sessionGeneration: number
  userMessageEventId?: string
}

export type PromptResult = PromptSuccessResult

export interface PromptTarget {
  path: string | null
  phiSessionId?: string
  cwd: string
  sessionGeneration: number
  suppressUserMessageEvent?: boolean
  retryUserMessageId?: string
  followUp?: boolean
  images?: PromptImageInput[]
}

export type PermissionMode = 'auto' | 'ask' | 'full'

export interface SessionModeRendererApi {
  updateCurrentSessionMode: (
    mode: SessionMode,
    target: ManualCompactionTarget
  ) => Promise<CurrentSession>
  updateCurrentSessionWorkMode: (
    workMode: WorkMode,
    target: ManualCompactionTarget
  ) => Promise<CurrentSession>
}

export interface ToolApprovalCapabilityMetadata {
  kind: 'plugin' | 'wrapper' | 'mcp' | 'skill' | 'external_skill'
  action: 'install' | 'enable'
}

export interface ToolApprovalRequest {
  requestId: string
  agentRunId?: string
  sessionId?: string
  sessionPath?: string
  sessionGeneration?: number
  runId?: string
  cwd?: string
  projectName?: string
  toolName: string
  summary: string
  capabilityInstall?: ToolApprovalCapabilityMetadata
  browser?: {
    origin: string
    action: 'click' | 'typeText' | 'scroll' | 'keypress'
    consequence: 'read' | 'write' | 'irreversible'
    reason: 'external_origin' | 'form_submission' | 'irreversible'
  }
}
