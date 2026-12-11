import { spawn } from 'node:child_process'
import { chmod, copyFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'

import type {
  AppUpdateAsset,
  AppUpdateCheck,
  AppUpdateDownloadState,
  AppUpdateSourceId,
  AppUpdateSourceMode
} from '../shared/appUpdateTypes'
import { errorMessage } from '../shared/errorCodes'
import { DEFAULT_UI_LANGUAGE, type UiLanguage } from '../shared/uiLanguage'
import {
  checkForAppUpdate,
  isTrustedChecksumUrl,
  resolveUpdateChecksumCandidates,
  resolveUpdateDownloadCandidates,
  type AppUpdatePlatformContext
} from './app-update-check'
import {
  buildMacAppReplaceCommand,
  prepareMacAppAutoReplace,
  type ExtractMacZipFn
} from './app-updater-macos'
import {
  DownloadChecksumMismatchError,
  DownloadHttpError,
  DownloadStallError,
  calcPercent,
  classifyDownloadError,
  computeFileSha256,
  delayWithAbort,
  inspectResumablePart,
  isHttp2ProtocolError,
  parseContentRange,
  parseSha256Sums,
  pruneSiblingVersionDirs,
  removePartFiles,
  streamDownloadToPartFile,
  writePartMeta
} from './app-updater-transfer'
import { nativeUiCopy, type NativeUiCopy } from './native-ui-copy'

export {
  classifyDownloadError,
  isHttp2ProtocolError,
  parseContentRange,
  parseSha256Sums,
  type DownloadErrorKind
} from './app-updater-transfer'

const CHECKSUM_TIMEOUT_MS = 15_000
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000, 6_000]
const DEFAULT_IDLE_TIMEOUT_MS = 20_000
const IDLE_DOWNLOAD_STATE: AppUpdateDownloadState = {
  stage: 'idle',
  downloadedBytes: 0,
  totalBytes: 0,
  percent: null
}

export interface AppUpdateSourceConfig {
  appUpdateSource: AppUpdateSourceMode
  appUpdateCustomMirrorUrl: string
}

export interface AppUpdateManagerOptions extends AppUpdatePlatformContext {
  updatesDir: string
  getVersion: () => string
  fetchImpl: typeof globalThis.fetch
  fallbackFetchImpl?: typeof globalThis.fetch
  openPath: (filePath: string) => Promise<string>
  quitApp: () => void
  onWillQuit: (listener: () => void) => void
  getUiLanguage?: () => UiLanguage
  getUpdateSourceConfig?: () => AppUpdateSourceConfig
  officialMirrorBaseUrl?: string | null
  retryDelaysMs?: readonly number[]
  idleTimeoutMs?: number
  extractMacZip?: ExtractMacZipFn
  spawnDetached?: (command: string, args: string[]) => void
  scheduleQuit?: (run: () => void) => void
  onStateChange?: (state: AppUpdateDownloadState) => void
}

function resolveCopy(options: AppUpdateManagerOptions): NativeUiCopy {
  return nativeUiCopy(options.getUiLanguage?.() ?? options.language ?? DEFAULT_UI_LANGUAGE)
}

function resolveSourceConfig(options: AppUpdateManagerOptions): AppUpdateSourceConfig {
  const configured = options.getUpdateSourceConfig?.()
  return {
    appUpdateSource: configured?.appUpdateSource ?? options.sourceMode ?? 'auto',
    appUpdateCustomMirrorUrl: configured?.appUpdateCustomMirrorUrl ?? ''
  }
}

export interface AppUpdateManager {
  check: () => Promise<AppUpdateCheck>
  getState: () => AppUpdateDownloadState
  download: () => Promise<AppUpdateDownloadState>
  cancelDownload: () => AppUpdateDownloadState
  install: () => Promise<void>
}

function defaultSpawnDetached(command: string, args: string[]): void {
  spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false }).unref()
}

async function fetchChecksumFromUrl(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  userAgent: string,
  assetName: string,
  signal: AbortSignal,
  copy: NativeUiCopy
): Promise<string> {
  const timeoutController = new AbortController()
  const onOuterAbort = (): void => timeoutController.abort()
  signal.addEventListener('abort', onOuterAbort, { once: true })
  const timer = setTimeout(() => timeoutController.abort(), CHECKSUM_TIMEOUT_MS)
  try {
    const response = await fetchImpl(url, {
      headers: { 'User-Agent': userAgent },
      credentials: 'omit',
      signal: timeoutController.signal
    })
    if (!response.ok) {
      throw new DownloadHttpError(response.status, copy.updateFetchChecksumFailed(response.status))
    }
    const expected = parseSha256Sums(await response.text()).get(assetName)
    if (!expected) throw new Error(copy.updateChecksumEntryMissing(assetName))
    return expected
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onOuterAbort)
  }
}

async function fetchChecksumWithRetries(
  rt: ManagerRuntime,
  url: string,
  userAgent: string,
  assetName: string,
  signal: AbortSignal,
  copy: NativeUiCopy
): Promise<string> {
  let attempt = 0
  let useFallback = false
  const maxRetries = rt.retryDelaysMs.length
  while (true) {
    if (signal.aborted) throw new Error('Aborted')
    const activeFetch =
      useFallback && rt.options.fallbackFetchImpl
        ? rt.options.fallbackFetchImpl
        : rt.options.fetchImpl
    try {
      return await fetchChecksumFromUrl(activeFetch, url, userAgent, assetName, signal, copy)
    } catch (error) {
      if (signal.aborted) throw error
      if (classifyDownloadError(error, signal) !== 'retryable' || attempt >= maxRetries) throw error
      if (isHttp2ProtocolError(error) && rt.options.fallbackFetchImpl) useFallback = true
      await delayWithAbort(rt.retryDelaysMs[attempt++] ?? 0, signal)
    }
  }
}

async function fetchChecksumForAsset(
  rt: ManagerRuntime,
  version: string,
  asset: AppUpdateAsset,
  sourceMode: AppUpdateSourceMode,
  userAgent: string,
  signal: AbortSignal,
  copy: NativeUiCopy
): Promise<string> {
  if (!asset.checksumUrl && sourceMode !== 'official-mirror') {
    throw new Error(copy.updateMissingChecksumFile)
  }
  const officialMirrorBaseUrl = rt.options.officialMirrorBaseUrl
  const candidates = resolveUpdateChecksumCandidates({
    asset,
    version,
    sourceMode,
    officialMirrorBaseUrl
  }).filter((c) => isTrustedChecksumUrl(c.url, officialMirrorBaseUrl))
  if (candidates.length === 0) throw new Error(copy.updateMissingChecksumFile)

  let lastError: unknown
  for (const candidate of candidates) {
    try {
      return await fetchChecksumWithRetries(rt, candidate.url, userAgent, asset.name, signal, copy)
    } catch (error) {
      if (signal.aborted) throw error
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(copy.updateMissingChecksumFile)
}

async function tryReuseCachedInstaller(
  rt: ManagerRuntime,
  finalPath: string,
  version: string,
  asset: AppUpdateAsset,
  targetSha256: string
): Promise<AppUpdateDownloadState | null> {
  const existingStat = await stat(finalPath).catch(() => null)
  if (!existingStat?.isFile()) return null
  const base = { version, assetName: asset.name, installMode: asset.installMode, percent: 100 }
  rt.setState({
    ...base,
    stage: 'verifying',
    downloadedBytes: existingStat.size,
    totalBytes: existingStat.size
  })
  const existing = await computeFileSha256(finalPath)
  if (existing.sha256 !== targetSha256) {
    await rm(finalPath, { force: true })
    return null
  }
  return rt.setState({
    ...base,
    stage: 'downloaded',
    downloadedBytes: existing.size,
    totalBytes: existing.size,
    downloadedPath: finalPath,
    sha256: existing.sha256
  })
}

async function executeVerifiedInstall(
  rt: ManagerRuntime,
  targetPath: string,
  targetMode: AppUpdateAsset['installMode'],
  copy: NativeUiCopy
): Promise<void> {
  const registerQuitHookOnce = (hook: () => void): void => {
    if (rt.installQuitRegistered) return
    rt.installQuitRegistered = true
    rt.options.onWillQuit(hook)
  }
  if (targetMode === 'auto-replace' && rt.platform === 'darwin') {
    const bundlePath = rt.options.macAppBundlePath?.trim()
    if (!bundlePath) throw new Error(copy.updateMacAppNotWritable)
    const prepared = await prepareMacAppAutoReplace({
      zipPath: targetPath,
      targetAppPath: bundlePath,
      copy,
      extractZip: rt.options.extractMacZip
    })
    const helper = buildMacAppReplaceCommand(prepared)
    registerQuitHookOnce(() => rt.spawnDetached(helper.command, helper.args))
    rt.scheduleQuit(rt.options.quitApp)
    return
  }
  if (targetMode === 'auto-replace' && rt.platform === 'win32') {
    registerQuitHookOnce(() => rt.spawnDetached(targetPath, ['--updated', '--force-run', '/S']))
    rt.scheduleQuit(rt.options.quitApp)
    return
  }
  if (targetMode === 'auto-replace' && rt.platform === 'linux') {
    const appImagePath = rt.env.APPIMAGE?.trim()
    if (!appImagePath) throw new Error(copy.updateMissingAppImagePath)
    const stagingPath = `${appImagePath}.phi-update-${process.pid}`
    await copyFile(targetPath, stagingPath)
    await chmod(stagingPath, 0o755)
    await rename(stagingPath, appImagePath)
    registerQuitHookOnce(() => rt.spawnDetached(appImagePath, []))
    rt.scheduleQuit(rt.options.quitApp)
    return
  }
  const openError = await rt.options.openPath(targetPath)
  if (openError.trim().length > 0) throw new Error(openError)
  rt.scheduleQuit(rt.options.quitApp)
}

interface ManagerRuntime {
  options: AppUpdateManagerOptions
  platform: NodeJS.Platform
  arch: string
  env: NodeJS.ProcessEnv
  retryDelaysMs: readonly number[]
  idleTimeoutMs: number
  spawnDetached: (command: string, args: string[]) => void
  scheduleQuit: (run: () => void) => void
  state: AppUpdateDownloadState
  latestCheck: AppUpdateCheck | null
  expectedSha256: string | null
  activeAbort: AbortController | null
  inFlightDownload: Promise<AppUpdateDownloadState> | null
  installQuitRegistered: boolean
  setState: (next: AppUpdateDownloadState) => AppUpdateDownloadState
}

interface DownloadContext {
  rt: ManagerRuntime
  version: string
  asset: AppUpdateAsset
  finalPath: string
  partPath: string
  metaPath: string
  userAgent: string
  targetSha256: string
  signal: AbortSignal
  copy: NativeUiCopy
}

function resolveRangeLayout(
  response: Response,
  resumeOffset: number,
  knownTotalBytes: number
): { append: boolean; baseOffset: number; totalBytes: number } | null {
  const cl = Number(response.headers.get('content-length') ?? 0)
  const validCl = Number.isFinite(cl) && cl > 0 ? cl : 0
  if (response.status === 206 && resumeOffset > 0) {
    const parsed = parseContentRange(response.headers.get('content-range'))
    if (parsed && parsed.start === resumeOffset) {
      return {
        append: true,
        baseOffset: resumeOffset,
        totalBytes: parsed.total ?? (validCl > 0 ? resumeOffset + validCl : knownTotalBytes)
      }
    }
    if (parsed && parsed.start === 0) {
      return {
        append: false,
        baseOffset: 0,
        totalBytes: parsed.total ?? (validCl || knownTotalBytes)
      }
    }
    return null
  }
  return { append: false, baseOffset: 0, totalBytes: validCl || knownTotalBytes }
}

async function finalizeVerifiedPart(
  ctx: DownloadContext,
  activeSource?: AppUpdateSourceId
): Promise<AppUpdateDownloadState> {
  const { rt, version, asset, partPath, metaPath, finalPath, targetSha256, copy } = ctx
  const partStat = await stat(partPath)
  const base = { version, assetName: asset.name, installMode: asset.installMode, percent: 100 }
  rt.setState({
    ...base,
    stage: 'verifying',
    downloadedBytes: partStat.size,
    totalBytes: partStat.size,
    ...(activeSource ? { activeSource } : {})
  })
  const verified = await computeFileSha256(partPath)
  if (verified.sha256 !== targetSha256) {
    await removePartFiles(partPath, metaPath)
    throw new DownloadChecksumMismatchError(copy.updateSha256Mismatch)
  }
  await rename(partPath, finalPath)
  await rm(metaPath, { force: true }).catch(() => undefined)
  rt.expectedSha256 = targetSha256
  void pruneSiblingVersionDirs(rt.options.updatesDir, version)
  return rt.setState({
    ...base,
    stage: 'downloaded',
    downloadedBytes: verified.size,
    totalBytes: verified.size,
    downloadedPath: finalPath,
    sha256: verified.sha256,
    ...(activeSource ? { activeSource } : {})
  })
}

async function tryFinalizeCompletePart(
  ctx: DownloadContext,
  activeSource?: AppUpdateSourceId
): Promise<AppUpdateDownloadState | null> {
  try {
    return await finalizeVerifiedPart(ctx, activeSource)
  } catch (error) {
    if (error instanceof DownloadChecksumMismatchError) return null
    throw error
  }
}

function emitDownloadingState(
  ctx: DownloadContext,
  downloadedBytes: number,
  totalBytes: number,
  extra: Pick<AppUpdateDownloadState, 'activeSource' | 'resumed' | 'retryAttempt' | 'maxRetries'>
): void {
  ctx.rt.setState({
    stage: 'downloading',
    version: ctx.version,
    assetName: ctx.asset.name,
    installMode: ctx.asset.installMode,
    downloadedBytes,
    totalBytes,
    percent: calcPercent(downloadedBytes, totalBytes),
    ...extra
  })
}

async function runSingleDownloadAttempt(
  ctx: DownloadContext,
  candidate: { source: AppUpdateSourceId; url: string },
  opts: { attempt: number; maxRetries: number; useFallbackTransport: boolean }
): Promise<{ done?: AppUpdateDownloadState; restart416?: boolean }> {
  const { rt, version, asset, partPath, metaPath, userAgent, targetSha256, signal, copy } = ctx
  const partInfo = await inspectResumablePart(ctx)
  const { resumeOffset, totalBytes: knownTotalBytes } = partInfo
  emitDownloadingState(ctx, resumeOffset, knownTotalBytes, {
    activeSource: candidate.source,
    ...(resumeOffset > 0 ? { resumed: true } : {}),
    ...(opts.attempt > 0 ? { retryAttempt: opts.attempt, maxRetries: opts.maxRetries } : {})
  })

  const attemptController = new AbortController()
  const onOuterAbort = (): void => attemptController.abort()
  signal.addEventListener('abort', onOuterAbort, { once: true })
  try {
    const headers: Record<string, string> = { 'User-Agent': userAgent }
    if (resumeOffset > 0) {
      headers.Range = `bytes=${resumeOffset}-`
      if (partInfo.etag && partInfo.sourceUrl === candidate.url) headers['If-Range'] = partInfo.etag
    }
    const activeFetch =
      opts.useFallbackTransport && rt.options.fallbackFetchImpl
        ? rt.options.fallbackFetchImpl
        : rt.options.fetchImpl
    const response = await activeFetch(candidate.url, {
      headers,
      credentials: 'omit',
      signal: attemptController.signal
    })
    if (response.status === 416) {
      if (resumeOffset > 0 && (knownTotalBytes === 0 || resumeOffset === knownTotalBytes)) {
        const verified = await tryFinalizeCompletePart(ctx, candidate.source)
        if (verified) return { done: verified }
      }
      return { restart416: true }
    }
    if (!response.ok) {
      throw new DownloadHttpError(
        response.status,
        copy.updateDownloadInstallerFailed(response.status)
      )
    }
    const layout = resolveRangeLayout(response, resumeOffset, knownTotalBytes)
    if (!layout) {
      await removePartFiles(partPath, metaPath)
      throw new DownloadStallError(copy.updateDownloadStreamUnavailable)
    }
    const etag = response.headers.get('etag')?.trim() || undefined
    await writePartMeta(metaPath, {
      version,
      assetName: asset.name,
      expectedSha256: targetSha256,
      totalBytes: layout.totalBytes,
      ...(etag ? { etag } : {}),
      sourceUrl: candidate.url
    })
    await streamDownloadToPartFile({
      response,
      partPath,
      append: layout.append,
      baseOffset: layout.baseOffset,
      totalBytes: layout.totalBytes,
      idleTimeoutMs: rt.idleTimeoutMs,
      attemptController,
      copy,
      onProgress: (downloadedBytes, totalBytes) => {
        emitDownloadingState(ctx, downloadedBytes, totalBytes, {
          activeSource: candidate.source,
          ...(layout.baseOffset > 0 ? { resumed: true } : {})
        })
      }
    })
    return { done: await finalizeVerifiedPart(ctx, candidate.source) }
  } finally {
    signal.removeEventListener('abort', onOuterAbort)
  }
}

async function downloadFromCandidateWithRetries(
  ctx: DownloadContext,
  candidate: { source: AppUpdateSourceId; url: string }
): Promise<{ done?: AppUpdateDownloadState; lastError?: unknown }> {
  const { rt, partPath, metaPath, signal, copy } = ctx
  const maxRetries = rt.retryDelaysMs.length
  let attempt = 0
  let restartedAfter416 = false
  let useFallbackTransport = false

  while (true) {
    if (signal.aborted) throw new Error('Aborted')
    try {
      const outcome = await runSingleDownloadAttempt(ctx, candidate, {
        attempt,
        maxRetries,
        useFallbackTransport
      })
      if (outcome.done) return { done: outcome.done }
      if (outcome.restart416 && !restartedAfter416) {
        restartedAfter416 = true
        await removePartFiles(partPath, metaPath)
        continue
      }
      throw new DownloadHttpError(416, copy.updateDownloadInstallerFailed(416))
    } catch (error) {
      if (signal.aborted) throw error
      const kind = classifyDownloadError(error, signal)
      if (kind === 'fatal') throw error
      if (kind === 'switch-source') return { lastError: error }
      if (isHttp2ProtocolError(error) && rt.options.fallbackFetchImpl && !useFallbackTransport) {
        useFallbackTransport = true
      }
      if (attempt >= maxRetries) return { lastError: error }
      const delayMs = rt.retryDelaysMs[attempt] ?? 0
      attempt += 1
      const currentSize = (await stat(partPath).catch(() => null))?.size ?? rt.state.downloadedBytes
      emitDownloadingState(ctx, currentSize, rt.state.totalBytes, {
        activeSource: candidate.source,
        retryAttempt: attempt,
        maxRetries,
        ...(currentSize > 0 ? { resumed: true } : {})
      })
      await delayWithAbort(delayMs, signal)
    }
  }
}

async function downloadAndVerifyInstaller(
  ctx: DownloadContext,
  sourceConfig: AppUpdateSourceConfig
): Promise<AppUpdateDownloadState> {
  const candidates = resolveUpdateDownloadCandidates({
    asset: ctx.asset,
    version: ctx.version,
    sourceMode: sourceConfig.appUpdateSource,
    customMirrorUrl: sourceConfig.appUpdateCustomMirrorUrl,
    officialMirrorBaseUrl: ctx.rt.options.officialMirrorBaseUrl
  })
  if (candidates.length === 0) throw new Error(ctx.copy.updateUntrustedDownloadUrl)

  const initialPart = await inspectResumablePart(ctx)
  if (
    initialPart.resumeOffset > 0 &&
    initialPart.totalBytes > 0 &&
    initialPart.resumeOffset === initialPart.totalBytes
  ) {
    const verified = await tryFinalizeCompletePart(ctx)
    if (verified) return verified
  }

  let lastError: unknown
  for (const candidate of candidates) {
    const outcome = await downloadFromCandidateWithRetries(ctx, candidate)
    if (outcome.done) return outcome.done
    lastError = outcome.lastError
  }
  throw lastError instanceof Error ? lastError : new Error(ctx.copy.updateUntrustedDownloadUrl)
}

async function performAssetDownload(
  rt: ManagerRuntime,
  version: string,
  asset: AppUpdateAsset
): Promise<AppUpdateDownloadState> {
  const copy = resolveCopy(rt.options)
  const sourceConfig = resolveSourceConfig(rt.options)
  const candidates = resolveUpdateDownloadCandidates({
    asset,
    version,
    sourceMode: sourceConfig.appUpdateSource,
    customMirrorUrl: sourceConfig.appUpdateCustomMirrorUrl,
    officialMirrorBaseUrl: rt.options.officialMirrorBaseUrl
  })
  if (candidates.length === 0) {
    throw new Error(copy.updateUntrustedDownloadUrl)
  }
  const controller = new AbortController()
  rt.activeAbort = controller
  const versionDir = path.join(rt.options.updatesDir, version)
  const finalPath = path.join(versionDir, asset.name)
  const partPath = `${finalPath}.part`
  const metaPath = `${partPath}.meta.json`
  const userAgent = `Phi/${rt.options.getVersion()}`

  rt.setState({
    stage: 'downloading',
    version,
    assetName: asset.name,
    installMode: asset.installMode,
    downloadedBytes: 0,
    totalBytes: asset.size,
    percent: asset.size > 0 ? 0 : null,
    activeSource: candidates[0]?.source
  })

  try {
    await mkdir(versionDir, { recursive: true })
    const targetSha256 = await fetchChecksumForAsset(
      rt,
      version,
      asset,
      sourceConfig.appUpdateSource,
      userAgent,
      controller.signal,
      copy
    )
    const reused = await tryReuseCachedInstaller(rt, finalPath, version, asset, targetSha256)
    if (reused) {
      rt.expectedSha256 = targetSha256
      void pruneSiblingVersionDirs(rt.options.updatesDir, version)
      return reused
    }
    return await downloadAndVerifyInstaller(
      {
        rt,
        version,
        asset,
        finalPath,
        partPath,
        metaPath,
        userAgent,
        targetSha256,
        signal: controller.signal,
        copy
      },
      sourceConfig
    )
  } catch (error) {
    const partSize = (await stat(partPath).catch(() => null))?.size ?? 0
    const canResume = partSize > 0
    if (controller.signal.aborted) {
      if (rt.activeAbort && rt.activeAbort !== controller) return rt.state
      return rt.setState({
        ...IDLE_DOWNLOAD_STATE,
        ...(canResume ? { version, canResume: true } : {})
      })
    }
    return rt.setState({
      stage: 'error',
      version,
      assetName: asset.name,
      installMode: asset.installMode,
      downloadedBytes: canResume ? partSize : rt.state.downloadedBytes,
      totalBytes: rt.state.totalBytes,
      percent:
        canResume && rt.state.totalBytes > 0
          ? calcPercent(partSize, rt.state.totalBytes)
          : rt.state.percent,
      ...(rt.state.activeSource ? { activeSource: rt.state.activeSource } : {}),
      ...(canResume ? { canResume: true } : {}),
      error: errorMessage(error)
    })
  } finally {
    if (rt.activeAbort === controller) rt.activeAbort = null
  }
}

async function performInstall(rt: ManagerRuntime): Promise<void> {
  const copy = resolveCopy(rt.options)
  if (rt.state.stage !== 'downloaded' || !rt.state.downloadedPath || !rt.expectedSha256) {
    throw new Error(copy.updateInstallerNotReady)
  }
  const targetPath = rt.state.downloadedPath
  const targetMode = rt.state.installMode ?? 'open-installer'
  const snapshot = { ...rt.state }
  rt.setState({ ...snapshot, stage: 'installing' })

  try {
    const verified = await computeFileSha256(targetPath)
    if (verified.sha256 !== rt.expectedSha256) {
      await rm(targetPath, { force: true }).catch(() => undefined)
      rt.expectedSha256 = null
      throw new Error(copy.updatePreInstallVerifyFailed)
    }
    await executeVerifiedInstall(rt, targetPath, targetMode, copy)
  } catch (error) {
    rt.setState({ ...snapshot, stage: 'error', error: errorMessage(error) })
    throw error
  }
}

export function createAppUpdateManager(options: AppUpdateManagerOptions): AppUpdateManager {
  const rt: ManagerRuntime = {
    options,
    platform: options.platform ?? process.platform,
    arch: options.arch ?? process.arch,
    env: options.env ?? process.env,
    retryDelaysMs: options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS,
    idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    spawnDetached: options.spawnDetached ?? defaultSpawnDetached,
    scheduleQuit: options.scheduleQuit ?? ((run: () => void) => void setImmediate(run)),
    state: { ...IDLE_DOWNLOAD_STATE },
    latestCheck: null,
    expectedSha256: null,
    activeAbort: null,
    inFlightDownload: null,
    installQuitRegistered: false,
    setState: (next) => {
      rt.state = next
      options.onStateChange?.(rt.state)
      return rt.state
    }
  }

  const check = async (): Promise<AppUpdateCheck> => {
    const sourceConfig = resolveSourceConfig(options)
    const result = await checkForAppUpdate(options.getVersion(), options.fetchImpl, undefined, {
      platform: rt.platform,
      arch: rt.arch,
      env: rt.env,
      language: options.getUiLanguage?.() ?? options.language,
      macAppBundlePath: options.macAppBundlePath,
      sourceMode: sourceConfig.appUpdateSource,
      officialMirrorBaseUrl: options.officialMirrorBaseUrl
    })
    rt.latestCheck = result
    const stale =
      Boolean(rt.state.version) &&
      rt.state.version !== result.latestVersion &&
      rt.state.stage !== 'downloading'
    if (result.status !== 'available' || !result.latestVersion || stale) {
      rt.expectedSha256 = null
      rt.setState({ ...IDLE_DOWNLOAD_STATE })
    }
    return result
  }

  const download = async (): Promise<AppUpdateDownloadState> => {
    if (rt.inFlightDownload) {
      if (rt.activeAbort && !rt.activeAbort.signal.aborted) return rt.inFlightDownload
      await rt.inFlightDownload.catch(() => undefined)
    }
    const resolved = rt.latestCheck ?? (await check())
    if (resolved.status !== 'available' || !resolved.latestVersion || !resolved.asset) {
      return rt.setState({
        ...IDLE_DOWNLOAD_STATE,
        stage: 'error',
        version: resolved.latestVersion,
        error: resolved.error ?? resolveCopy(options).updateNoPlatformInstaller
      })
    }
    if (
      rt.state.stage === 'downloaded' &&
      rt.state.version === resolved.latestVersion &&
      rt.state.downloadedPath &&
      rt.expectedSha256 &&
      (await stat(rt.state.downloadedPath).catch(() => null))?.isFile()
    ) {
      return rt.state
    }
    const task = performAssetDownload(rt, resolved.latestVersion, resolved.asset).finally(() => {
      if (rt.inFlightDownload === task) rt.inFlightDownload = null
    })
    rt.inFlightDownload = task
    return task
  }

  return {
    check,
    getState: () => rt.state,
    download,
    cancelDownload: () => {
      const hadProgress = rt.state.downloadedBytes > 0
      const version = rt.state.version
      rt.activeAbort?.abort()
      rt.activeAbort = null
      return rt.setState({
        ...IDLE_DOWNLOAD_STATE,
        ...(hadProgress ? { version, canResume: true } : {})
      })
    },
    install: () => performInstall(rt)
  }
}
