import {
  sanitizeContextUsageSnapshot,
  type ContextUsageSnapshot,
  type CurrentContextUsage
} from '../../../shared/contextUsageTypes'
import type { ProjectLocation } from '../../../shared/projectLocation'
import type { WorkMode } from '../../../shared/sessionMode'
import type { PermissionMode } from '../projects'
import type { CreateAgentSessionResult } from '../runtime/runtime-adapter'
import { persistSessionContextUsage } from './context-usage-persistence'
import type { PhiSessionManifest } from './session-store'
import {
  isStaleSessionError,
  type SessionLifecycle,
  type SessionSnapshot
} from './session-lifecycle'
import type { LastRunOutcome, SessionStatus, UnreadKind } from './session-store'
import { readPhiTimelineMessages } from './phi-timeline-messages'

export type CurrentSessionPayload = {
  path: string | null
  phiSessionId?: string
  /** Saved conversation title. Absent until a title is stored on the session. */
  name?: string
  cwd: string
  displayCwd: string
  projectId?: string
  projectLocation?: ProjectLocation
  legacyRemoteSession?: boolean
  sessionGeneration: number
  permissionMode: PermissionMode
  workMode: WorkMode
  status: SessionStatus
  unreadKind: UnreadKind | null
  lastRunOutcome?: LastRunOutcome
  currentRunId?: string
  currentRunStartedAt?: string
  queuePosition?: number
  lastActivityAt?: string
}

export interface CurrentContextUsageOptions {
  getCurrentPayload: () => CurrentSessionPayload
  getCurrentSessionKey: () => string
  getCurrentSessionPath: () => string | undefined
  getCurrentCwd: () => string
  getCurrentPermissionMode: () => PermissionMode
  findPhiManifestForSession: (
    sessionKey: string,
    path: string | undefined,
    cwd: string
  ) => PhiSessionManifest | null
  runtimeSessionPathForSnapshot: (
    sessionKey: string,
    snapshot: SessionSnapshot
  ) => string | undefined
  getCurrentLifecycle: () => SessionLifecycle<CreateAgentSessionResult>
  getAgentSession: (
    sessionKey: string,
    snapshot: SessionSnapshot
  ) => Promise<CreateAgentSessionResult>
  persistContextUsage?: (phiSessionId: string, usage: ContextUsageSnapshot) => void
}

export interface CurrentSessionPayloadMessagesOptions {
  getCurrentPayload: () => CurrentSessionPayload
  getCurrentSessionKey: () => string
  getPhiSessionIdForKey: (sessionKey: string) => string | undefined
  getCurrentLifecycle: () => SessionLifecycle<CreateAgentSessionResult>
  getCurrentResolvedSession: () => Promise<CreateAgentSessionResult | null>
}

async function getCurrentResolvedSessionIfReady(
  getCurrentLifecycle: () => SessionLifecycle<CreateAgentSessionResult>
): Promise<CreateAgentSessionResult | null> {
  const lifecycle = getCurrentLifecycle()
  const record = lifecycle.currentRecord
  if (!record) return null

  const pending = Symbol('pending')
  try {
    const result = await Promise.race([record.promise, Promise.resolve(pending)])
    if (result === pending) return null
    return lifecycle.isCurrent(record) ? result : null
  } catch (error) {
    if (!isStaleSessionError(error)) {
      throw error
    }
    return null
  }
}

/** Never waits for a session still being created: a remote one can take minutes to connect. */
export async function readCurrentThinkingLevel<TLevel>(
  getCurrentLifecycle: () => SessionLifecycle<CreateAgentSessionResult>,
  readStoredLevel: () => TLevel
): Promise<TLevel> {
  const current = await getCurrentResolvedSessionIfReady(getCurrentLifecycle)
  return current ? (current.session.thinkingLevel as TLevel) : readStoredLevel()
}

function hasContextUsageSource(
  options: CurrentContextUsageOptions,
  sessionKey: string,
  snapshot: SessionSnapshot,
  manifest: PhiSessionManifest | null,
  remote: boolean
): boolean {
  return Boolean(
    options.runtimeSessionPathForSnapshot(sessionKey, snapshot) ||
    manifest?.kernelRuntimeRef ||
    (remote && manifest?.runtimeRef)
  )
}

const REMOTE_CONTEXT_USAGE_TIMEOUT_MS = 5_000

function isLegacyRemoteSessionBusy(
  manifest: PhiSessionManifest | null,
  remote: boolean,
  status: SessionStatus
): boolean {
  const legacyRemote = remote && !manifest?.kernelRuntimeRef && Boolean(manifest?.runtimeRef)
  return (
    legacyRemote &&
    (status === 'queued' ||
      status === 'running' ||
      status === 'needs_approval' ||
      status === 'needs_input')
  )
}

async function readContextUsageWithTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Remote context usage request timed out'))
        }, timeoutMs)
        timer.unref?.()
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function isSameContextIdentity(
  latest: CurrentSessionPayload,
  identity: { sessionPath: string | null; phiSessionId: string | null; sessionGeneration: number }
): boolean {
  return (
    latest.path === identity.sessionPath &&
    (latest.phiSessionId ?? null) === identity.phiSessionId &&
    latest.sessionGeneration === identity.sessionGeneration
  )
}

async function readKernelBackedRemoteContextUsage(
  options: CurrentContextUsageOptions
): Promise<CurrentContextUsage['usage']> {
  try {
    const result = await readContextUsageWithTimeout(
      getCurrentResolvedSessionIfReady(options.getCurrentLifecycle),
      REMOTE_CONTEXT_USAGE_TIMEOUT_MS
    )
    if (!result) return null
    return await readContextUsageWithTimeout(
      result.session.getContextUsage(),
      REMOTE_CONTEXT_USAGE_TIMEOUT_MS
    )
  } catch {
    return null
  }
}

async function readLiveContextUsage(input: {
  options: CurrentContextUsageOptions
  sessionKey: string
  snapshot: SessionSnapshot
  remote: boolean
  kernelBackedRemote: boolean
  hasPersistedUsage: boolean
}): Promise<ContextUsageSnapshot | null> {
  const { options, sessionKey, snapshot, remote, kernelBackedRemote, hasPersistedUsage } = input
  if (kernelBackedRemote) {
    return readKernelBackedRemoteContextUsage(options)
  }
  if (remote) {
    const result = await getCurrentResolvedSessionIfReady(options.getCurrentLifecycle)
    return result ? result.session.getContextUsage() : null
  }
  try {
    const result = await options.getAgentSession(sessionKey, snapshot)
    return result ? await result.session.getContextUsage() : null
  } catch (error) {
    if (hasPersistedUsage) return null
    throw error
  }
}

function resolveAndPersistUsage(
  options: CurrentContextUsageOptions,
  identity: { sessionPath: string | null; phiSessionId: string | null; sessionGeneration: number },
  liveUsage: ContextUsageSnapshot | null,
  persistedUsage: ContextUsageSnapshot | null
): CurrentContextUsage {
  if (!isSameContextIdentity(options.getCurrentPayload(), identity)) {
    return { ...identity, usage: null }
  }
  const sanitizedLive = sanitizeContextUsageSnapshot(liveUsage) ?? null
  if (sanitizedLive) {
    if (identity.phiSessionId) {
      const persist = options.persistContextUsage ?? persistSessionContextUsage
      persist(identity.phiSessionId, sanitizedLive)
    }
    return { ...identity, usage: sanitizedLive }
  }
  return { ...identity, usage: persistedUsage }
}

export async function getCurrentContextUsage(
  options: CurrentContextUsageOptions
): Promise<CurrentContextUsage> {
  const current = options.getCurrentPayload()
  const identity = {
    sessionPath: current.path,
    phiSessionId: current.phiSessionId ?? null,
    sessionGeneration: current.sessionGeneration
  }
  const sessionKey = options.getCurrentSessionKey()
  const snapshot: SessionSnapshot = {
    path: options.getCurrentSessionPath(),
    cwd: options.getCurrentCwd(),
    permissionMode: options.getCurrentPermissionMode()
  }
  const manifest = options.findPhiManifestForSession(sessionKey, snapshot.path, snapshot.cwd)
  const persistedUsage = sanitizeContextUsageSnapshot(manifest?.contextUsage) ?? null
  const remote = manifest?.projectLocation?.kind === 'ssh'
  if (
    !hasContextUsageSource(options, sessionKey, snapshot, manifest, remote) ||
    isLegacyRemoteSessionBusy(manifest, remote, current.status)
  ) {
    return { ...identity, usage: persistedUsage }
  }

  const kernelBackedRemote =
    remote && (Boolean(manifest?.kernelRuntimeRef) || !manifest?.runtimeRef)
  const usage = await readLiveContextUsage({
    options,
    sessionKey,
    snapshot,
    remote,
    kernelBackedRemote,
    hasPersistedUsage: persistedUsage !== null
  })
  return resolveAndPersistUsage(options, identity, usage, persistedUsage)
}

export async function getCurrentSessionPayloadWithMessages(
  options: CurrentSessionPayloadMessagesOptions
): Promise<CurrentSessionPayload & { messages: unknown[] }> {
  const payload = options.getCurrentPayload()
  const phiSessionId =
    payload.phiSessionId ?? options.getPhiSessionIdForKey(options.getCurrentSessionKey())
  if (!payload.path && !phiSessionId) {
    return { ...payload, messages: [] }
  }

  const current = payload.path
    ? phiSessionId
      ? await getCurrentResolvedSessionIfReady(options.getCurrentLifecycle)
      : await options.getCurrentResolvedSession()
    : null
  return {
    ...payload,
    messages: [
      ...(current?.session.messages ?? []),
      ...readPhiTimelineMessages(
        current?.session.sessionFile ?? payload.path,
        payload.cwd,
        phiSessionId
      )
    ]
  }
}
