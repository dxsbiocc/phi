import { IPC } from '../../../shared/ipcChannels'
import { errorMessage } from '../../../shared/errorCodes'
import { writeAppLog } from '../app-logger'
import { packageUpdateViews } from './content-package-runtime'

interface UpdateNotificationWindow {
  isDestroyed(): boolean
  webContents: { send(channel: string, payload: unknown): void }
}

export function scheduleStartupPackageUpdateCheck(options: {
  refreshCachedPackageUpdates: () => Promise<Parameters<typeof packageUpdateViews>[0]>
  getMainWindow: () => UpdateNotificationWindow | null
}): void {
  setImmediate(async () => {
    try {
      const updates = await options.refreshCachedPackageUpdates()
      const mainWindow = options.getMainWindow()
      if (updates.length > 0 && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.packages.updatesAvailable, packageUpdateViews(updates))
      }
    } catch (error) {
      writeAppLog({
        level: 'warn',
        event: 'package_update_check_failed',
        metadata: { error: errorMessage(error) }
      })
    }
  })
}
