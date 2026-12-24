import path from 'node:path'

import type { BrowserWindow, IpcMain } from 'electron'

import { IPC } from '../../shared/ipcChannels'
import type { UiLanguage } from '../../shared/uiLanguage'
import { readAppUiLanguage, readAppUpdateSourceConfig } from '../agent/app-settings'
import {
  isTrustedReleasesPageUrl,
  OFFICIAL_MIRROR_BASE_URL,
  RELEASES_PAGE_URL
} from '../app-update-check'
import { createAppUpdateManager } from '../app-updater'
import { resolveWritableMacAppBundlePath } from '../app-updater-macos'
import { browserPolicyContext, externalBrowserUrl } from '../browser/browser-policy'
import { desktopFetch } from '../agent/desktop-fetch'
import { createHomeWeatherService } from './home-weather'
import { detectMacOsSystemLocation, searchOpenMeteoCities } from './home-weather-system-location'
import type { HomeWeatherQueryOptions } from '../../shared/homeWeatherTypes'

export interface AppIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  getVersion?: () => string
  getUiLanguage?: () => UiLanguage
  openExternal?: (url: string) => Promise<void>
  app?: {
    isPackaged?: boolean
    getVersion: () => string
    quit: () => void
    once: (event: 'will-quit', listener: () => void) => unknown
  }
  shell?: {
    openExternal: (url: string) => Promise<void>
    openPath: (filePath: string) => Promise<string>
  }
  updatesDir?: string
  getMainWindow?: () => Pick<BrowserWindow, 'isDestroyed' | 'webContents'> | null
}

export function registerAppIpc(options: AppIpcOptions): void {
  const { ipcMain } = options
  const getVersion = options.getVersion ?? (() => options.app?.getVersion() ?? '0.0.0')
  const getUiLanguage = options.getUiLanguage ?? (() => readAppUiLanguage())
  const openExternal =
    options.openExternal ?? ((url: string) => options.shell?.openExternal(url) ?? Promise.resolve())
  const openPath = (filePath: string): Promise<string> =>
    options.shell ? options.shell.openPath(filePath) : Promise.resolve('')
  const quitApp = (): void => {
    options.app?.quit()
  }
  const onWillQuit = (listener: () => void): void => {
    if (options.app) {
      options.app.once('will-quit', listener)
    } else {
      listener()
    }
  }

  const macAppBundlePath =
    process.platform === 'darwin' && options.app?.isPackaged === true
      ? resolveWritableMacAppBundlePath(process.execPath, { isPackaged: true })
      : undefined

  const primaryFetch = desktopFetch()
  const homeWeather = createHomeWeatherService({ fetchImpl: primaryFetch })
  const updater = createAppUpdateManager({
    updatesDir: options.updatesDir ?? path.resolve('.phi-updates'),
    getVersion,
    getUiLanguage,
    getUpdateSourceConfig: () => readAppUpdateSourceConfig(),
    officialMirrorBaseUrl:
      process.env.PHI_APP_UPDATE_MIRROR_URL?.trim() || OFFICIAL_MIRROR_BASE_URL,
    macAppBundlePath,
    // Chromium networking, so the system proxy applies to checks and downloads too.
    fetchImpl: primaryFetch,
    // Fallback to Node fetch (HTTP/1.1) if Chromium HTTP/2 stream resets via proxy.
    fallbackFetchImpl: primaryFetch === globalThis.fetch ? undefined : globalThis.fetch,
    openPath,
    quitApp,
    onWillQuit,
    onStateChange: (state) => {
      const win = options.getMainWindow?.()
      if (win && !win.isDestroyed()) {
        win.webContents.send(IPC.app.updateDownloadState, state)
      }
    }
  })

  ipcMain.handle(IPC.app.checkForUpdates, async () => updater.check())
  ipcMain.handle(IPC.app.getUpdateDownloadState, async () => updater.getState())
  ipcMain.handle(IPC.app.downloadUpdate, async () => updater.download())
  ipcMain.handle(IPC.app.cancelUpdateDownload, async () => updater.cancelDownload())
  ipcMain.handle(IPC.app.installUpdate, async () => updater.install())
  ipcMain.handle(IPC.app.openReleasesPage, async (_, url: unknown) => {
    // Only Phi's own release or official download pages; anything else falls back to the latest release.
    const target =
      typeof url === 'string' && isTrustedReleasesPageUrl(url) ? url : RELEASES_PAGE_URL
    await openExternal(target)
  })
  ipcMain.handle(IPC.app.openWebUrl, async (_, input: unknown) => {
    const url = externalBrowserUrl(input, browserPolicyContext())
    if (!url) throw new Error('This address cannot be opened in the default browser')
    await openExternal(url)
  })
  ipcMain.handle(IPC.app.homeWeather, async (_, query?: HomeWeatherQueryOptions) =>
    homeWeather.getSnapshot(query)
  )
  ipcMain.handle(IPC.app.homeWeatherSearchCities, async (_, query: string, language?: string) =>
    searchOpenMeteoCities(primaryFetch, query, language)
  )
  ipcMain.handle(IPC.app.homeWeatherSystemLocation, async () => detectMacOsSystemLocation())
}
