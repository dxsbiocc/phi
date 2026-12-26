import { useSyncExternalStore } from 'react'

import type { AppUpdateCheck, AppUpdateDownloadState } from '../../../shared/appUpdateTypes'
import { formatUserFacingError } from './userFacingError'

export interface AppUpdateCheckNoticeOptions {
  userInitiated?: boolean
}

type AppUpdateCheckListener = (
  result: AppUpdateCheck,
  options?: AppUpdateCheckNoticeOptions
) => void

let latestAppUpdateCheck: AppUpdateCheck | null = null
const appUpdateCheckListeners = new Set<AppUpdateCheckListener>()
const openAppUpdateDialogListeners = new Set<() => void>()

export const DEFAULT_APP_UPDATE_RELEASES_URL = 'https://github.com/dxsbiocc/phi/releases'

export function getLatestAppUpdateCheck(): AppUpdateCheck | null {
  return latestAppUpdateCheck
}

export function publishAppUpdateCheck(
  result: AppUpdateCheck,
  options?: AppUpdateCheckNoticeOptions
): void {
  if (result.status === 'available' || result.status === 'up-to-date') {
    latestAppUpdateCheck = result
  }
  for (const listener of appUpdateCheckListeners) {
    listener(result, options)
  }
}

export function subscribeAppUpdateCheck(listener: AppUpdateCheckListener): () => void {
  appUpdateCheckListeners.add(listener)
  return () => {
    appUpdateCheckListeners.delete(listener)
  }
}

export function requestOpenAppUpdateDialog(): void {
  for (const listener of openAppUpdateDialogListeners) {
    listener()
  }
}

export function subscribeOpenAppUpdateDialog(listener: () => void): () => void {
  openAppUpdateDialogListeners.add(listener)
  return () => {
    openAppUpdateDialogListeners.delete(listener)
  }
}

export function isAppUpdateDownloadActive(state: AppUpdateDownloadState): boolean {
  return (
    state.stage === 'downloading' || state.stage === 'verifying' || state.stage === 'installing'
  )
}

export function hasVisibleAppUpdateJob(state: AppUpdateDownloadState): boolean {
  return state.stage !== 'idle'
}

export function resolveAppUpdateDialogData(
  latestCheck: AppUpdateCheck | null,
  downloadState: AppUpdateDownloadState
): AppUpdateCheck | null {
  if (latestCheck?.status === 'available') {
    return latestCheck
  }
  if (downloadState.stage !== 'idle' && downloadState.version) {
    return {
      status: 'available',
      latestVersion: downloadState.version,
      currentVersion: '',
      releasesUrl: DEFAULT_APP_UPDATE_RELEASES_URL,
      checkedAt: '',
      ...(downloadState.assetName
        ? {
            asset: {
              name: downloadState.assetName,
              downloadUrl: '',
              size: downloadState.totalBytes,
              installMode: downloadState.installMode ?? 'manual'
            }
          }
        : {})
    }
  }
  return null
}

export function formatAppUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const mb = bytes / (1024 * 1024)
  if (mb >= 1) return `${mb.toFixed(1)} MB`
  const kb = bytes / 1024
  if (kb >= 1) return `${Math.round(kb)} KB`
  return `${Math.round(bytes)} B`
}

export function formatAppUpdateBytesPair(state: AppUpdateDownloadState): string {
  if (state.totalBytes > 0) {
    return `${formatAppUpdateBytes(state.downloadedBytes)} / ${formatAppUpdateBytes(state.totalBytes)}`
  }
  if (state.downloadedBytes > 0) {
    return formatAppUpdateBytes(state.downloadedBytes)
  }
  return ''
}

export function formatAppUpdateProgressText(state: AppUpdateDownloadState): string {
  if (state.totalBytes <= 0) return formatAppUpdateBytes(state.downloadedBytes)
  const suffix = state.percent !== null ? ` (${state.percent}%)` : ''
  return `${formatAppUpdateBytes(state.downloadedBytes)} / ${formatAppUpdateBytes(state.totalBytes)}${suffix}`
}

export function resetAppUpdateCheckStateForTests(): void {
  latestAppUpdateCheck = null
  appUpdateCheckListeners.clear()
  openAppUpdateDialogListeners.clear()
}

const VALID_DOWNLOAD_STAGES = new Set<AppUpdateDownloadState['stage']>([
  'idle',
  'downloading',
  'verifying',
  'downloaded',
  'installing',
  'error'
])

function isValidAppUpdateDownloadState(value: unknown): value is AppUpdateDownloadState {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    VALID_DOWNLOAD_STAGES.has((value as AppUpdateDownloadState).stage)
  )
}

const INITIAL_DOWNLOAD_STATE: AppUpdateDownloadState = {
  stage: 'idle',
  downloadedBytes: 0,
  totalBytes: 0,
  percent: null
}

class AppUpdateDownloadStore {
  private state: AppUpdateDownloadState = INITIAL_DOWNLOAD_STATE
  private readonly listeners = new Set<() => void>()
  private started = false

  getSnapshot = (): AppUpdateDownloadState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    this.start()
    return () => {
      this.listeners.delete(listener)
    }
  }

  readonly startDownload = async (): Promise<void> => {
    const api = typeof window === 'undefined' ? undefined : window.api
    if (typeof api?.downloadAppUpdate !== 'function') return
    try {
      const next = await api.downloadAppUpdate()
      this.setState(next)
    } catch (error) {
      this.setState({
        ...this.state,
        stage: 'error',
        error: formatUserFacingError(error)
      })
    }
  }

  readonly cancelDownload = async (): Promise<void> => {
    const api = typeof window === 'undefined' ? undefined : window.api
    if (typeof api?.cancelAppUpdateDownload !== 'function') return
    try {
      const next = await api.cancelAppUpdateDownload()
      this.setState(next)
    } catch {
      // Best-effort cancellation.
    }
  }

  readonly installUpdate = async (): Promise<void> => {
    const api = typeof window === 'undefined' ? undefined : window.api
    if (typeof api?.installAppUpdate !== 'function') return
    try {
      await api.installAppUpdate()
    } catch (error) {
      this.setState({
        ...this.state,
        stage: 'error',
        error: formatUserFacingError(error)
      })
    }
  }

  private start(): void {
    if (this.started) return
    this.started = true
    const api = typeof window === 'undefined' ? undefined : window.api
    if (!api) return
    api.onAppUpdateDownloadState?.((next) => this.setState(next))
    if (typeof api.getAppUpdateDownloadState === 'function') {
      void api
        .getAppUpdateDownloadState()
        .then((next) => {
          if (isValidAppUpdateDownloadState(next)) this.setState(next)
        })
        .catch(() => undefined)
    }
  }

  private setState(next: AppUpdateDownloadState): void {
    if (!isValidAppUpdateDownloadState(next)) return
    this.state = next
    for (const listener of this.listeners) listener()
  }

  setStateForTests(next: AppUpdateDownloadState): void {
    this.setState(next)
  }
}

let sharedStore: AppUpdateDownloadStore | undefined

function getStore(): AppUpdateDownloadStore {
  return (sharedStore ??= new AppUpdateDownloadStore())
}

export function setAppUpdateDownloadStateForTests(next: AppUpdateDownloadState): void {
  getStore().setStateForTests(next)
}

export function resetAppUpdateDownloadStateForTests(): void {
  getStore().setStateForTests(INITIAL_DOWNLOAD_STATE)
}

const noopSubscribe = (): (() => void) => () => undefined

export function useAppUpdateDownload(enabled = true): {
  downloadState: AppUpdateDownloadState
  startDownload: () => Promise<void>
  cancelDownload: () => Promise<void>
  installUpdate: () => Promise<void>
} {
  const store = getStore()
  const downloadState = useSyncExternalStore(
    enabled ? store.subscribe : noopSubscribe,
    store.getSnapshot,
    store.getSnapshot
  )
  return {
    downloadState,
    startDownload: store.startDownload,
    cancelDownload: store.cancelDownload,
    installUpdate: store.installUpdate
  }
}
