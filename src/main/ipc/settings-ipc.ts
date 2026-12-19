import type { IpcMain } from 'electron'

import { IPC } from '../../shared/ipcChannels'
import { isRecord } from '../../shared/guards'
import { readAppSettings, updateAppSettings } from '../agent/app-settings'
import { getModelAvailability, setModelEnabled } from '../agent/model-management'
import type { UiLanguage } from '../../shared/uiLanguage'
import { getPhiEngine } from '../agent/engine/in-process-engine'
import { pushAllSessionsToolPolicy } from '../agent/session/session-policy-snapshot'

export interface SettingsIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  agentDir: string
  syncPreventSleepBlocker: () => void
  onMaxConcurrentRunsChanged?: (limit: number) => void
  onUiLanguageChanged?: (language: UiLanguage) => void
}

export function registerSettingsIpc(options: SettingsIpcOptions): void {
  const {
    ipcMain,
    agentDir: AGENT_DIR,
    syncPreventSleepBlocker,
    onMaxConcurrentRunsChanged,
    onUiLanguageChanged
  } = options
  ipcMain.handle(IPC.settings.get, async () => readAppSettings(AGENT_DIR))
  ipcMain.handle(IPC.models.availability, async () => getModelAvailability(AGENT_DIR))
  ipcMain.handle(IPC.models.setEnabled, async (_, change: unknown) =>
    setModelEnabled(change, AGENT_DIR)
  )
  ipcMain.handle(IPC.settings.update, async (_, patch: unknown) => {
    const settings = updateAppSettings(patch, AGENT_DIR)
    syncPreventSleepBlocker()
    onMaxConcurrentRunsChanged?.(settings.maxConcurrentRuns)
    if (isRecord(patch) && Object.prototype.hasOwnProperty.call(patch, 'globalSecurityPolicy')) {
      void pushAllSessionsToolPolicy(settings.globalSecurityPolicy).catch(() => undefined)
    }
    if (isRecord(patch) && Object.prototype.hasOwnProperty.call(patch, 'uiLanguage')) {
      onUiLanguageChanged?.(settings.uiLanguage)
    }
    return settings
  })
  ipcMain.handle(IPC.settings.webSearchGet, async () =>
    getPhiEngine().settings.webSearch.get({ agentDir: AGENT_DIR })
  )
  ipcMain.handle(IPC.settings.webSearchUpdate, async (_, patch: unknown) =>
    getPhiEngine().settings.webSearch.update({ agentDir: AGENT_DIR, patch })
  )
  ipcMain.handle(IPC.settings.webSearchSearxngEngines, async () =>
    getPhiEngine().settings.webSearch.searxngEngines({ agentDir: AGENT_DIR })
  )
  ipcMain.handle(IPC.settings.webSearchApiKeySet, async (_, providerId: unknown, key: unknown) =>
    getPhiEngine().settings.webSearch.setApiKey({
      agentDir: AGENT_DIR,
      providerId,
      key
    })
  )
  ipcMain.handle(IPC.settings.webSearchApiKeyClear, async (_, providerId: unknown) =>
    getPhiEngine().settings.webSearch.clearApiKey({ agentDir: AGENT_DIR, providerId })
  )
}
