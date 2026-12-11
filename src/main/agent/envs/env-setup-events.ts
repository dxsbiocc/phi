import { BrowserWindow } from 'electron'

import type { EnvSetupState } from '../../../shared/envSetupTypes'
import { IPC } from '../../../shared/ipcChannels'

export function broadcastEnvSetupState(state: EnvSetupState): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC.environment.setupProgress, state)
    }
  }
}
