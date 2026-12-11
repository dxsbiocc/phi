export type AppUpdateInstallMode = 'auto-replace' | 'open-installer' | 'manual'

export type AppUpdateSourceMode = 'auto' | 'official-mirror' | 'github' | 'custom'

export type AppUpdateSourceId = 'official-mirror' | 'github' | 'custom'

const APP_UPDATE_SOURCE_MODES = new Set<AppUpdateSourceMode>([
  'auto',
  'official-mirror',
  'github',
  'custom'
])

export function isAppUpdateSourceMode(value: unknown): value is AppUpdateSourceMode {
  return typeof value === 'string' && APP_UPDATE_SOURCE_MODES.has(value as AppUpdateSourceMode)
}

export function normalizeAppUpdateSourceMode(
  value: unknown,
  fallback: AppUpdateSourceMode = 'auto'
): AppUpdateSourceMode {
  return isAppUpdateSourceMode(value) ? value : fallback
}

/**
 * Validates and normalizes a user-supplied custom mirror base URL.
 * Empty input is allowed (clears the custom mirror). Non-empty input must be an
 * `https://` URL with no embedded credentials, query string, or fragment.
 */
export function normalizeAppUpdateCustomMirrorUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    if (parsed.search || parsed.hash) return null
    if (!parsed.hostname) return null
    return parsed.href.replace(/\/+$/, '')
  } catch {
    return null
  }
}

export interface AppUpdateAsset {
  name: string
  downloadUrl: string
  size: number
  checksumUrl?: string
  releaseTag?: string
  installMode: AppUpdateInstallMode
}

export interface AppUpdateCheck {
  status: 'available' | 'up-to-date' | 'error'
  currentVersion: string
  latestVersion?: string
  releaseTitle?: string
  releaseNotes?: string
  publishedAt?: string
  /** The release page to download from; only a page of Phi's own releases. */
  releasesUrl: string
  asset?: AppUpdateAsset
  checkedAt: string
  error?: string
}

export type AppUpdateDownloadStage =
  'idle' | 'downloading' | 'verifying' | 'downloaded' | 'installing' | 'error'

export interface AppUpdateDownloadState {
  stage: AppUpdateDownloadStage
  version?: string
  assetName?: string
  installMode?: AppUpdateInstallMode
  downloadedBytes: number
  totalBytes: number
  percent: number | null
  downloadedPath?: string
  sha256?: string
  activeSource?: AppUpdateSourceId
  retryAttempt?: number
  maxRetries?: number
  resumed?: boolean
  canResume?: boolean
  error?: string
}
