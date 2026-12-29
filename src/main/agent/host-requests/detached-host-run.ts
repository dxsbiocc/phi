import type { PhiHostRequestContext } from '../engine/types'
import type { CapabilityRunBinding } from '../packages/capability-host'

export interface DetachedHostRun {
  phiSessionId: string
  runId: string
  cwd: string
  projectId?: string
  sessionGeneration: number
  cancelled: boolean
  detached?: boolean
}

export interface DetachedHostRunDeps<TRun extends DetachedHostRun> {
  findActivePromptRunByRuntimeSessionId(runtimeSessionId: string): TRun | null
  originFor(runtimeSessionId: string): { sessionKey: string; cwd: string } | undefined
  phiSessionIdFor(sessionKey: string): string | undefined
  findPhiSessionById(
    phiSessionId: string
  ): { sessionId: string; currentRunId?: string | null; projectId?: string | null } | null
  currentGeneration(sessionKey: string): number
  isLiveRuntimeSession?(runtimeSessionId: string): boolean
}

export function createDetachedHostRunResolver<TRun extends DetachedHostRun>(
  deps: DetachedHostRunDeps<TRun>
): {
  findDetached(runtimeSessionId: string): DetachedHostRun | null
  resolveCapabilityRun(
    runtimeSessionId: string,
    context?: PhiHostRequestContext
  ): CapabilityRunBinding
} {
  const findDetached = (runtimeSessionId: string): DetachedHostRun | null => {
    const origin = deps.originFor(runtimeSessionId)
    if (!origin) return null
    if (deps.isLiveRuntimeSession && !deps.isLiveRuntimeSession(runtimeSessionId)) return null
    const phiSessionId = deps.phiSessionIdFor(origin.sessionKey)
    const manifest = phiSessionId ? deps.findPhiSessionById(phiSessionId) : null
    if (!manifest) return null
    return {
      phiSessionId: manifest.sessionId,
      runId: manifest.currentRunId ?? 'host-run',
      cwd: origin.cwd,
      ...(manifest.projectId ? { projectId: manifest.projectId } : {}),
      sessionGeneration: deps.currentGeneration(origin.sessionKey),
      cancelled: false,
      detached: true
    }
  }

  const resolveCapabilityRun = (
    runtimeSessionId: string,
    context?: PhiHostRequestContext
  ): CapabilityRunBinding => {
    const active = deps.findActivePromptRunByRuntimeSessionId(runtimeSessionId)
    if (active && !active.cancelled) {
      const projectId =
        active.projectId ?? deps.findPhiSessionById(active.phiSessionId)?.projectId ?? undefined
      return {
        cwd: active.cwd,
        phiSessionId: active.phiSessionId,
        ...(projectId ? { projectId } : {}),
        assertCurrent: () => {
          if (
            active.cancelled ||
            deps.findActivePromptRunByRuntimeSessionId(runtimeSessionId) !== active
          ) {
            throw new Error('模块操作所属任务已结束或改变')
          }
        }
      }
    }
    const detached = context?.agentRunId ? findDetached(runtimeSessionId) : null
    if (!detached) throw new Error('模块操作所属任务已结束')
    return {
      cwd: detached.cwd,
      phiSessionId: detached.phiSessionId,
      ...(detached.projectId ? { projectId: detached.projectId } : {}),
      assertCurrent: () => {
        context?.signal?.throwIfAborted()
        const current = findDetached(runtimeSessionId)
        if (
          !current ||
          current.phiSessionId !== detached.phiSessionId ||
          current.sessionGeneration !== detached.sessionGeneration
        ) {
          throw new Error('模块操作所属任务已结束或改变')
        }
      }
    }
  }

  return { findDetached, resolveCapabilityRun }
}
