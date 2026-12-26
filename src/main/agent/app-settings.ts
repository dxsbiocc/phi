import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import type { PhiAppSettings, PhiAppSettingsPatch } from '../../shared/appSettingsTypes'
import { readModelAvailability } from './model-availability'
import { getDefaultPhiWorkspaceDir } from './runtime-paths'
import {
  DEFAULT_UI_LANGUAGE,
  isUiLanguage,
  normalizeUiLanguage,
  systemUiLanguage
} from '../../shared/uiLanguage'
import {
  isThemeMode,
  isThemePaletteId,
  normalizeThemeMode,
  normalizeThemePaletteId
} from '../../shared/themePaletteTypes'
import {
  DEFAULT_ALLOW_EXTERNAL_FILE_READ,
  DEFAULT_APP_UPDATE_CUSTOM_MIRROR_URL,
  DEFAULT_APP_UPDATE_SOURCE,
  DEFAULT_FILE_OPEN_CONVERSATION_LAYOUT,
  DEFAULT_MAX_CONCURRENT_RUNS,
  DEFAULT_NEXT_ACTION_SUGGESTIONS_ENABLED,
  DEFAULT_PREVENT_SLEEP_DURING_RUNS,
  DEFAULT_PROJECT_MEMORY_DEFAULT_ENABLED,
  DEFAULT_PROJECT_MEMORY_ENABLED,
  DEFAULT_PROJECT_PERMISSION_MODE,
  DEFAULT_SHOW_COMPATIBLE_AGENTS,
  MAX_MAX_CONCURRENT_RUNS,
  MIN_MAX_CONCURRENT_RUNS
} from '../../shared/appSettingsTypes'
import {
  isValidGlobalSecurityPolicy,
  normalizeGlobalSecurityPolicy,
  type ToolPermissionMode
} from '../../shared/tool-policy'
import {
  isAppUpdateSourceMode,
  normalizeAppUpdateCustomMirrorUrl,
  normalizeAppUpdateSourceMode,
  type AppUpdateSourceMode
} from '../../shared/appUpdateTypes'
import {
  normalizeWrapperMirrorSettings,
  sanitizeWrapperMirrorSettings,
  type WrapperMirrorSettings
} from '../../shared/wrapperMirrorTypes'
import { getPhiAgentDir } from './runtime-paths'
import type { ModelSelection } from './session/session-store'

import { isRecord } from '../../shared/guards'
import { errorMessage } from '../../shared/errorCodes'
let defaultUiLanguage = DEFAULT_UI_LANGUAGE

export function getAppSettingsPath(agentDir = getPhiAgentDir()): string {
  return join(agentDir, 'settings.json')
}

const rawSettingsCache = new Map<
  string,
  {
    ino: number
    mtimeMs: number
    ctimeMs: number
    size: number
    raw: Record<string, unknown>
  }
>()

function readRawSettings(agentDir: string, options: { strict: boolean }): Record<string, unknown> {
  const path = getAppSettingsPath(agentDir)
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(path)
  } catch {
    rawSettingsCache.delete(path)
    return {}
  }
  if (!options.strict) {
    const cached = rawSettingsCache.get(path)
    if (
      cached &&
      cached.ino === st.ino &&
      cached.mtimeMs === st.mtimeMs &&
      cached.ctimeMs === st.ctimeMs &&
      cached.size === st.size
    ) {
      return { ...cached.raw }
    }
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const raw = isRecord(parsed) ? parsed : {}
    rawSettingsCache.set(path, {
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      raw
    })
    return { ...raw }
  } catch (error) {
    rawSettingsCache.delete(path)
    if (options.strict)
      throw new Error(`settings.json 不是合法 JSON，无法保存设置: ${errorMessage(error)}`)
    return {}
  }
}

function writeRawSettings(raw: Record<string, unknown>, agentDir: string): void {
  const path = getAppSettingsPath(agentDir)
  mkdirSync(dirname(path), { recursive: true })
  const tmpPath = `${path}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
  renameSync(tmpPath, path)
  rawSettingsCache.delete(path)
}

/** Called once after Electron is ready, before the splash or settings are read. */
export function configureSystemUiLanguage(preferredLanguages: readonly string[]): void {
  defaultUiLanguage = systemUiLanguage(preferredLanguages)
}

function defaultNoProjectTaskFolder(agentDir: string): string {
  return getDefaultPhiWorkspaceDir(agentDir)
}

function normalizeNoProjectTaskFolder(value: unknown, agentDir: string): string {
  if (typeof value !== 'string') return defaultNoProjectTaskFolder(agentDir)
  const trimmed = value.trim()
  if (!trimmed || !isAbsolute(trimmed)) return defaultNoProjectTaskFolder(agentDir)
  return resolve(trimmed)
}

function booleanSetting(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function isValidMaxConcurrentRuns(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_MAX_CONCURRENT_RUNS &&
    value <= MAX_MAX_CONCURRENT_RUNS
  )
}

function normalizeMaxConcurrentRuns(value: unknown): number {
  return isValidMaxConcurrentRuns(value) ? value : DEFAULT_MAX_CONCURRENT_RUNS
}

function fileOpenConversationLayout(value: unknown): PhiAppSettings['fileOpenConversationLayout'] {
  return value === 'sidebar' || value === 'tab' ? value : DEFAULT_FILE_OPEN_CONVERSATION_LAYOUT
}

function isPermissionModeValue(value: unknown): value is ToolPermissionMode {
  return value === 'ask' || value === 'auto' || value === 'full'
}

function normalizeProjectPermissionMode(value: unknown): ToolPermissionMode {
  return isPermissionModeValue(value) ? value : DEFAULT_PROJECT_PERMISSION_MODE
}

function hasOwnSetting(raw: Record<string, unknown>, key: keyof PhiAppSettingsPatch): boolean {
  return Object.prototype.hasOwnProperty.call(raw, key)
}

function appSettingsFromRaw(raw: Record<string, unknown>, agentDir: string): PhiAppSettings {
  return {
    uiLanguage: normalizeUiLanguage(raw.uiLanguage, defaultUiLanguage),
    themePalette: normalizeThemePaletteId(raw.themePalette),
    themeMode: normalizeThemeMode(raw.themeMode),
    noProjectTaskFolder: normalizeNoProjectTaskFolder(raw.noProjectTaskFolder, agentDir),
    allowExternalFileRead: booleanSetting(
      raw.allowExternalFileRead,
      DEFAULT_ALLOW_EXTERNAL_FILE_READ
    ),
    preventSleepDuringRuns: booleanSetting(
      raw.preventSleepDuringRuns,
      DEFAULT_PREVENT_SLEEP_DURING_RUNS
    ),
    maxConcurrentRuns: normalizeMaxConcurrentRuns(raw.maxConcurrentRuns),
    nextActionSuggestionsEnabled: booleanSetting(
      raw.nextActionSuggestionsEnabled,
      DEFAULT_NEXT_ACTION_SUGGESTIONS_ENABLED
    ),
    projectMemoryEnabled: booleanSetting(raw.projectMemoryEnabled, DEFAULT_PROJECT_MEMORY_ENABLED),
    defaultProjectMemoryEnabled: booleanSetting(
      raw.defaultProjectMemoryEnabled,
      DEFAULT_PROJECT_MEMORY_DEFAULT_ENABLED
    ),
    showCompatibleAgents: booleanSetting(raw.showCompatibleAgents, DEFAULT_SHOW_COMPATIBLE_AGENTS),
    fileOpenConversationLayout: fileOpenConversationLayout(raw.fileOpenConversationLayout),
    defaultProjectPermissionMode: normalizeProjectPermissionMode(raw.defaultProjectPermissionMode),
    globalSecurityPolicy: normalizeGlobalSecurityPolicy(raw.globalSecurityPolicy),
    appUpdateSource: normalizeAppUpdateSourceMode(raw.appUpdateSource, DEFAULT_APP_UPDATE_SOURCE),
    appUpdateCustomMirrorUrl:
      typeof raw.appUpdateCustomMirrorUrl === 'string'
        ? (normalizeAppUpdateCustomMirrorUrl(raw.appUpdateCustomMirrorUrl) ??
          DEFAULT_APP_UPDATE_CUSTOM_MIRROR_URL)
        : DEFAULT_APP_UPDATE_CUSTOM_MIRROR_URL,
    wrapperMirrors: sanitizeWrapperMirrorSettings(raw.wrapperMirrors, { allowDirect: false }),
    modelAvailability: readModelAvailability(agentDir)
  }
}

export function readWrapperMirrorSettings(agentDir = getPhiAgentDir()): WrapperMirrorSettings {
  return sanitizeWrapperMirrorSettings(
    readRawSettings(agentDir, { strict: false }).wrapperMirrors,
    {
      allowDirect: false
    }
  )
}

export function readAppSettings(agentDir = getPhiAgentDir()): PhiAppSettings {
  return appSettingsFromRaw(readRawSettings(agentDir, { strict: false }), agentDir)
}

export function readAppUpdateSourceConfig(agentDir = getPhiAgentDir()): {
  appUpdateSource: AppUpdateSourceMode
  appUpdateCustomMirrorUrl: string
} {
  const raw = readRawSettings(agentDir, { strict: false })
  return {
    appUpdateSource: normalizeAppUpdateSourceMode(raw.appUpdateSource, DEFAULT_APP_UPDATE_SOURCE),
    appUpdateCustomMirrorUrl:
      typeof raw.appUpdateCustomMirrorUrl === 'string'
        ? (normalizeAppUpdateCustomMirrorUrl(raw.appUpdateCustomMirrorUrl) ??
          DEFAULT_APP_UPDATE_CUSTOM_MIRROR_URL)
        : DEFAULT_APP_UPDATE_CUSTOM_MIRROR_URL
  }
}

/** Startup diagnostics must still work when a separate settings store is unreadable. */
export function readAppUiLanguage(
  fallback = defaultUiLanguage,
  agentDir = getPhiAgentDir()
): PhiAppSettings['uiLanguage'] {
  return normalizeUiLanguage(readRawSettings(agentDir, { strict: false }).uiLanguage, fallback)
}

export function readLastSelectedModel(
  agentDir = getPhiAgentDir()
): ModelSelection | null | undefined {
  const value = readRawSettings(agentDir, { strict: false }).lastSelectedModel
  if (value === null) return null
  if (
    !isRecord(value) ||
    typeof value.providerId !== 'string' ||
    !value.providerId.trim() ||
    typeof value.modelId !== 'string' ||
    !value.modelId.trim()
  ) {
    return undefined
  }
  return { providerId: value.providerId, modelId: value.modelId }
}

export function writeLastSelectedModel(
  model: ModelSelection | null,
  agentDir = getPhiAgentDir()
): void {
  const raw = readRawSettings(agentDir, { strict: true })
  writeRawSettings({ ...raw, lastSelectedModel: model }, agentDir)
}

function applyAppearanceAndWorkspacePatch(
  patch: Record<string, unknown>,
  nextRaw: Record<string, unknown>
): void {
  if (hasOwnSetting(patch, 'uiLanguage')) {
    if (!isUiLanguage(patch.uiLanguage)) throw new Error('Unsupported interface language')
    nextRaw.uiLanguage = patch.uiLanguage
  }
  if (hasOwnSetting(patch, 'themePalette')) {
    if (!isThemePaletteId(patch.themePalette)) throw new Error('Unsupported theme palette')
    nextRaw.themePalette = patch.themePalette
  }
  if (hasOwnSetting(patch, 'themeMode')) {
    if (!isThemeMode(patch.themeMode)) throw new Error('Unsupported theme mode')
    nextRaw.themeMode = patch.themeMode
  }
  if (hasOwnSetting(patch, 'noProjectTaskFolder')) {
    if (typeof patch.noProjectTaskFolder !== 'string') {
      throw new Error('无项目任务文件夹必须是路径字符串')
    }
    const trimmed = patch.noProjectTaskFolder.trim()
    if (!trimmed || !isAbsolute(trimmed)) {
      throw new Error('无项目任务文件夹必须是绝对路径')
    }
    const normalized = resolve(trimmed)
    mkdirSync(normalized, { recursive: true })
    nextRaw.noProjectTaskFolder = normalized
  }
}

function applyBooleanAndConcurrencyPatch(
  patch: Record<string, unknown>,
  nextRaw: Record<string, unknown>
): void {
  const booleanFields: ReadonlyArray<[keyof PhiAppSettingsPatch, string]> = [
    ['preventSleepDuringRuns', '运行时防休眠设置必须是布尔值'],
    ['allowExternalFileRead', '项目外文件读取设置必须是布尔值'],
    ['nextActionSuggestionsEnabled', '提示词建议设置必须是布尔值'],
    ['projectMemoryEnabled', '全局项目记忆开关必须是布尔值'],
    ['defaultProjectMemoryEnabled', '新建项目默认记忆设置必须是布尔值'],
    ['showCompatibleAgents', '外部兼容智能体设置必须是布尔值']
  ]
  for (const [key, errorText] of booleanFields) {
    if (!hasOwnSetting(patch, key)) continue
    if (typeof patch[key] !== 'boolean') throw new Error(errorText)
    nextRaw[key] = patch[key]
  }
  if (hasOwnSetting(patch, 'maxConcurrentRuns')) {
    if (!isValidMaxConcurrentRuns(patch.maxConcurrentRuns)) {
      throw new Error(
        `同时运行的对话上限必须是 ${MIN_MAX_CONCURRENT_RUNS} 到 ${MAX_MAX_CONCURRENT_RUNS} 之间的整数`
      )
    }
    nextRaw.maxConcurrentRuns = patch.maxConcurrentRuns
  }
}

function applyPolicyAndUpdatePatch(
  patch: Record<string, unknown>,
  nextRaw: Record<string, unknown>
): void {
  if (hasOwnSetting(patch, 'fileOpenConversationLayout')) {
    if (
      patch.fileOpenConversationLayout !== 'sidebar' &&
      patch.fileOpenConversationLayout !== 'tab'
    ) {
      throw new Error('打开文件时的对话布局设置无效')
    }
    nextRaw.fileOpenConversationLayout = patch.fileOpenConversationLayout
  }
  if (hasOwnSetting(patch, 'defaultProjectPermissionMode')) {
    if (!isPermissionModeValue(patch.defaultProjectPermissionMode)) {
      throw new Error('默认项目安全策略设置无效')
    }
    nextRaw.defaultProjectPermissionMode = patch.defaultProjectPermissionMode
  }
  if (hasOwnSetting(patch, 'globalSecurityPolicy')) {
    if (!isValidGlobalSecurityPolicy(patch.globalSecurityPolicy)) {
      throw new Error('全局安全规则配置无效')
    }
    nextRaw.globalSecurityPolicy = normalizeGlobalSecurityPolicy(patch.globalSecurityPolicy)
  }
  if (hasOwnSetting(patch, 'appUpdateSource')) {
    if (!isAppUpdateSourceMode(patch.appUpdateSource)) {
      throw new Error('应用更新源设置无效')
    }
    nextRaw.appUpdateSource = patch.appUpdateSource
  }
  if (hasOwnSetting(patch, 'appUpdateCustomMirrorUrl')) {
    if (typeof patch.appUpdateCustomMirrorUrl !== 'string') {
      throw new Error('自定义镜像地址必须是字符串')
    }
    const normalizedMirror = normalizeAppUpdateCustomMirrorUrl(patch.appUpdateCustomMirrorUrl)
    if (normalizedMirror === null) {
      throw new Error('自定义镜像地址必须是有效的 https:// URL 且不能包含凭据、查询参数或锚点')
    }
    nextRaw.appUpdateCustomMirrorUrl = normalizedMirror
  }
  if (hasOwnSetting(patch, 'wrapperMirrors')) {
    const normalizedMirrors = normalizeWrapperMirrorSettings(patch.wrapperMirrors, {
      allowDirect: false
    })
    if (normalizedMirrors === null) {
      throw new Error(
        'Wrapper / Conda 镜像源配置无效：容器镜像源请填写有效域名，Conda 镜像源请填写有效的 http(s):// URL'
      )
    }
    nextRaw.wrapperMirrors = normalizedMirrors
  }
}

export function updateAppSettings(patch: unknown, agentDir = getPhiAgentDir()): PhiAppSettings {
  if (!isRecord(patch)) {
    throw new Error('设置更新内容无效')
  }

  const raw = readRawSettings(agentDir, { strict: true })
  const nextRaw = { ...raw }
  applyAppearanceAndWorkspacePatch(patch, nextRaw)
  applyBooleanAndConcurrencyPatch(patch, nextRaw)
  applyPolicyAndUpdatePatch(patch, nextRaw)

  const settings = appSettingsFromRaw(nextRaw, agentDir)
  writeRawSettings(nextRaw, agentDir)
  return settings
}
