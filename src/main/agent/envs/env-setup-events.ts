import { createRequire } from 'node:module'

import type { EnvSetupState } from '../../../shared/envSetupTypes'
import { IPC } from '../../../shared/ipcChannels'

type EnvSetupBroadcaster = (state: EnvSetupState) => void

let customBroadcaster: EnvSetupBroadcaster | undefined

/** Optional test/host hook to override Electron BrowserWindow broadcasting. */
export function setEnvSetupBroadcaster(broadcaster: EnvSetupBroadcaster | undefined): void {
  customBroadcaster = broadcaster
}

function broadcastViaElectron(state: EnvSetupState): void {
  // Never touch Electron APIs when running in plain Node.js (tests, workers, CLI).
  if (typeof process.versions.electron !== 'string') return
  try {
    const req = createRequire(import.meta.url)
    const electron = req('electron') as {
      BrowserWindow?: {
        getAllWindows: () => Array<{
          isDestroyed: () => boolean
          webContents: { send: (channel: string, payload: unknown) => void }
        }>
      }
    }
    const windows = electron.BrowserWindow?.getAllWindows()
    if (!windows) return
    for (const win of windows) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC.environment.setupProgress, state)
      }
    }
  } catch {
    // Ignore when Electron main process is unavailable or shutting down.
  }
}

export function broadcastEnvSetupState(state: EnvSetupState): void {
  if (customBroadcaster) {
    customBroadcaster(state)
    return
  }
  broadcastViaElectron(state)
}
