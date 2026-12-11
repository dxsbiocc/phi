export type FileOpenConversationLayout = 'sidebar' | 'tab'
import type { AppUpdateSourceMode } from './appUpdateTypes'
import type { UiLanguage } from './uiLanguage'
import type { ModelAvailabilitySettings } from './modelAvailabilityTypes'
import type { ThemeMode, ThemePaletteId } from './themePaletteTypes'

export interface PhiAppSettings {
  uiLanguage: UiLanguage
  themePalette?: ThemePaletteId
  themeMode?: ThemeMode
  noProjectTaskFolder: string
  allowExternalFileRead: boolean
  preventSleepDuringRuns: boolean
  nextActionSuggestionsEnabled: boolean
  showCompatibleAgents: boolean
  fileOpenConversationLayout: FileOpenConversationLayout
  appUpdateSource?: AppUpdateSourceMode
  appUpdateCustomMirrorUrl?: string
  modelAvailability?: ModelAvailabilitySettings
}

export type PhiAppSettingsPatch = {
  uiLanguage?: UiLanguage
  themePalette?: ThemePaletteId
  themeMode?: ThemeMode
  noProjectTaskFolder?: string
  allowExternalFileRead?: boolean
  preventSleepDuringRuns?: boolean
  nextActionSuggestionsEnabled?: boolean
  showCompatibleAgents?: boolean
  fileOpenConversationLayout?: FileOpenConversationLayout
  appUpdateSource?: AppUpdateSourceMode
  appUpdateCustomMirrorUrl?: string
}

export const DEFAULT_ALLOW_EXTERNAL_FILE_READ = false
export const DEFAULT_PREVENT_SLEEP_DURING_RUNS = false
export const DEFAULT_NEXT_ACTION_SUGGESTIONS_ENABLED = true
export const DEFAULT_SHOW_COMPATIBLE_AGENTS = false
export const DEFAULT_FILE_OPEN_CONVERSATION_LAYOUT: FileOpenConversationLayout = 'sidebar'
export const DEFAULT_APP_UPDATE_SOURCE: AppUpdateSourceMode = 'auto'
export const DEFAULT_APP_UPDATE_CUSTOM_MIRROR_URL = ''
