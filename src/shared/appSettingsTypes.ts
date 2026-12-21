export type FileOpenConversationLayout = 'sidebar' | 'tab'
import type { AppUpdateSourceMode } from './appUpdateTypes'
import type { WrapperMirrorSettings } from './wrapperMirrorTypes'
import type { UiLanguage } from './uiLanguage'
import type { ModelAvailabilitySettings } from './modelAvailabilityTypes'
import type { ThemeMode, ThemePaletteId } from './themePaletteTypes'
import {
  DEFAULT_GLOBAL_SECURITY_POLICY,
  type GlobalSecurityPolicy,
  type ToolPermissionMode
} from './tool-policy'

export type { GlobalSecurityPolicy }
export { DEFAULT_GLOBAL_SECURITY_POLICY }

export interface PhiAppSettings {
  uiLanguage: UiLanguage
  themePalette?: ThemePaletteId
  themeMode?: ThemeMode
  noProjectTaskFolder: string
  allowExternalFileRead: boolean
  preventSleepDuringRuns: boolean
  maxConcurrentRuns: number
  nextActionSuggestionsEnabled: boolean
  projectMemoryEnabled: boolean
  defaultProjectMemoryEnabled: boolean
  showCompatibleAgents: boolean
  fileOpenConversationLayout: FileOpenConversationLayout
  defaultProjectPermissionMode: ToolPermissionMode
  globalSecurityPolicy: GlobalSecurityPolicy
  appUpdateSource?: AppUpdateSourceMode
  appUpdateCustomMirrorUrl?: string
  wrapperMirrors?: WrapperMirrorSettings
  modelAvailability?: ModelAvailabilitySettings
}

export type PhiAppSettingsPatch = {
  uiLanguage?: UiLanguage
  themePalette?: ThemePaletteId
  themeMode?: ThemeMode
  noProjectTaskFolder?: string
  allowExternalFileRead?: boolean
  preventSleepDuringRuns?: boolean
  maxConcurrentRuns?: number
  nextActionSuggestionsEnabled?: boolean
  projectMemoryEnabled?: boolean
  defaultProjectMemoryEnabled?: boolean
  showCompatibleAgents?: boolean
  fileOpenConversationLayout?: FileOpenConversationLayout
  defaultProjectPermissionMode?: ToolPermissionMode
  globalSecurityPolicy?: GlobalSecurityPolicy
  appUpdateSource?: AppUpdateSourceMode
  appUpdateCustomMirrorUrl?: string
  wrapperMirrors?: WrapperMirrorSettings
}

export const DEFAULT_ALLOW_EXTERNAL_FILE_READ = false
export const DEFAULT_PREVENT_SLEEP_DURING_RUNS = false
export const DEFAULT_MAX_CONCURRENT_RUNS = 6
export const MIN_MAX_CONCURRENT_RUNS = 1
export const MAX_MAX_CONCURRENT_RUNS = 16
export const MAX_CONCURRENT_RUNS_PRESETS = [1, 2, 3, 4, 6, 8, 12, 16] as const
export const DEFAULT_NEXT_ACTION_SUGGESTIONS_ENABLED = true
export const DEFAULT_PROJECT_MEMORY_ENABLED = true
export const DEFAULT_PROJECT_MEMORY_DEFAULT_ENABLED = true
export const DEFAULT_SHOW_COMPATIBLE_AGENTS = false
export const DEFAULT_FILE_OPEN_CONVERSATION_LAYOUT: FileOpenConversationLayout = 'sidebar'
export const DEFAULT_PROJECT_PERMISSION_MODE: ToolPermissionMode = 'ask'
export const DEFAULT_APP_UPDATE_SOURCE: AppUpdateSourceMode = 'auto'
export const DEFAULT_APP_UPDATE_CUSTOM_MIRROR_URL = ''
