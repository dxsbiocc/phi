import { getPhiEngine } from '../engine/in-process-engine'
import { hasRoutedPhiOwner } from '../engine/session-routing-engine'
import { getPhiAgentDir } from '../runtime-paths'
import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import {
  createRuntimeSessionManager,
  listRuntimeSessions,
  openRuntimeSessionManager,
  type RuntimeSessionManager,
  type SessionInfo
} from '../runtime/runtime-adapter'
import { getPhiWorkspaceDir } from '../runtime-paths'
import {
  deletePhiSession,
  findPhiSessionById,
  findPhiSessionByRuntimePath,
  listPhiSessions,
  listPhiSessionsForCwd,
  sessionDisplayTitleFromManifest,
  updateSessionManifest,
  type LastRunOutcome,
  type PhiSessionManifest,
  type SessionStatus,
  type UnreadKind
} from './session-store'
import { messageContentTitleText } from '../../../shared/sessionTitle'
import { remoteWorkspaceHosts } from '../workspace-host/remote-registry'
import { excludesManifestLocalJournalPath } from './manifest-file'
import { assertLocalRuntimeAccess, type RuntimeRecoveryDiagnostic } from './runtime-reference'
import { isLegacyRemoteSession } from './legacy-remote-session'
import { phiOnlySessionPath, phiSessionIdFromPath } from './session-path'
import { moveToTrashAndScheduleDelete } from './session-trash'

export { isPhiOnlySessionPath, phiOnlySessionPath, phiSessionIdFromPath } from './session-path'

// Fixed cwd for ad-hoc conversations (not tied to a project) — independent of how
// Electron happens to be launched (double-clicked vs `electron-vite dev` from some
// arbitrary shell cwd) so they always land in one stable place instead of being
// scattered across per-launch-cwd folders. Projects use their own working directory
// as cwd instead (see projects.ts).
export const WORKSPACE_DIR = getPhiWorkspaceDir()

function ensureDirExists(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
}

export interface SessionSummary {
  path: string
  id: string
  name?: string
  created: string
  modified: string
  messageCount: number
  firstMessage: string
  phiSessionId?: string
  status: SessionStatus
  unreadKind: UnreadKind | null
  lastRunOutcome?: LastRunOutcome
  currentRunId?: string
  currentRunStartedAt?: string
  queuePosition?: number
  lastActivityAt?: string
  runtimeRecoveryError?: RuntimeRecoveryDiagnostic
  legacyRemoteSession?: boolean
}

function toSummary(info: SessionInfo): SessionSummary {
  return {
    path: info.path,
    id: info.id,
    name: info.name,
    created: info.created.toISOString(),
    modified: info.modified.toISOString(),
    messageCount: info.messageCount,
    firstMessage: info.firstMessage,
    status: 'idle',
    unreadKind: null
  }
}

function summaryPathForManifest(manifest: PhiSessionManifest): string {
  return phiOnlySessionPath(manifest.sessionId)
}

function titleFromManifest(manifest: PhiSessionManifest): string | undefined {
  const title = messageContentTitleText(manifest.title)
  return title || undefined
}

function firstUserMessageFromManifest(manifest: PhiSessionManifest): string {
  return sessionDisplayTitleFromManifest(manifest)
}

function phiOnlySummary(
  manifest: PhiSessionManifest,
  getQueuePosition?: (sessionId: string) => number | undefined
): SessionSummary {
  const firstMessage = firstUserMessageFromManifest(manifest)
  const queuePosition =
    manifest.status === 'queued' ? getQueuePosition?.(manifest.sessionId) : undefined
  return {
    path: summaryPathForManifest(manifest),
    id: manifest.sessionId,
    name: titleFromManifest(manifest),
    created: manifest.createdAt,
    modified: manifest.lastActivityAt,
    messageCount: manifest.messageCount,
    firstMessage,
    phiSessionId: manifest.sessionId,
    status: manifest.status,
    unreadKind: manifest.unreadKind,
    lastRunOutcome: manifest.lastRunOutcome,
    currentRunId: manifest.currentRunId,
    currentRunStartedAt: manifest.currentRunStartedAt,
    ...(queuePosition !== undefined ? { queuePosition } : {}),
    lastActivityAt: manifest.lastActivityAt,
    ...(isLegacyRemoteSession(manifest) ? { legacyRemoteSession: true } : {}),
    ...(manifest.runtimeRecoveryError
      ? { runtimeRecoveryError: manifest.runtimeRecoveryError }
      : {})
  }
}

function isEmptyUnnamedManifest(manifest: PhiSessionManifest): boolean {
  if (manifest.messageCount > 0) return false
  if (manifest.title?.trim()) return false
  if (manifest.status !== 'idle' || manifest.unreadKind !== null) return false
  if (manifest.currentRunId) return false
  if (manifest.lastRunOutcome) return false
  if (manifest.runtimeRecoveryError) return false
  return true
}

function isEmptyUnnamedSession(info: SessionInfo, manifest?: PhiSessionManifest): boolean {
  if (info.messageCount > 0) return false
  if (info.name?.trim()) return false
  return !manifest || isEmptyUnnamedManifest(manifest)
}

function requiresRuntimeSessionEntry(manifest: PhiSessionManifest): boolean {
  return (
    Boolean(manifest.runtimeSessionPath) && !manifest.runtimeRef && !manifest.runtimeRecoveryError
  )
}

function runtimeManifestGroups(
  manifests: PhiSessionManifest[],
  cwd: string
): Map<string, PhiSessionManifest[]> {
  const groups = new Map<string, PhiSessionManifest[]>()
  for (const manifest of manifests) {
    if (manifest.cwd !== cwd || !requiresRuntimeSessionEntry(manifest)) continue
    const runtimeSessionPath = manifest.runtimeSessionPath!
    const group = groups.get(runtimeSessionPath) ?? []
    group.push(manifest)
    groups.set(runtimeSessionPath, group)
  }
  return groups
}

function statusPriority(manifest: PhiSessionManifest): number {
  if (manifest.status === 'needs_approval' || manifest.unreadKind === 'approval') return 6
  if (manifest.status === 'needs_input' || manifest.unreadKind === 'input') return 6
  if (manifest.status === 'running') return 5
  if (manifest.status === 'queued') return 4
  if (manifest.status === 'failed' || manifest.unreadKind === 'failed') return 3
  if (manifest.status === 'completed_unread' || manifest.unreadKind === 'completed') return 2
  return 1
}

function selectRuntimeManifest(manifests: PhiSessionManifest[]): PhiSessionManifest | undefined {
  return [...manifests].sort((left, right) => {
    const priority = statusPriority(right) - statusPriority(left)
    if (priority !== 0) return priority
    return right.lastActivityAt.localeCompare(left.lastActivityAt)
  })[0]
}

function earliestCreatedAt(manifests: PhiSessionManifest[]): string | undefined {
  return manifests
    .map((manifest) => manifest.createdAt)
    .sort((left, right) => left.localeCompare(right))[0]
}

function latestActivityAt(manifests: PhiSessionManifest[]): string | undefined {
  return manifests
    .map((manifest) => manifest.lastActivityAt)
    .sort((left, right) => right.localeCompare(left))[0]
}

export function mergePhiSessionState(
  infos: SessionInfo[],
  manifests: PhiSessionManifest[],
  cwd: string,
  getQueuePosition?: (sessionId: string) => number | undefined
): SessionSummary[] {
  const linkedManifests = manifests
  const manifestsByRuntimePath = runtimeManifestGroups(linkedManifests, cwd)

  const runtimeSummaries = infos.flatMap((info) => {
    const summary = toSummary(info)
    const runtimeManifests = manifestsByRuntimePath.get(info.path) ?? []
    const manifest = selectRuntimeManifest(runtimeManifests)
    if (isEmptyUnnamedSession(info, manifest)) return []
    if (!manifest) return [summary]

    const latestActivity = latestActivityAt(runtimeManifests) ?? manifest.lastActivityAt
    const created = earliestCreatedAt(runtimeManifests) ?? manifest.createdAt
    const firstMessage = firstUserMessageFromManifest(manifest) || summary.firstMessage
    const queuePosition =
      manifest.status === 'queued' ? getQueuePosition?.(manifest.sessionId) : undefined
    return [
      {
        ...summary,
        path: summaryPathForManifest(manifest),
        id: manifest.sessionId,
        name: titleFromManifest(manifest) ?? summary.name,
        firstMessage,
        phiSessionId: manifest.sessionId,
        created,
        status: manifest.status,
        unreadKind: manifest.unreadKind,
        lastRunOutcome: manifest.lastRunOutcome,
        currentRunId: manifest.currentRunId,
        currentRunStartedAt: manifest.currentRunStartedAt,
        ...(queuePosition !== undefined ? { queuePosition } : {}),
        lastActivityAt: latestActivity,
        modified: latestActivity > summary.modified ? latestActivity : summary.modified,
        ...(isLegacyRemoteSession(manifest) ? { legacyRemoteSession: true } : {})
      }
    ]
  })

  const runtimeManifestIds = new Set(
    [...manifestsByRuntimePath.values()].flat().map((manifest) => manifest.sessionId)
  )
  const phiOnlySummaries = linkedManifests
    .filter(
      (manifest) =>
        manifest.cwd === cwd &&
        !requiresRuntimeSessionEntry(manifest) &&
        !runtimeManifestIds.has(manifest.sessionId) &&
        !isEmptyUnnamedManifest(manifest)
    )
    .map((manifest) => phiOnlySummary(manifest, getQueuePosition))

  return [...runtimeSummaries, ...phiOnlySummaries].sort((a, b) =>
    b.created.localeCompare(a.created)
  )
}

export async function listSessions(
  cwd: string = WORKSPACE_DIR,
  options?: {
    readonly skipRuntimeSessions?: boolean
    readonly getQueuePosition?: (sessionId: string) => number | undefined
  }
): Promise<SessionSummary[]> {
  if (cwd === WORKSPACE_DIR) {
    ensureDirExists(cwd)
  }
  const phiManifests = listPhiSessionsForCwd(cwd)
  const needsRuntimeScan =
    existsSync(cwd) &&
    (!options?.skipRuntimeSessions || phiManifests.some(requiresRuntimeSessionEntry))
  const infos = needsRuntimeScan ? await listRuntimeSessions(cwd) : []
  return mergePhiSessionState(infos, phiManifests, cwd, options?.getQueuePosition)
}

export function acknowledgeSession(path: string, cwd: string): SessionSummary | null {
  const phiSessionId = phiSessionIdFromPath(path)
  const manifest = phiSessionId
    ? findPhiSessionById(phiSessionId)
    : findPhiSessionByRuntimePath(path, cwd)
  if (!manifest) return null
  if (manifest.status === 'needs_approval' || manifest.status === 'needs_input') return null
  const hasCompletedUnread =
    manifest.status === 'completed_unread' || manifest.unreadKind === 'completed'
  const hasFailedUnread = manifest.unreadKind === 'failed'
  if (!hasCompletedUnread && !hasFailedUnread) return null

  const isActiveRun = manifest.status === 'running' || manifest.status === 'queued'
  const nextStatus = hasFailedUnread
    ? isActiveRun
      ? manifest.status
      : 'failed'
    : isActiveRun
      ? manifest.status
      : 'idle'
  const updated = updateSessionManifest(manifest.sessionId, {
    status: nextStatus,
    unreadKind: null,
    ...(manifest.status === 'completed_unread'
      ? { currentRunId: undefined, currentRunStartedAt: undefined }
      : {})
  })

  return {
    path: phiSessionId ? phiOnlySessionPath(phiSessionId) : path,
    id: phiSessionId ?? path,
    created: updated.createdAt,
    modified: updated.lastActivityAt,
    messageCount: updated.messageCount,
    firstMessage: firstUserMessageFromManifest(updated),
    phiSessionId: updated.sessionId,
    status: updated.status,
    unreadKind: updated.unreadKind,
    lastRunOutcome: updated.lastRunOutcome,
    currentRunId: updated.currentRunId,
    currentRunStartedAt: updated.currentRunStartedAt,
    lastActivityAt: updated.lastActivityAt,
    ...(isLegacyRemoteSession(updated) ? { legacyRemoteSession: true } : {})
  }
}

function assertLocalSessionOperation(
  path: string,
  options: { allowLocalKernel?: boolean } = {}
): void {
  const phiId = phiSessionIdFromPath(path)
  if (phiId) {
    const manifest = findPhiSessionById(phiId)
    if (manifest) assertLocalRuntimeAccess(manifest, options)
    return
  }
  // Legacy callers accept raw local journal paths. A known remote locator must never take that route.
  for (const manifest of listPhiSessions()) {
    if (
      excludesManifestLocalJournalPath(manifest, path) ||
      (manifest.runtimeRecoveryError && manifest.runtimeSessionPath === path)
    )
      assertLocalRuntimeAccess(manifest)
  }
}

function deleteUncommittedKernelFork(path: string): boolean {
  const kernelSessionsRoot = join(getPhiAgentDir(), 'phi-kernel', 'sessions')
  const kernelPart = relative(kernelSessionsRoot, path)
  const kernelParts = kernelPart.split(sep)
  if (
    kernelParts.length !== 2 ||
    !kernelParts[0] ||
    kernelParts[1] !== 'journal.jsonl' ||
    kernelPart.startsWith('..') ||
    isAbsolute(kernelPart)
  ) {
    return false
  }
  moveToTrashAndScheduleDelete(join(kernelSessionsRoot, kernelParts[0]), {
    label: `kernel-fork-${kernelParts[0]}`
  })
  return true
}

export function createSessionManager(cwd: string, path?: string): RuntimeSessionManager {
  if (path) assertLocalSessionOperation(path)
  ensureDirExists(cwd)
  return path
    ? {
        kind: 'open',
        cwd,
        path,
        getCwd: () => cwd,
        getSessionFile: () => path,
        appendSessionInfo: (name: string) => {
          void renameSession(path, name)
        },
        setSessionName: async (name: string) => {
          await renameSession(path, name)
          return true
        }
      }
    : createRuntimeSessionManager(cwd)
}

function unlinkIfPresent(filePath: string): void {
  try {
    unlinkSync(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error
  }
}

export function deleteSession(path: string): void {
  // Deletion removes the local kernel's own history below.
  assertLocalSessionOperation(path, { allowLocalKernel: true })
  const phiSessionId = phiSessionIdFromPath(path)
  if (phiSessionId) {
    const manifest = findPhiSessionById(phiSessionId)
    if (manifest) assertLocalRuntimeAccess(manifest, { allowLocalKernel: true })
    if (manifest?.runtimeSessionPath) {
      unlinkIfPresent(manifest.runtimeSessionPath)
    }
    // Current local kernel history belongs to the current agent directory. The recorded
    // agentDir may be stale after a moved data directory and must never be deleted.
    if (manifest?.kernelRuntimeRef?.host.kind === 'local') {
      const kernelSessionId = manifest.kernelRuntimeRef.kernelSessionId
      if (/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(kernelSessionId)) {
        moveToTrashAndScheduleDelete(
          join(getPhiAgentDir(), 'phi-kernel', 'sessions', kernelSessionId),
          { label: `kernel-${kernelSessionId}` }
        )
      }
    }
    remoteWorkspaceHosts.releaseSession(phiSessionId)
    deletePhiSession(phiSessionId)
    return
  }
  if (deleteUncommittedKernelFork(path)) return
  unlinkIfPresent(path)
}

export async function renameSession(path: string, name: string): Promise<void> {
  if (!phiSessionIdFromPath(path)) assertLocalSessionOperation(path)
  const phiSessionId = phiSessionIdFromPath(path)
  if (phiSessionId) {
    const manifest = findPhiSessionById(phiSessionId)
    const engine = getPhiEngine()
    if (
      manifest?.runtimeRef ||
      manifest?.runtimeRecoveryError ||
      (manifest?.projectLocation?.kind === 'ssh' && hasRoutedPhiOwner(engine, phiSessionId))
    ) {
      await engine.history.rename({ agentDir: getPhiAgentDir(), path, name })
      return
    }
    updateSessionManifest(phiSessionId, { title: name })
    return
  }
  const manager = await openRuntimeSessionManager(path)
  await manager.setSessionName(name, 'user')
}
