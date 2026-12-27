import { posix } from 'node:path'
import { raceWithAbort } from '../../host-requests/missing-tool-prompt'
import { buildNotebookCustomTools } from '../../notebook/notebook-tools'
import {
  compareEnvironmentIdentities,
  type PersistentProcessEnvGuard,
  type RuntimeEnvironmentIdentity
} from '../phi-extension'
import type { PhiTool } from '../types'
import type { HostRequestContext } from './common'

type HostRequester = (
  method: string,
  params: unknown,
  context?: HostRequestContext
) => Promise<unknown>

export interface SessionNotebookEnvGuardOptions {
  /** Single shared guard (legacy / single-notebook tests). */
  readonly envGuard?: PersistentProcessEnvGuard
  /** Per-notebook guard resolver keyed by normalized notebook path (§2.2). */
  readonly getEnvGuard?: (notebookKey: string) => PersistentProcessEnvGuard
  readonly resolveRequestedIdentity: (request: unknown) => RuntimeEnvironmentIdentity | undefined
}

const NOTEBOOK_EXEC_ACTIONS = new Set(['exec', 'run_cell', 'run_all', 'execute_cell', 'execute'])

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:\//

function normalizeNotebookKey(rawPath: string | undefined, rawCwd: string | undefined): string {
  if (!rawPath?.trim()) return '__default__'
  let slashPath = rawPath.trim().replaceAll('\\', '/')
  const isPosixAbs = slashPath.startsWith('/')
  const isWinDriveAbs = WINDOWS_DRIVE_PREFIX_RE.test(slashPath)
  const isUnc = slashPath.startsWith('//')
  if (!isPosixAbs && !isWinDriveAbs && !isUnc && rawCwd?.trim()) {
    const slashCwd = rawCwd.trim().replaceAll('\\', '/').replace(/\/+$/, '')
    slashPath = `${slashCwd}/${slashPath}`
  }
  if (WINDOWS_DRIVE_PREFIX_RE.test(slashPath)) {
    const drive = slashPath.slice(0, 2).toLowerCase()
    const rest = posix.normalize(slashPath.slice(2))
    return `${drive}${rest.startsWith('/') ? rest : `/${rest}`}`.toLowerCase()
  }
  const normalized = posix.normalize(slashPath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function extractNotebookActionAndCellId(request: unknown): {
  action?: string
  cellId?: string
  notebookKey: string
} {
  if (!request || typeof request !== 'object') return { notebookKey: '__default__' }
  const rec = request as Record<string, unknown>
  const params =
    rec.params && typeof rec.params === 'object'
      ? (rec.params as Record<string, unknown>)
      : undefined
  const action =
    typeof rec.action === 'string'
      ? rec.action
      : typeof rec.tool === 'string'
        ? rec.tool
        : undefined
  const cellId =
    typeof rec.cellId === 'string'
      ? rec.cellId
      : typeof rec.cell_id === 'string'
        ? rec.cell_id
        : typeof params?.cellId === 'string'
          ? params.cellId
          : typeof params?.cell_id === 'string'
            ? params.cell_id
            : undefined
  const rawPath =
    typeof rec.path === 'string'
      ? rec.path
      : typeof params?.path === 'string'
        ? params.path
        : typeof rec.notebookPath === 'string'
          ? rec.notebookPath
          : typeof params?.notebookPath === 'string'
            ? params.notebookPath
            : undefined
  const rawCwd = typeof rec.cwd === 'string' ? rec.cwd : undefined
  const notebookKey = normalizeNotebookKey(rawPath, rawCwd)
  return { action, cellId, notebookKey }
}

/**
 * Notebook tools for one in-process (worker) session. The main process verifies that a remote
 * notebook request comes from the runtime session it names (remoteRuntimeDispatchControl), so
 * the origin session id must travel with every request, not only inside the params.
 */
export function buildSessionNotebookTools(
  requestHost: HostRequester,
  sessionId: string,
  remoteProjectIdentity?: { sessionId: string; projectId: string },
  envGuardOptions?: SessionNotebookEnvGuardOptions
): PhiTool[] {
  const flightByGuard = new WeakMap<
    PersistentProcessEnvGuard,
    { pendingIdentity?: RuntimeEnvironmentIdentity; inFlight: number; restarting: boolean }
  >()
  const getFlight = (
    guard: PersistentProcessEnvGuard
  ): { pendingIdentity?: RuntimeEnvironmentIdentity; inFlight: number; restarting: boolean } => {
    let state = flightByGuard.get(guard)
    if (!state) {
      state = { inFlight: 0, restarting: false }
      flightByGuard.set(guard, state)
    }
    return state
  }
  return buildNotebookCustomTools(
    async (request, control) => {
      control?.signal?.throwIfAborted()
      const { action, cellId, notebookKey } = extractNotebookActionAndCellId(request)
      const reqRec =
        request && typeof request === 'object' ? (request as Record<string, unknown>) : undefined
      const isExplicitSwitch =
        action === 'restart_kernel' ||
        action === 'restart' ||
        action === 'create' ||
        reqRec?.restartKernel === true ||
        reqRec?.switchEnvironment === true
      const isExec = !action || NOTEBOOK_EXEC_ACTIONS.has(action)
      const activeGuard = envGuardOptions
        ? (envGuardOptions.getEnvGuard?.(notebookKey) ?? envGuardOptions.envGuard)
        : undefined
      const requestedIdentity =
        (isExec || isExplicitSwitch) && envGuardOptions && activeGuard
          ? envGuardOptions.resolveRequestedIdentity(request)
          : undefined
      let trackedFlight:
        | { pendingIdentity?: RuntimeEnvironmentIdentity; inFlight: number; restarting: boolean }
        | undefined
      let acquiredRestart = false
      if (requestedIdentity && activeGuard) {
        const flight = getFlight(activeGuard)
        if (flight.restarting) {
          throw new Error(
            'Notebook kernel is currently restarting/switching environments. Wait for the restart to finish before executing.'
          )
        }
        if (isExplicitSwitch && flight.inFlight > 0) {
          throw new Error(
            'Cannot restart/switch notebook kernel environment while another cell execution is in flight.'
          )
        }
        if (!isExplicitSwitch) {
          const check = activeGuard.checkBeforeExecute(requestedIdentity)
          if (!check.allowed) {
            throw new Error(
              `${check.warning} (${check.differences.join('; ')}). Options: ${check.options.join(', ')}`
            )
          }
        }
        if (!isExplicitSwitch && !activeGuard.getActiveIdentity() && flight.pendingIdentity) {
          const cmp = compareEnvironmentIdentities(flight.pendingIdentity, requestedIdentity)
          if (!cmp.equivalent) {
            throw new Error(
              `Persistent process environment conflict with concurrent execution (${cmp.differences.join('; ')}). Options: restart_and_rerun, run_in_new_kernel, cancel`
            )
          }
        }
        if (isExplicitSwitch) {
          flight.restarting = true
          acquiredRestart = true
        } else if (!activeGuard.getActiveIdentity() && !flight.pendingIdentity) {
          flight.pendingIdentity = requestedIdentity
        }
        flight.inFlight += 1
        trackedFlight = flight
      }
      try {
        const result = await raceWithAbort(
          requestHost('notebookTool.execute', request, {
            originSessionId: sessionId,
            ...(request.requestId ? { toolCallId: request.requestId } : {})
          }),
          control?.signal
        )
        control?.signal?.throwIfAborted()
        if (requestedIdentity && activeGuard) {
          const resRec =
            result && typeof result === 'object' ? (result as Record<string, unknown>) : undefined
          // Keep activeIdentity aligned with requestedIdentity so subsequent cells in the same
          // notebook compare consistently against resolveNotebookEnvIdentity without false blocks.
          if (isExplicitSwitch) {
            activeGuard.commitExplicitSwitch(requestedIdentity)
          }
          if (isExec) {
            if (action === 'run_all') {
              if (Array.isArray(resRec?.results)) {
                for (const item of resRec.results) {
                  const itemCellId =
                    item &&
                    typeof item === 'object' &&
                    typeof (item as Record<string, unknown>).cellId === 'string'
                      ? ((item as Record<string, unknown>).cellId as string)
                      : 'cell'
                  activeGuard.recordCellExecution(itemCellId, requestedIdentity)
                }
              }
            } else {
              const resultCellId = typeof resRec?.cellId === 'string' ? resRec.cellId : undefined
              activeGuard.recordCellExecution(cellId ?? resultCellId ?? 'cell', requestedIdentity)
            }
          }
        }
        return result
      } finally {
        if (trackedFlight) {
          if (acquiredRestart) trackedFlight.restarting = false
          trackedFlight.inFlight = Math.max(0, trackedFlight.inFlight - 1)
          if (trackedFlight.inFlight === 0) {
            trackedFlight.pendingIdentity = undefined
          }
        }
      }
    },
    remoteProjectIdentity
      ? {
          remoteProject: {
            runtimeSessionId: sessionId,
            sessionId: remoteProjectIdentity.sessionId,
            projectId: remoteProjectIdentity.projectId
          }
        }
      : {}
  )
}
