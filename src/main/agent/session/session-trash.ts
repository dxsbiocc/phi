import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { getPhiAgentDir } from '../runtime-paths'

const TRASH_DIR_NAME = '.trash'
const pendingTrashRemovals = new Set<Promise<void>>()
const activeTrashPaths = new Set<string>()

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

function safeLabel(label: string): string {
  const sanitized = label.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)
  return sanitized || 'entry'
}

export function getPhiTrashDir(agentDir = getPhiAgentDir()): string {
  return join(agentDir, TRASH_DIR_NAME)
}

function trackBackgroundRemoval(trashPath: string): Promise<boolean> {
  if (activeTrashPaths.has(trashPath)) return Promise.resolve(false)
  activeTrashPaths.add(trashPath)
  let removed = false
  const task = rm(trashPath, { recursive: true, force: true })
    .then(() => {
      removed = true
    })
    .catch(() => {
      // Stale entries under .trash/ are swept again on the next app launch.
    })
    .finally(() => {
      activeTrashPaths.delete(trashPath)
      pendingTrashRemovals.delete(task)
    })
  pendingTrashRemovals.add(task)
  return task.then(() => removed)
}

/**
 * Atomically detaches `targetPath` into `<agentDir>/.trash/` so it becomes
 * unreachable immediately (crash-safe even if the process exits mid-unlink),
 * then deletes the moved tree asynchronously off the main event loop.
 *
 * Hot path is a single `renameSync` syscall once `.trash/` exists.
 */
export function moveToTrashAndScheduleDelete(
  targetPath: string,
  options?: { agentDir?: string; label?: string }
): boolean {
  const trashDir = getPhiTrashDir(options?.agentDir)
  const label = safeLabel(options?.label ?? basename(targetPath))
  const trashPath = join(trashDir, `${label}-${Date.now()}-${randomUUID().slice(0, 8)}`)

  try {
    renameSync(targetPath, trashPath)
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT') {
      // Either `.trash/` has not been created yet or `targetPath` does not exist.
      mkdirSync(trashDir, { recursive: true })
      try {
        renameSync(targetPath, trashPath)
      } catch (retryError) {
        const retryCode = errorCode(retryError)
        if (retryCode === 'ENOENT') return false
        if (retryCode === 'EXDEV') {
          rmSync(targetPath, { recursive: true, force: true })
          return true
        }
        throw retryError
      }
    } else if (code === 'EXDEV') {
      // Cross-device rename fallback: remove synchronously to preserve the
      // unreachability invariant before returning.
      rmSync(targetPath, { recursive: true, force: true })
      return true
    } else {
      throw error
    }
  }

  void trackBackgroundRemoval(trashPath)
  return true
}

/**
 * Sweeps any leftover entries under `<agentDir>/.trash/` left behind by a
 * prior crash or timed-out shutdown. Never throws and never blocks startup.
 */
export async function sweepPhiTrashInBackground(agentDir = getPhiAgentDir()): Promise<number> {
  const trashDir = getPhiTrashDir(agentDir)
  let entries: string[]
  try {
    entries = await readdir(trashDir)
  } catch {
    return 0
  }

  const results = await Promise.all(
    entries.map((entry) => trackBackgroundRemoval(join(trashDir, entry)))
  )
  return results.reduce((count, removed) => count + (removed ? 1 : 0), 0)
}

/**
 * Waits briefly during app quit for in-flight background unlink tasks to finish.
 * If the timeout elapses, remaining entries are already isolated under `.trash/`
 * and will be swept on the next launch.
 */
export async function drainPendingTrashRemovals(timeoutMs = 1500): Promise<void> {
  if (pendingTrashRemovals.size === 0) return
  const snapshot = [...pendingTrashRemovals]
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.allSettled(snapshot).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs))
        timer.unref?.()
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function pendingTrashRemovalCountForTesting(): number {
  return pendingTrashRemovals.size
}
