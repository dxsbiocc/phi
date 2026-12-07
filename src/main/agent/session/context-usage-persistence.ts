import {
  sanitizeContextUsageSnapshot,
  type ContextUsageSnapshot
} from '../../../shared/contextUsageTypes'
import { updateSessionManifest } from './session-store'

const CONTEXT_USAGE_CAPTURE_TIMEOUT_MS = 2_500

export function persistSessionContextUsage(
  phiSessionId: string,
  usage: ContextUsageSnapshot | null | undefined
): void {
  const sanitized = sanitizeContextUsageSnapshot(usage)
  if (!sanitized) return
  try {
    updateSessionManifest(phiSessionId, { contextUsage: sanitized })
  } catch {
    // Ancillary snapshot persistence must never disrupt reads, runs, or compaction.
  }
}

export interface CaptureContextUsageOptions {
  timeoutMs?: number
  shouldPersist?: () => boolean
  persist?: (phiSessionId: string, usage: ContextUsageSnapshot) => void
}

export async function captureAndPersistSessionContextUsage(
  phiSessionId: string,
  session: { getContextUsage?: () => Promise<ContextUsageSnapshot | null> },
  options: CaptureContextUsageOptions = {}
): Promise<ContextUsageSnapshot | null> {
  if (typeof session.getContextUsage !== 'function') return null
  const {
    timeoutMs = CONTEXT_USAGE_CAPTURE_TIMEOUT_MS,
    shouldPersist,
    persist = persistSessionContextUsage
  } = options
  if (shouldPersist && !shouldPersist()) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const usage = await Promise.race([
      session.getContextUsage(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs)
        timer.unref?.()
      })
    ])
    if (shouldPersist && !shouldPersist()) return null
    const sanitized = sanitizeContextUsageSnapshot(usage) ?? null
    if (sanitized) {
      persist(phiSessionId, sanitized)
    }
    return sanitized
  } catch {
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
