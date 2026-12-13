import { raceWithAbort } from '../../host-requests/missing-tool-prompt'
import { buildNotebookCustomTools } from '../../notebook/notebook-tools'
import {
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
  readonly envGuard: PersistentProcessEnvGuard
  readonly resolveRequestedIdentity: (request: unknown) => RuntimeEnvironmentIdentity | undefined
}

const NOTEBOOK_EXEC_ACTIONS = new Set(['exec', 'run_cell', 'run_all', 'execute_cell', 'execute'])

function extractNotebookActionAndCellId(request: unknown): {
  action?: string
  cellId?: string
} {
  if (!request || typeof request !== 'object') return {}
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
  return { action, cellId }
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
  return buildNotebookCustomTools(
    async (request, control) => {
      control?.signal?.throwIfAborted()
      const { action, cellId } = extractNotebookActionAndCellId(request)
      const isExec = !action || NOTEBOOK_EXEC_ACTIONS.has(action)
      const requestedIdentity =
        isExec && envGuardOptions ? envGuardOptions.resolveRequestedIdentity(request) : undefined
      if (requestedIdentity && envGuardOptions) {
        const check = envGuardOptions.envGuard.checkBeforeExecute(requestedIdentity)
        if (!check.allowed) {
          throw new Error(
            `${check.warning} (${check.differences.join('; ')}). Options: ${check.options.join(', ')}`
          )
        }
      }
      const result = await raceWithAbort(
        requestHost('notebookTool.execute', request, { originSessionId: sessionId }),
        control?.signal
      )
      control?.signal?.throwIfAborted()
      if (requestedIdentity && envGuardOptions) {
        const resRec =
          result && typeof result === 'object' ? (result as Record<string, unknown>) : undefined
        if (action === 'run_all' && Array.isArray(resRec?.results) && resRec.results.length > 0) {
          for (const item of resRec.results) {
            const itemCellId =
              item && typeof item === 'object' && typeof (item as Record<string, unknown>).cellId === 'string'
                ? ((item as Record<string, unknown>).cellId as string)
                : 'cell'
            envGuardOptions.envGuard.recordCellExecution(itemCellId, requestedIdentity)
          }
        } else {
          const resultCellId = typeof resRec?.cellId === 'string' ? resRec.cellId : undefined
          envGuardOptions.envGuard.recordCellExecution(
            cellId ?? resultCellId ?? 'cell',
            requestedIdentity
          )
        }
      }
      return result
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
