import { clearSessionBackgroundJobToolCalls } from '../phi-extension/extensions/process-ownership'
import { releaseSessionClusterReaper } from './cluster-job-reaper'
import { isRecord, stringValue } from './common'
import { clearForegroundShellJobs } from './foreground-shell-jobs'
import { disconnectLeasedMcpManager } from './mcp-profile'
import {
  clearOrphanedSessionShellJobState,
  invalidateProcessSnapshotCaches
} from './orphaned-shell-jobs'
import {
  snapshotRunningAsyncJobPids,
  startOwnedBackgroundProcessCleanup,
  terminateOwnedBackgroundProcesses
} from './process-cleanup'
import { clearShellJobDescriptions } from './shell-job-descriptions'
import { mcpUsageCache, sessions, type SessionEntry } from './state'
import { clearSessionPolicySnapshot } from './tool-policy-store'
import { cancelPendingToolApprovals, serializeSessionState } from './tool-support'

export const ABORT_SESSION_WAIT_TIMEOUT_MS = 3_000

export async function awaitWithGraceTimeout(
  work: Promise<unknown>,
  timeoutMs: number
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const settled = work.catch((error) => {
    if (!timedOut) throw error
  })
  try {
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          resolve()
        }, timeoutMs)
        timer.unref?.()
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function cancelSessionAsyncJobs(entry: SessionEntry, reason: string): void {
  try {
    entry.result?.session?.asyncJobManager?.cancelAll?.(undefined, reason)
  } catch {
    // Failing async job cancellation must not prevent session abort or disposal.
  }
}

function trackDetachedSessionCleanup(entry: SessionEntry, task: Promise<unknown>): void {
  const pending = (entry.pendingProcessCleanups ??= new Set())
  const tracked = task
    .catch(() => undefined)
    .finally(() => {
      pending.delete(tracked)
      invalidateProcessSnapshotCaches()
    })
  pending.add(tracked)
}

export async function abortSession(
  params: unknown,
  options?: { abortTimeoutMs?: number }
): Promise<unknown> {
  const record = isRecord(params) ? params : {}
  const sessionId = stringValue(record.sessionId)
  const entry = sessions.get(sessionId)
  if (!entry) throw new Error(`Unknown session: ${sessionId}`)
  const timeoutMs = options?.abortTimeoutMs ?? ABORT_SESSION_WAIT_TIMEOUT_MS
  const extraPids = await snapshotRunningAsyncJobPids(entry.result?.session?.asyncJobManager)
  let preparedCleanup: Awaited<ReturnType<typeof startOwnedBackgroundProcessCleanup>> | undefined
  try {
    // Kill owner-scoped native work and local specialist children immediately; the SDK
    // abort below cannot reach Cursor's signal-less exec bridge or stuck child shells.
    entry.activePromptAbort?.abort()
    const cancelActor =
      record.cancelActor === 'session_dispose' ? 'session_dispose' : 'session_abort'
    entry.agentRuns?.stopAll({ actor: cancelActor })
    cancelPendingToolApprovals({ sessionId, reason: 'Session aborted' })
    cancelSessionAsyncJobs(entry, 'Session aborted')
    // Snapshot owned OS processes and deliver SIGTERM concurrently with SDK abort so
    // session.abort converges immediately; grace-wait -> SIGKILL and container/cluster
    // reclamation run detached without stalling the composer stop transition.
    const [abortResult, cleanupResult] = await Promise.allSettled([
      awaitWithGraceTimeout(
        Promise.resolve().then(() => entry.result.session.abort()),
        timeoutMs
      ),
      startOwnedBackgroundProcessCleanup({ sessionId, extraPids })
    ])
    if (cleanupResult.status === 'fulfilled') {
      preparedCleanup = cleanupResult.value
    }
    invalidateProcessSnapshotCaches()
    if (abortResult.status === 'rejected') throw abortResult.reason
    return serializeSessionState(entry.result)
  } finally {
    if (preparedCleanup) {
      trackDetachedSessionCleanup(entry, preparedCleanup.finish())
    }
    entry.browserTextVault?.clear()
  }
}

function stopSessionOwnedWork(sessionId: string, entry: SessionEntry | undefined): void {
  if (!entry) return
  entry.disposing = true
  entry.activePromptAbort?.abort()
  entry.stopAgentRunNotices?.()
  entry.stopNativeTaskRunNotices?.()
  entry.stopKernelAgentRunNotices?.()
  entry.agentRuns?.stopAll({ actor: 'session_dispose' })
  cancelPendingToolApprovals({ sessionId, reason: 'Session disposed' })
  cancelSessionAsyncJobs(entry, 'Session disposed')
  entry.browserTextVault?.clear()
}

async function releaseSessionResources(entry: SessionEntry | undefined): Promise<void> {
  if (!entry) return
  try {
    entry.stopModelAccessSync?.()
    entry.disposeManagedShims?.()
    await entry.closeDesktopMcp?.().catch(() => undefined)
    await disconnectLeasedMcpManager(entry.ownedMcpManager, entry.ownedStdioTransports)
    for (const lease of entry.mcpLeases?.values() ?? []) lease.release()
  } finally {
    entry.stopModelAccessSync = undefined
    entry.disposeManagedShims = undefined
    entry.mcpLeases?.clear()
    entry.ownedStdioTransports?.clear()
    entry.browserTextVault?.clear()
    entry.planStepsProposal = undefined
    entry.ownedMcpManager = undefined
    entry.closeDesktopMcp = undefined
    entry.resourceLoader = undefined
    entry.resourceSnapshot = undefined
    entry.applyResourceReload = undefined
    entry.reloadAgents = undefined
    entry.agentRunners = undefined
    entry.remoteMcpAccess = undefined
    entry.context = undefined
  }
}

export async function disposeSession(params: unknown): Promise<void> {
  const record = isRecord(params) ? params : {}
  const sessionId = stringValue(record.sessionId)
  const entry = sessions.get(sessionId)
  if (!entry) throw new Error(`Unknown session: ${sessionId}`)
  const result = entry.result
  // Background runs outlive their tool call, not their conversation. Stopping them is the
  // session going away, not news, so it is not announced.
  const extraPids = await snapshotRunningAsyncJobPids(result.session.asyncJobManager)
  clearSessionPolicySnapshot(sessionId)
  clearShellJobDescriptions(sessionId)
  clearForegroundShellJobs(sessionId)
  clearOrphanedSessionShellJobState(sessionId)
  stopSessionOwnedWork(sessionId, entry)
  sessions.delete(sessionId)
  mcpUsageCache.delete(result.session)
  try {
    await result.session.dispose()
  } finally {
    mcpUsageCache.delete(result.session)
    if (entry.pendingProcessCleanups && entry.pendingProcessCleanups.size > 0) {
      await Promise.allSettled([...entry.pendingProcessCleanups])
    }
    await terminateOwnedBackgroundProcesses({ sessionId, extraPids }).catch(() => undefined)
    invalidateProcessSnapshotCaches()
    clearSessionBackgroundJobToolCalls(sessionId)
    releaseSessionClusterReaper(sessionId)
    await releaseSessionResources(entry)
  }
}
