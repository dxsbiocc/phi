import type { ProjectLocation } from '../../../shared/projectLocation'
import {
  fieldsFromMode,
  type SessionMode,
  type SessionModeFields,
  type WorkMode
} from '../../../shared/sessionMode'
import { validateSessionPermissionModeUpdate } from '../session/permission-mode-control'

const SESSION_MODES = new Set<SessionMode>(['auto', 'ask', 'plan', 'plan_execute', 'full'])
const WORK_MODES = new Set<WorkMode>(['auto', 'direct', 'plan', 'plan_execute'])

export function validateSessionMode(mode: unknown): SessionMode {
  if (typeof mode !== 'string' || !SESSION_MODES.has(mode as SessionMode)) {
    throw new Error('会话模式无效')
  }
  return mode as SessionMode
}

export function validateWorkMode(mode: unknown): WorkMode {
  if (typeof mode !== 'string' || !WORK_MODES.has(mode as WorkMode)) {
    throw new Error('任务模式无效')
  }
  return mode as WorkMode
}

export function validateSessionModeUpdate(
  mode: unknown,
  target: unknown,
  current: {
    path: string | null
    phiSessionId?: string
    sessionGeneration: number
    projectLocation?: ProjectLocation
  }
): SessionModeFields {
  const sessionMode = validateSessionMode(mode)
  const fields = fieldsFromMode(sessionMode)
  validateSessionPermissionModeUpdate(fields.permissionMode, target, current)
  return fields
}

export function validateWorkModeUpdate(
  mode: unknown,
  target: unknown,
  current: {
    path: string | null
    phiSessionId?: string
    sessionGeneration: number
    projectLocation?: ProjectLocation
  }
): WorkMode {
  const workMode = validateWorkMode(mode)
  validateSessionPermissionModeUpdate('auto', target, current)
  return workMode
}

export function planModeRequest(
  sessionId: string,
  workMode: SessionModeFields['workMode'],
  options?: { automatic?: boolean; hasUnfinishedPlan?: boolean }
): { sessionId: string; execute?: true } | undefined {
  if (options?.automatic || options?.hasUnfinishedPlan) return undefined
  if (workMode === 'plan') return { sessionId }
  if (workMode === 'plan_execute') return { sessionId, execute: true }
  return undefined
}

interface WorkModeCurrent {
  path: string | null
  phiSessionId?: string
  sessionGeneration: number
  projectLocation?: ProjectLocation
  permissionMode?: SessionModeFields['permissionMode']
  workMode: SessionModeFields['workMode']
}

export interface WorkModeActivity {
  hasActivePlanWork(sessionId: string): Promise<boolean>
  hasActiveAgentRuns(sessionId: string): Promise<boolean>
}

export interface WorkModeControlDeps<TCurrent extends WorkModeCurrent, TRecord> {
  state: {
    getCurrentSessionKey(): string
    getCurrentSessionPath(): string | undefined
    getCurrentCwd(): string
    setCurrentPermissionMode(mode: SessionModeFields['permissionMode']): void
    sessionPermissionModes: { set(key: string, mode: SessionModeFields['permissionMode']): void }
  }
  reads: { getCurrentSessionPayload(): TCurrent }
  identity: {
    resolveSessionKeyAlias(key: string): string
    getPhiSessionIdForKey(key: string): string | undefined
    findPhiManifestForSession(key: string, path: string, cwd: string): { sessionId: string } | null
  }
  lifecycle: {
    getLifecycleForKey(key: string): { advance(): TRecord }
    cleanupSessionRecord(record: TRecord, options: { cancelApprovals: boolean }): Promise<void>
  }
  status: {
    runnerGetActiveRun(sessionId: string): unknown
    activePromptEntries(): Array<[string, { phiSessionId: string }]>
    notifySessionChanged(): void
  }
  activity: WorkModeActivity
  updateManifest(sessionId: string, fields: Partial<SessionModeFields>): void
  pushSessionPolicy?(sessionId: string, cwd: string): void | Promise<void>
}

const ACTIVE_WORK_ERROR = '计划或后台智能体仍在运行，请先暂停或等待结束后再切换模式'

function currentPhiSessionId<TCurrent extends WorkModeCurrent, TRecord>(
  deps: WorkModeControlDeps<TCurrent, TRecord>
): string | undefined {
  const key = deps.state.getCurrentSessionKey()
  const path = deps.state.getCurrentSessionPath()
  return (
    deps.identity.getPhiSessionIdForKey(key) ??
    (path
      ? deps.identity.findPhiManifestForSession(key, path, deps.state.getCurrentCwd())?.sessionId
      : undefined)
  )
}

function hasImmediateActiveWork<TCurrent extends WorkModeCurrent, TRecord>(
  deps: WorkModeControlDeps<TCurrent, TRecord>,
  sessionId: string
): boolean {
  return Boolean(
    deps.status.runnerGetActiveRun(sessionId) ||
    deps.status.activePromptEntries().some(([, run]) => run.phiSessionId === sessionId)
  )
}

async function assertNoActiveWorkForModeChange<TCurrent extends WorkModeCurrent, TRecord>(
  deps: WorkModeControlDeps<TCurrent, TRecord>,
  sessionId: string
): Promise<void> {
  if (
    hasImmediateActiveWork(deps, sessionId) ||
    (await deps.activity.hasActivePlanWork(sessionId)) ||
    (await deps.activity.hasActiveAgentRuns(sessionId)) ||
    hasImmediateActiveWork(deps, sessionId) ||
    (await deps.activity.hasActivePlanWork(sessionId))
  ) {
    throw new Error(ACTIVE_WORK_ERROR)
  }
}

export function createWorkModeControl<TCurrent extends WorkModeCurrent, TRecord>(
  deps: WorkModeControlDeps<TCurrent, TRecord>
): {
  update(mode: unknown, target: unknown): Promise<TCurrent>
  updateWorkMode(mode: unknown, target: unknown): Promise<TCurrent>
} {
  return {
    update: async (mode, target) => {
      const current = deps.reads.getCurrentSessionPayload()
      const fields = validateSessionModeUpdate(mode, target, current)
      const sessionId = currentPhiSessionId(deps)
      if (!sessionId) throw new Error('会话模式只能用于 Phi 会话')
      const workModeChanged = fields.workMode !== current.workMode
      const permissionModeChanged =
        current.permissionMode === undefined || fields.permissionMode !== current.permissionMode
      if (workModeChanged) {
        await assertNoActiveWorkForModeChange(deps, sessionId)
        validateSessionModeUpdate(mode, target, deps.reads.getCurrentSessionPayload())
      }
      const key = deps.state.getCurrentSessionKey()
      deps.updateManifest(sessionId, fields)
      deps.state.setCurrentPermissionMode(fields.permissionMode)
      deps.state.sessionPermissionModes.set(
        deps.identity.resolveSessionKeyAlias(key),
        fields.permissionMode
      )
      if (workModeChanged) {
        const record = deps.lifecycle.getLifecycleForKey(key).advance()
        await deps.lifecycle.cleanupSessionRecord(record, { cancelApprovals: true })
      } else if (permissionModeChanged) {
        const cwd = deps.state.getCurrentCwd()
        if (deps.pushSessionPolicy) {
          await Promise.resolve(deps.pushSessionPolicy(sessionId, cwd)).catch(() => undefined)
        } else {
          await import('../session/session-policy-snapshot')
            .then(({ pushSessionToolPolicy }) => pushSessionToolPolicy(sessionId))
            .catch(() => undefined)
        }
      }
      deps.status.notifySessionChanged()
      return deps.reads.getCurrentSessionPayload()
    },
    updateWorkMode: async (mode, target) => {
      const current = deps.reads.getCurrentSessionPayload()
      const workMode = validateWorkModeUpdate(mode, target, current)
      const sessionId = currentPhiSessionId(deps)
      if (!sessionId) throw new Error('任务模式只能用于 Phi 会话')
      const workModeChanged = workMode !== current.workMode
      if (workModeChanged) {
        await assertNoActiveWorkForModeChange(deps, sessionId)
        validateWorkModeUpdate(mode, target, deps.reads.getCurrentSessionPayload())
      }
      const key = deps.state.getCurrentSessionKey()
      deps.updateManifest(sessionId, { workMode })
      if (workModeChanged) {
        const record = deps.lifecycle.getLifecycleForKey(key).advance()
        await deps.lifecycle.cleanupSessionRecord(record, { cancelApprovals: true })
      }
      deps.status.notifySessionChanged()
      return deps.reads.getCurrentSessionPayload()
    }
  }
}
