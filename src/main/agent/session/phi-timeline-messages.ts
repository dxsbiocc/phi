import {
  findPhiSessionById,
  listPhiSessionsForCwd,
  readSessionEvents,
  type PhiSessionManifest
} from './session-store'
import { recoverChatShellHistory } from '../jobs/chat-shell-history'
import { phiSessionIdFromPath } from './session-path'

export function readPhiTimelineMessages(
  runtimeSessionPath: string | null | undefined,
  cwd: string,
  phiSessionId?: string
): unknown[] {
  const manifestsById = new Map<string, PhiSessionManifest>()
  // Kernel-backed sessions expose a logical phi-session: path, not a legacy SDK
  // file. Only genuine runtime paths may associate more than one manifest.
  const pathSessionId = runtimeSessionPath ? phiSessionIdFromPath(runtimeSessionPath) : null
  if (runtimeSessionPath && !pathSessionId) {
    // A legacy runtime can be associated with multiple Phi sessions in the same cwd.
    // Query the cwd-indexed bucket instead of scanning every session across all projects.
    for (const manifest of listPhiSessionsForCwd(cwd)) {
      if (manifest.runtimeSessionPath === runtimeSessionPath) {
        manifestsById.set(manifest.sessionId, manifest)
      }
    }
    if (phiSessionId && !manifestsById.has(phiSessionId)) {
      const selected = findPhiSessionById(phiSessionId, { requireRegistryDirectory: true })
      if (selected) manifestsById.set(selected.sessionId, selected)
    }
  } else {
    // The canonical Phi identity identifies its manifest directly, independent
    // of the number of sessions retained in the registry.
    const sessionId = phiSessionId ?? pathSessionId
    if (sessionId) {
      const manifest = findPhiSessionById(sessionId, { requireRegistryDirectory: true })
      if (manifest) manifestsById.set(manifest.sessionId, manifest)
    }
  }
  const manifests =
    manifestsById.size <= 1
      ? [...manifestsById.values()]
      : [...manifestsById.values()].sort((left, right) =>
          left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
        )
  if (manifests.length === 0) return []
  const rawEvents =
    manifests.length === 1
      ? readSessionEvents(manifests[0].sessionId)
      : manifests.flatMap((manifest) => readSessionEvents(manifest.sessionId))
  let isMonotonic = true
  for (let i = 1; i < rawEvents.length; i += 1) {
    if (rawEvents[i].createdAt < rawEvents[i - 1].createdAt) {
      isMonotonic = false
      break
    }
  }
  const events = isMonotonic
    ? rawEvents
    : [...rawEvents].sort((left, right) =>
        left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
      )
  const hasPhiText = events.some(
    (event) => event.type === 'user_message' || event.type === 'assistant_message_finalized'
  )
  return recoverChatShellHistory(events).map((event) => ({
    ...event,
    ...(hasPhiText ? { preferPhiTimeline: true } : {}),
    source: 'phi'
  }))
}
