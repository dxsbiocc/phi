import { useEffect, useMemo, useState } from 'react'
import {
  DEFAULT_ALLOW_EXTERNAL_FILE_READ,
  DEFAULT_FILE_OPEN_CONVERSATION_LAYOUT,
  DEFAULT_GLOBAL_SECURITY_POLICY,
  DEFAULT_MAX_CONCURRENT_RUNS,
  DEFAULT_NEXT_ACTION_SUGGESTIONS_ENABLED,
  DEFAULT_PREVENT_SLEEP_DURING_RUNS,
  DEFAULT_PROJECT_MEMORY_DEFAULT_ENABLED,
  DEFAULT_PROJECT_MEMORY_ENABLED,
  DEFAULT_PROJECT_PERMISSION_MODE,
  DEFAULT_SHOW_COMPATIBLE_AGENTS,
  type PhiAppSettings,
  type PhiAppSettingsPatch
} from '../../../../shared/appSettingsTypes'
import { appCopy } from '../appCopy'
import { getUiLanguage, normalizeUiLanguage, setUiLanguage } from '../i18n'
import type { RendererApi } from '../../types'

type SettingsView = Omit<PhiAppSettings, 'modelAvailability'>
type SettingsApi = Pick<
  RendererApi,
  'getAppSettings' | 'updateAppSettings' | 'pickProjectDirectory'
>
type NotifyError = (error: unknown, fallback: string) => void

function initialSettings(): SettingsView {
  return {
    uiLanguage: getUiLanguage(),
    noProjectTaskFolder: '',
    allowExternalFileRead: DEFAULT_ALLOW_EXTERNAL_FILE_READ,
    preventSleepDuringRuns: DEFAULT_PREVENT_SLEEP_DURING_RUNS,
    maxConcurrentRuns: DEFAULT_MAX_CONCURRENT_RUNS,
    nextActionSuggestionsEnabled: DEFAULT_NEXT_ACTION_SUGGESTIONS_ENABLED,
    projectMemoryEnabled: DEFAULT_PROJECT_MEMORY_ENABLED,
    defaultProjectMemoryEnabled: DEFAULT_PROJECT_MEMORY_DEFAULT_ENABLED,
    showCompatibleAgents: DEFAULT_SHOW_COMPATIBLE_AGENTS,
    fileOpenConversationLayout: DEFAULT_FILE_OPEN_CONVERSATION_LAYOUT,
    defaultProjectPermissionMode: DEFAULT_PROJECT_PERMISSION_MODE,
    globalSecurityPolicy: DEFAULT_GLOBAL_SECURITY_POLICY
  }
}

export interface AppSettingsControllerOptions {
  initial: SettingsView
  api: Pick<SettingsApi, 'getAppSettings' | 'updateAppSettings'>
  readUiLanguage: () => SettingsView['uiLanguage']
  publish: (settings: SettingsView) => void
  setSaving: (saving: boolean) => void
  notifyError: NotifyError
  refreshPromptAgents: () => Promise<void>
}

/** Main returns a full authoritative snapshot from each ordered settings IPC write.
 * Overlay only outstanding patches newer than the last confirmed snapshot. This
 * makes rollback field-safe even when multiple saves started from one render. */
export function createAppSettingsController(options: AppSettingsControllerOptions): {
  load: () => () => void
  save: (patch: PhiAppSettingsPatch) => Promise<void>
} {
  const keys = Object.keys(options.initial) as Array<keyof SettingsView>
  let confirmed = options.initial
  let visible = confirmed
  let revision = 0
  let confirmedRevision = 0
  const pending = new Map<number, PhiAppSettingsPatch>()
  const publish = (): void => {
    const next = Object.assign({}, confirmed, ...pending.values())
    if (
      keys.every((key) => next[key] === visible[key]) &&
      next.uiLanguage === options.readUiLanguage()
    )
      return
    visible = next
    options.publish(next)
  }
  const load = (): (() => void) => {
    let cancelled = false
    const started = revision
    const confirmedAtStart = confirmedRevision
    void options.api
      .getAppSettings()
      .then((settings) => {
        if (cancelled || confirmedRevision !== confirmedAtStart) return
        confirmed = settings
        publish()
      })
      .catch((error: unknown) => {
        if (!cancelled && started === revision)
          options.notifyError(error, appCopy.loadSettingsFailed)
      })
    return () => {
      cancelled = true
    }
  }
  const save = async (patch: PhiAppSettingsPatch): Promise<void> => {
    if (pending.size === 0 && confirmed.uiLanguage !== options.readUiLanguage()) {
      // A storage-synchronized change from another window is the previous
      // displayed preference when a new optimistic selection starts.
      confirmed = { ...confirmed, uiLanguage: options.readUiLanguage() }
    }
    const current = ++revision
    // Omitted/undefined fields are not optimistic writes. Preserve the actual
    // patch passed to IPC (invalid updates must still be rejected by the main).
    pending.set(
      current,
      Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined))
    )
    publish()
    options.setSaving(true)
    try {
      const settings = await options.api.updateAppSettings(patch)
      if (current <= confirmedRevision) return
      const refreshAgents = settings.showCompatibleAgents !== confirmed.showCompatibleAgents
      confirmed = settings
      confirmedRevision = current
      for (const key of pending.keys()) {
        if (key <= current) pending.delete(key)
      }
      if (refreshAgents) void options.refreshPromptAgents().catch(() => undefined)
    } catch (error) {
      if (!pending.delete(current)) return
      if (current === revision) {
        // Notify in the restored interface language, not the failed preference.
        publish()
        options.notifyError(error, appCopy.saveSettingsFailed)
      }
    } finally {
      publish()
      options.setSaving(pending.size > 0)
    }
  }
  return { load, save }
}

/** The app shell consumes a snapshot and two stable actions, not seven mutable fields. */
export function useAppSettings(
  api: SettingsApi,
  notifyError: NotifyError,
  refreshPromptAgents: () => Promise<void>
): SettingsView & {
  isSavingAppSettings: boolean
  onUpdateAppSettings: (patch: PhiAppSettingsPatch) => Promise<void>
  onPickNoProjectTaskFolder: () => Promise<void>
} {
  const [settings, setSettings] = useState(initialSettings)
  const [isSavingAppSettings, setSaving] = useState(false)
  const [initial] = useState(() => settings)
  const controller = useMemo(
    () =>
      createAppSettingsController({
        initial,
        api,
        readUiLanguage: getUiLanguage,
        publish: (next) => {
          const language = normalizeUiLanguage(next.uiLanguage)
          if (getUiLanguage() !== language) setUiLanguage(language)
          setSettings(next)
        },
        setSaving,
        notifyError,
        refreshPromptAgents
      }),
    [api, initial, notifyError, refreshPromptAgents]
  )
  useEffect(() => controller.load(), [controller])
  const onPickNoProjectTaskFolder = useMemo(
    () => async (): Promise<void> => {
      try {
        const path = await api.pickProjectDirectory()
        if (path) await controller.save({ noProjectTaskFolder: path })
      } catch (error) {
        notifyError(error, appCopy.chooseTaskFolderFailed)
      }
    },
    [api, controller, notifyError]
  )
  return {
    ...settings,
    isSavingAppSettings,
    onUpdateAppSettings: controller.save,
    onPickNoProjectTaskFolder
  }
}
