import type { IpcMain } from 'electron'
import type { PhiEngine } from '../engine/types'
import { registerPlanRunIpc } from '../../ipc/plan-run-ipc'
import { readDesktopPlanSnapshot } from './persistence/desktop-plan-snapshot-cache'
import { kernelPlanRunRouting } from './plan-execution-wiring'
import { createLocalPlanSessionLoader } from './plan-session-loader'
import { extractRetryGuidanceFromEvents } from './retry-guidance'

export interface DesktopPlanRunIpcDeps {
  ipcMain: IpcMain
  getPhiEngine: () => PhiEngine
  cancelSessionWrapperJobs: (phiSessionId: string) => Promise<void>
  logUnexpectedError: (error: unknown) => void
  readSessionEvents: (phiSessionId: string) => readonly Readonly<Record<string, unknown>>[]
  getCurrentPhiSessionId: () => string | undefined
  getKernelRuntimeRef: (phiSessionId: string) => unknown
  loadCurrentSession: () => Promise<void>
}

export function registerDesktopPlanRunIpc(deps: DesktopPlanRunIpcDeps): void {
  registerPlanRunIpc({
    ipcMain: deps.ipcMain,
    ...kernelPlanRunRouting(deps.getPhiEngine),
    onStopPlan: (phiSessionId) =>
      deps.cancelSessionWrapperJobs(phiSessionId).catch(deps.logUnexpectedError),
    readRetryGuidance: (phiSessionId, runId, stepId) =>
      extractRetryGuidanceFromEvents(deps.readSessionEvents(phiSessionId), runId, stepId),
    loadPlanSession: createLocalPlanSessionLoader({
      currentPhiSessionId: deps.getCurrentPhiSessionId,
      kernelRuntimeRef: deps.getKernelRuntimeRef as Parameters<
        typeof createLocalPlanSessionLoader
      >[0]['kernelRuntimeRef'],
      loadCurrentSession: deps.loadCurrentSession
    }),
    readCachedPlanSnapshots: (id) => {
      const cached = readDesktopPlanSnapshot(id)
      return cached ? [cached] : []
    },
    ensurePlanSessionLoaded: async (id) => {
      if (deps.getCurrentPhiSessionId() !== id) return false
      await deps.loadCurrentSession()
      return true
    }
  })
}
