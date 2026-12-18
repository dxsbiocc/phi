import type { App, BrowserWindow, Dialog, IpcMain, NativeImage, Shell } from 'electron'

import { registerSystemIpc } from './system-ipc'
import { registerBrowserRendererIpc } from '../browser/browser-ipc'
import { registerTerminalRendererIpc } from '../terminal/terminal-ipc'
import { createDefaultSshBootstrapCoordinator } from '../agent/ssh-bootstrap/default-coordinator'
import { registerSshBootstrapIpc } from '../agent/ssh-bootstrap/ipc'
import { registerRemoteMicromambaIpc } from '../agent/remote-micromamba-ipc'
import { registerRemoteRipgrepIpc } from '../agent/remote-ripgrep-ipc'
import { registerWindowIpc, type WindowIpcOptions } from './window-ipc'
import { registerMenuBarIpc } from './menu-bar-ipc'
import { createLocalFileAccessControl } from '../local-file-access-control'
import { createLocalFileIcons } from '../local-file-icons'
import { createLocalFilePreviews } from '../local-file-previews'
import { registerFileOpenIpc, registerFilePickerIpc, type FilesIpcOptions } from './files-ipc'
import { registerResourceCatalogIpc } from './packages-ipc'
import { registerWebLinkIpc } from './web-link-ipc'
import type { UiLanguage } from '../../shared/uiLanguage'
import type { MenuBarAction } from '../../shared/menuBarTypes'

export interface RegisterWindowAndFileIpcDeps {
  ipcMain: IpcMain
  app: Pick<App, 'getFileIcon'>
  dialog: Dialog
  shell: Shell
  agentDir: string
  browserIpcCoordinator: Parameters<typeof registerBrowserRendererIpc>[1]
  terminalIpcCoordinator: Parameters<typeof registerTerminalRendererIpc>[1]
  getMainWindowWebContents: () => Electron.WebContents | null
  getActiveWindow: () => BrowserWindow | null
  requireMainWindowRenderer: WindowIpcOptions['requireMainWindowRenderer']
  getWindowStartup: WindowIpcOptions['getWindowStartup']
  recordPerfSnapshot: WindowIpcOptions['recordPerfSnapshot']
  consumeMenuBarAction: () => MenuBarAction | null
  getCurrentCwd: () => string
  getUiLanguage: () => UiLanguage
  getMacLaunchServicesHandlers: Parameters<
    typeof createLocalFileIcons
  >[0]['getMacLaunchServicesHandlers']
  setMacLaunchServicesHandlers: Parameters<
    typeof createLocalFileIcons
  >[0]['setMacLaunchServicesHandlers']
}

export function registerAllWindowAndFileIpc(deps: RegisterWindowAndFileIpcDeps): FilesIpcOptions {
  const { ipcMain } = deps
  registerSystemIpc({ ipcMain })
  registerBrowserRendererIpc(ipcMain, deps.browserIpcCoordinator)
  registerTerminalRendererIpc(ipcMain, deps.terminalIpcCoordinator)
  registerSshBootstrapIpc(
    ipcMain,
    deps.getMainWindowWebContents,
    createDefaultSshBootstrapCoordinator()
  )
  registerRemoteMicromambaIpc(ipcMain)
  registerRemoteRipgrepIpc(ipcMain)
  registerWindowIpc({
    ipcMain,
    getActiveWindow: deps.getActiveWindow,
    requireMainWindowRenderer: deps.requireMainWindowRenderer,
    getWindowStartup: deps.getWindowStartup,
    recordPerfSnapshot: deps.recordPerfSnapshot
  })
  registerMenuBarIpc({
    ipcMain,
    requireMainWindowRenderer: deps.requireMainWindowRenderer,
    consumePendingAction: deps.consumeMenuBarAction
  })
  const localFileAccess = createLocalFileAccessControl({
    agentDir: deps.agentDir,
    getCurrentCwd: deps.getCurrentCwd
  })
  const filesIpcOptions: FilesIpcOptions = {
    ipcMain,
    dialog: deps.dialog,
    shell: deps.shell,
    agentDir: deps.agentDir,
    getCurrentCwd: deps.getCurrentCwd,
    getActiveWindow: deps.getActiveWindow,
    getUiLanguage: deps.getUiLanguage,
    access: localFileAccess,
    previews: createLocalFilePreviews(localFileAccess),
    icons: createLocalFileIcons({
      access: localFileAccess,
      getMacLaunchServicesHandlers: deps.getMacLaunchServicesHandlers,
      setMacLaunchServicesHandlers: deps.setMacLaunchServicesHandlers,
      getFileIcon: (path): Promise<NativeImage> => deps.app.getFileIcon(path, { size: 'normal' })
    })
  }
  registerFileOpenIpc(filesIpcOptions)
  registerResourceCatalogIpc(ipcMain)
  registerWebLinkIpc({
    ipcMain,
    requireMainWindowRenderer: deps.requireMainWindowRenderer
  })
  registerFilePickerIpc(filesIpcOptions)
  return filesIpcOptions
}
