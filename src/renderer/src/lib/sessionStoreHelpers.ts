import type { SessionSummary } from '../types'

let activeSessionRefresh: Promise<void> | null = null
let trailingSessionRefresh: Promise<void> | null = null

/**
 * One full snapshot read at a time. Requests made during it share a trailing
 * read, rather than racing older results or missing a mutation during the read.
 */
export function enqueueSessionRefresh(read: () => Promise<void>): Promise<void> {
  if (activeSessionRefresh) {
    trailingSessionRefresh ??= activeSessionRefresh
      .catch(() => undefined)
      .then(() => {
        trailingSessionRefresh = null
        return enqueueSessionRefresh(read)
      })
    return trailingSessionRefresh
  }
  const current = Promise.resolve().then(read)
  activeSessionRefresh = current
  const clear = (): void => {
    if (activeSessionRefresh === current) activeSessionRefresh = null
  }
  void current.then(clear, clear)
  return current
}

export function sameSessionSummary(left: SessionSummary, right: SessionSummary): boolean {
  if (left === right) return true
  let leftCount = 0
  for (const key in left) {
    if (!Object.hasOwn(left, key)) continue
    leftCount += 1
    if (
      !Object.hasOwn(right, key) ||
      !Object.is(left[key as keyof SessionSummary], right[key as keyof SessionSummary])
    ) {
      return false
    }
  }
  let rightCount = 0
  for (const key in right) {
    if (Object.hasOwn(right, key)) rightCount += 1
  }
  return leftCount === rightCount
}

export function sameSessionIdentity(
  left: { path: string | null; phiSessionId?: string | null },
  right: { path: string | null; phiSessionId?: string | null }
): boolean {
  return left.phiSessionId && right.phiSessionId
    ? left.phiSessionId === right.phiSessionId
    : left.path !== null && left.path === right.path
}
