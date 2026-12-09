import type { BrowserWindow, IpcMain, IpcMainInvokeEvent, WebContents } from 'electron'

import { IPC } from '../../shared/ipcChannels'
import {
  sessionIdForOutsideGrantRequest,
  waitForOutsideProjectGrantSync
} from '../agent/outside-project-session-grants'

export interface ToolIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  resolveToolApproval: (
    requestId: string,
    approved: boolean,
    sender: WebContents,
    options?: { alwaysAllowInSession?: boolean }
  ) => boolean
  requireMainWindowRenderer: (event: IpcMainInvokeEvent) => BrowserWindow
  /** Shows a window everything still waiting for an answer, e.g. after it was closed and reopened. */
  showPendingRequests: (window: BrowserWindow) => void
}

export function registerToolIpc(options: ToolIpcOptions): void {
  const ipcMain = options.ipcMain
  const resolveToolApproval = options.resolveToolApproval

  ipcMain.handle(
    IPC.tool.approvalResponse,
    async (event, requestId: unknown, approved: unknown, rawOptions?: unknown) => {
      if (
        typeof requestId !== 'string' ||
        requestId.length === 0 ||
        requestId.length > 256 ||
        typeof approved !== 'boolean'
      ) {
        return false
      }
      const alwaysAllowInSession =
        typeof rawOptions === 'object' &&
        rawOptions !== null &&
        (rawOptions as { alwaysAllowInSession?: unknown }).alwaysAllowInSession === true
      const resolved = alwaysAllowInSession
        ? resolveToolApproval(requestId, approved, event.sender, { alwaysAllowInSession: true })
        : resolveToolApproval(requestId, approved, event.sender)
      if (resolved && approved && alwaysAllowInSession) {
        const targetSessionId = sessionIdForOutsideGrantRequest(requestId)
        if (targetSessionId) {
          await waitForOutsideProjectGrantSync(targetSessionId)
        }
      }
      return resolved
    }
  )
  ipcMain.handle(IPC.tool.showPending, (event) => {
    options.showPendingRequests(options.requireMainWindowRenderer(event))
  })
}
