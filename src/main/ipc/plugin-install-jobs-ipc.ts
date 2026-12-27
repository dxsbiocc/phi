import type { IpcMain } from 'electron'

import { IPC } from '../../shared/ipcChannels'
import type { PluginInstallJobs } from '../agent/plugins/plugin-install-jobs'

export interface PluginInstallJobsIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  pluginInstallJobs: Pick<PluginInstallJobs, 'list'> & Partial<Pick<PluginInstallJobs, 'subscribe'>>
  sendToAllWindows?: (channel: string, ...args: unknown[]) => void
}

export function registerPluginInstallJobsIpc(options: PluginInstallJobsIpcOptions): () => void {
  const { pluginInstallJobs, sendToAllWindows } = options
  options.ipcMain.handle(IPC.pluginInstallJobs.list, () => pluginInstallJobs.list())
  if (sendToAllWindows && typeof pluginInstallJobs.subscribe === 'function') {
    return pluginInstallJobs.subscribe((job) => {
      sendToAllWindows(IPC.pluginInstallJobs.changed, job)
    })
  }
  return () => undefined
}
