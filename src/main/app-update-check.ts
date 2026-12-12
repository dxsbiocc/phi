import { gt, valid } from 'semver'
import { parse as parseYaml } from 'yaml'

import {
  normalizeAppUpdateCustomMirrorUrl,
  type AppUpdateAsset,
  type AppUpdateCheck,
  type AppUpdateInstallMode,
  type AppUpdateSourceId,
  type AppUpdateSourceMode
} from '../shared/appUpdateTypes'
import { errorMessage } from '../shared/errorCodes'
import { DEFAULT_UI_LANGUAGE, type UiLanguage } from '../shared/uiLanguage'
import { nativeUiCopy, type NativeUiCopy } from './native-ui-copy'

/** Published (non-draft, non-prerelease) releases of this repository are the update source. */
export const RELEASES_REPOSITORY = 'dxsbiocc/phi'
export const RELEASES_PAGE_URL = `https://github.com/${RELEASES_REPOSITORY}/releases/latest`
export const RELEASE_DOWNLOAD_PREFIX = `https://github.com/${RELEASES_REPOSITORY}/releases/download/`
export const OFFICIAL_MIRROR_BASE_URL = 'https://dl.omicsagent.cn/phi/releases'
export const OFFICIAL_DOWNLOAD_PAGE_URL = 'https://phi.omicsagent.cn/'
const LATEST_RELEASE_API = `https://api.github.com/repos/${RELEASES_REPOSITORY}/releases/latest`
const RELEASES_ROOT_PATH = `/${RELEASES_REPOSITORY}/releases`
const RELEASE_TAG_PATH_PREFIX = `/${RELEASES_REPOSITORY}/releases/tag/`
const SAFE_RELEASE_TAG = /^[A-Za-z0-9._+-]+$/
const CHECK_TIMEOUT_MS = 10_000
const OFFICIAL_MIRROR_AUTO_TIMEOUT_MS = 4_000
const MAX_WEB_REDIRECT_HOPS = 4

export interface FetchResponseLike {
  ok: boolean
  status: number
  url?: string
  headers?: { get(name: string): string | null }
  json(): Promise<unknown>
  text?(): Promise<string>
}

export interface FetchInitLike {
  headers: Record<string, string>
  signal: AbortSignal
  credentials?: RequestCredentials
  redirect?: RequestRedirect
}

export type FetchLike = (url: string, init: FetchInitLike) => Promise<FetchResponseLike>

export interface AppUpdatePlatformContext {
  platform?: NodeJS.Platform
  arch?: string
  env?: NodeJS.ProcessEnv
  language?: UiLanguage
  /** Writable `.app` bundle path on macOS when in-place auto-replace is supported. */
  macAppBundlePath?: string | null
  sourceMode?: AppUpdateSourceMode
  /** Configured official mirror base URL (enabled in auto mode when non-empty). */
  officialMirrorBaseUrl?: string | null
  /** Optional override for the auto-mode official mirror probe timeout (ms). */
  officialMirrorTimeoutMs?: number
}

export interface AppUpdateDownloadCandidate {
  source: AppUpdateSourceId
  url: string
}

export interface AppUpdateChecksumCandidate {
  source: 'official-mirror' | 'github'
  url: string
}

interface ParsedGithubAsset {
  name: string
  downloadUrl: string
  size: number
}

type WebReleaseResolution = { kind: 'none' } | { kind: 'tag'; tag: string }

interface WebFallbackRequest {
  base: Pick<AppUpdateCheck, 'currentVersion' | 'checkedAt' | 'releasesUrl'>
  fetchImpl: FetchLike
  userAgent: string
  signal: AbortSignal
  copy: NativeUiCopy
  platformContext?: AppUpdatePlatformContext
}

interface ReleaseBuilderMetadata {
  sizes: Map<string, number>
  publishedAt?: string
  releaseNotes?: string
}

function versionOf(tag: unknown): string | undefined {
  if (typeof tag !== 'string') return undefined
  return valid(tag.replace(/^v/, '')) ?? undefined
}

function normalizeOfficialMirrorBaseUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const normalized = normalizeAppUpdateCustomMirrorUrl(raw)
  return normalized && normalized.length > 0 ? normalized : null
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isSafeRelativeUrlPath(relativePath: string): boolean {
  const trimmed = relativePath.replace(/\/+$/, '')
  if (!trimmed) return false
  for (const seg of trimmed.split('/')) {
    if (!seg) return false
    const decoded = decodeURIComponent(seg)
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      hasControlChar(decoded)
    ) {
      return false
    }
  }
  return true
}

function hasTrustedUrlPrefix(rawUrl: string, prefixUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const allowed = new URL(prefixUrl)
    if (
      parsed.protocol !== allowed.protocol ||
      parsed.origin !== allowed.origin ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return false
    }
    const requiredPath = allowed.pathname.endsWith('/') ? allowed.pathname : `${allowed.pathname}/`
    if (
      !parsed.pathname.startsWith(requiredPath) ||
      parsed.pathname.length <= requiredPath.length
    ) {
      return false
    }
    return isSafeRelativeUrlPath(parsed.pathname.slice(requiredPath.length))
  } catch {
    return false
  }
}

export function isTrustedChecksumUrl(url: string, officialMirrorBaseUrl?: string | null): boolean {
  if (hasTrustedUrlPrefix(url, RELEASE_DOWNLOAD_PREFIX)) return true
  const officialBase = normalizeOfficialMirrorBaseUrl(
    officialMirrorBaseUrl ?? OFFICIAL_MIRROR_BASE_URL
  )
  if (officialBase && hasTrustedUrlPrefix(url, `${officialBase}/`)) return true
  return hasTrustedUrlPrefix(url, `${OFFICIAL_MIRROR_BASE_URL}/`)
}

export function isTrustedReleasesPageUrl(url: string): boolean {
  return (
    hasTrustedUrlPrefix(url, `https://github.com/${RELEASES_REPOSITORY}/releases/`) ||
    url === OFFICIAL_DOWNLOAD_PAGE_URL ||
    hasTrustedUrlPrefix(url, OFFICIAL_DOWNLOAD_PAGE_URL)
  )
}

function isSafeAssetFileName(name: string): boolean {
  return (
    name.length > 0 && !name.includes('/') && !name.includes('\\') && name !== '.' && name !== '..'
  )
}

function isTrustedAssetEntry(
  name: string,
  downloadUrl: string,
  allowedPrefixes: readonly string[] = [RELEASE_DOWNLOAD_PREFIX]
): boolean {
  return (
    isSafeAssetFileName(name) &&
    allowedPrefixes.some((prefix) => hasTrustedUrlPrefix(downloadUrl, prefix))
  )
}

function parseTrustedAssets(
  raw: unknown,
  allowedPrefixes: readonly string[] = [RELEASE_DOWNLOAD_PREFIX]
): ParsedGithubAsset[] {
  if (!Array.isArray(raw)) return []
  const parsed: ParsedGithubAsset[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    const downloadUrl =
      typeof record.browser_download_url === 'string'
        ? record.browser_download_url.trim()
        : typeof record.url === 'string'
          ? record.url.trim()
          : ''
    const size = typeof record.size === 'number' && Number.isFinite(record.size) ? record.size : 0
    if (!isTrustedAssetEntry(name, downloadUrl, allowedPrefixes)) continue
    parsed.push({ name, downloadUrl, size: Math.max(0, size) })
  }
  return parsed
}

export function extractReleaseTagFromAsset(
  asset: Pick<AppUpdateAsset, 'downloadUrl' | 'releaseTag'>,
  fallbackVersion?: string
): string | undefined {
  if (asset.releaseTag && isSafeReleaseTag(asset.releaseTag)) return asset.releaseTag
  const prefixes = [RELEASE_DOWNLOAD_PREFIX, `${OFFICIAL_MIRROR_BASE_URL}/`]
  for (const prefix of prefixes) {
    if (!asset.downloadUrl.startsWith(prefix)) continue
    const rest = asset.downloadUrl.slice(prefix.length)
    const tag = rest.split('/')[0]?.trim()
    if (tag && isSafeReleaseTag(tag)) return tag
  }
  const normalizedVersion = versionOf(fallbackVersion)
  return normalizedVersion ? `v${normalizedVersion}` : undefined
}

function buildMirrorAssetUrl(baseUrl: string, tag: string, fileName: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`
}

export function resolveUpdateDownloadCandidates(input: {
  asset: AppUpdateAsset
  version?: string
  sourceMode?: AppUpdateSourceMode
  customMirrorUrl?: string
  officialMirrorBaseUrl?: string | null
}): AppUpdateDownloadCandidate[] {
  const { asset, version } = input
  if (!isSafeAssetFileName(asset.name)) return []
  const sourceMode: AppUpdateSourceMode = input.sourceMode ?? 'auto'
  const tag = extractReleaseTagFromAsset(asset, version)
  const githubUrl = asset.downloadUrl.startsWith(RELEASE_DOWNLOAD_PREFIX)
    ? asset.downloadUrl
    : tag
      ? `${RELEASE_DOWNLOAD_PREFIX}${tag}/${asset.name}`
      : undefined
  const configuredOfficialBase = normalizeOfficialMirrorBaseUrl(input.officialMirrorBaseUrl)
  const explicitOfficialBase = configuredOfficialBase ?? OFFICIAL_MIRROR_BASE_URL
  const officialUrl = tag ? buildMirrorAssetUrl(explicitOfficialBase, tag, asset.name) : undefined
  const normalizedCustom = input.customMirrorUrl
    ? normalizeAppUpdateCustomMirrorUrl(input.customMirrorUrl)
    : ''
  const customUrl =
    normalizedCustom && tag ? buildMirrorAssetUrl(normalizedCustom, tag, asset.name) : undefined

  const candidates: AppUpdateDownloadCandidate[] = []
  const pushUnique = (source: AppUpdateSourceId, url: string | undefined): void => {
    if (!url) return
    if (candidates.some((entry) => entry.url === url)) return
    candidates.push({ source, url })
  }

  if (sourceMode === 'official-mirror') {
    pushUnique('official-mirror', officialUrl)
  } else if (sourceMode === 'github') {
    pushUnique('github', githubUrl)
  } else if (sourceMode === 'custom') {
    pushUnique('custom', customUrl)
    pushUnique('github', githubUrl)
  } else {
    if (configuredOfficialBase) pushUnique('official-mirror', officialUrl)
    pushUnique('github', githubUrl)
  }
  return candidates
}

export function resolveUpdateChecksumCandidates(input: {
  asset: AppUpdateAsset
  version?: string
  sourceMode?: AppUpdateSourceMode
  officialMirrorBaseUrl?: string | null
}): AppUpdateChecksumCandidate[] {
  const { asset, version } = input
  const sourceMode: AppUpdateSourceMode = input.sourceMode ?? 'auto'
  const tag = extractReleaseTagFromAsset(asset, version)
  const configuredOfficialBase = normalizeOfficialMirrorBaseUrl(input.officialMirrorBaseUrl)
  const explicitOfficialBase = configuredOfficialBase ?? OFFICIAL_MIRROR_BASE_URL

  const githubChecksumUrl =
    asset.checksumUrl && asset.checksumUrl.startsWith(RELEASE_DOWNLOAD_PREFIX)
      ? asset.checksumUrl
      : tag
        ? `${RELEASE_DOWNLOAD_PREFIX}${tag}/SHA256SUMS.txt`
        : undefined
  const officialChecksumUrl =
    asset.checksumUrl && asset.checksumUrl.startsWith(`${explicitOfficialBase}/`)
      ? asset.checksumUrl
      : tag
        ? buildMirrorAssetUrl(explicitOfficialBase, tag, 'SHA256SUMS.txt')
        : undefined

  const candidates: AppUpdateChecksumCandidate[] = []
  const pushTrusted = (source: 'official-mirror' | 'github', url: string | undefined): void => {
    if (!url || !isTrustedChecksumUrl(url, explicitOfficialBase)) return
    if (candidates.some((entry) => entry.url === url)) return
    candidates.push({ source, url })
  }

  // Security invariant: custom mirrors NEVER serve SHA256SUMS.txt.
  if (sourceMode === 'official-mirror') {
    pushTrusted('official-mirror', officialChecksumUrl)
  } else if (sourceMode === 'auto') {
    if (configuredOfficialBase) pushTrusted('official-mirror', officialChecksumUrl)
    pushTrusted('github', githubChecksumUrl)
  } else {
    pushTrusted('github', githubChecksumUrl)
  }
  return candidates
}

function pickMacInstaller(
  assets: readonly ParsedGithubAsset[],
  macAppBundlePath: string | null | undefined
): { matched?: ParsedGithubAsset; installMode: AppUpdateInstallMode } {
  const canAutoReplace = typeof macAppBundlePath === 'string' && macAppBundlePath.trim().length > 0
  if (canAutoReplace) {
    const zipAsset = assets.find((item) => /^phi-[\w.-]+-arm64-mac\.zip$/i.test(item.name))
    if (zipAsset) {
      return { matched: zipAsset, installMode: 'auto-replace' }
    }
  }
  return {
    matched: assets.find((item) => /^phi-[\w.-]+\.dmg$/i.test(item.name)),
    installMode: 'open-installer'
  }
}

function pickLinuxInstaller(
  assets: readonly ParsedGithubAsset[],
  env: NodeJS.ProcessEnv
): { matched?: ParsedGithubAsset; installMode: AppUpdateInstallMode } {
  const hasAppImage = typeof env.APPIMAGE === 'string' && env.APPIMAGE.trim().length > 0
  if (hasAppImage) {
    return {
      matched: assets.find((item) => /^phi-[\w.-]+-x86_64\.appimage$/i.test(item.name)),
      installMode: 'auto-replace'
    }
  }
  return {
    matched:
      assets.find((item) => /^phi_[\w.-]+_amd64\.deb$/i.test(item.name)) ??
      assets.find((item) => /^phi-[\w.-]+-x86_64\.appimage$/i.test(item.name)),
    installMode: 'open-installer'
  }
}

/**
 * Picks the installer asset matching the current desktop OS/architecture and
 * pairs it with the release's `SHA256SUMS.txt` URL.
 */
export function selectReleaseUpdateAsset(
  rawAssets: unknown,
  context: AppUpdatePlatformContext = {},
  allowedPrefixes: readonly string[] = [RELEASE_DOWNLOAD_PREFIX]
): AppUpdateAsset | undefined {
  const assets = parseTrustedAssets(rawAssets, allowedPrefixes)
  if (assets.length === 0) return undefined
  const platform = context.platform ?? process.platform
  const arch = context.arch ?? process.arch
  const env = context.env ?? process.env
  const checksumAsset = assets.find((item) => item.name === 'SHA256SUMS.txt')

  let matched: ParsedGithubAsset | undefined
  let installMode: AppUpdateInstallMode = 'open-installer'

  if (platform === 'darwin' && arch === 'arm64') {
    const macChoice = pickMacInstaller(assets, context.macAppBundlePath)
    matched = macChoice.matched
    installMode = macChoice.installMode
  } else if (platform === 'win32' && arch === 'x64') {
    matched = assets.find((item) => /^phi-[\w.-]+-setup\.exe$/i.test(item.name))
    installMode = 'auto-replace'
  } else if (platform === 'linux' && arch === 'x64') {
    const linuxChoice = pickLinuxInstaller(assets, env)
    matched = linuxChoice.matched
    installMode = linuxChoice.installMode
  }

  if (!matched) return undefined
  return {
    name: matched.name,
    downloadUrl: matched.downloadUrl,
    size: matched.size,
    ...(checksumAsset ? { checksumUrl: checksumAsset.downloadUrl } : {}),
    installMode
  }
}

function nonEmptyString(value: unknown, trim = false): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = trim ? value.trim() : value
  return normalized.length > 0 ? normalized : undefined
}

function trustedReleaseUrl(value: unknown): string {
  return typeof value === 'string' &&
    value.startsWith(`https://github.com/${RELEASES_REPOSITORY}/releases/`)
    ? value
    : RELEASES_PAGE_URL
}

function parseReleasePayload(
  base: Pick<AppUpdateCheck, 'currentVersion' | 'checkedAt' | 'releasesUrl'>,
  release: Record<string, unknown>,
  copy: NativeUiCopy,
  platformContext?: AppUpdatePlatformContext
): AppUpdateCheck {
  const latestVersion = versionOf(release.tag_name)
  if (!latestVersion) {
    return { ...base, status: 'error', error: copy.updateInvalidReleaseVersion }
  }
  const current = valid(base.currentVersion)
  const available = current ? gt(latestVersion, current) : false
  const releaseTitle = nonEmptyString(release.name, true)
  const releaseNotes = nonEmptyString(release.body, true) ? String(release.body) : undefined
  const publishedAt = nonEmptyString(release.published_at)
  const asset = available ? selectReleaseUpdateAsset(release.assets, platformContext) : undefined
  return {
    ...base,
    status: available ? 'available' : 'up-to-date',
    latestVersion,
    releasesUrl: trustedReleaseUrl(release.html_url),
    ...(releaseTitle ? { releaseTitle } : {}),
    ...(releaseNotes ? { releaseNotes } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(asset ? { asset } : {})
  }
}

function safeGithubUrl(raw: string, base?: string): URL | undefined {
  try {
    const parsed = new URL(raw, base)
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com' ? parsed : undefined
  } catch {
    return undefined
  }
}

function classifyReleasePathname(pathname: string): WebReleaseResolution | undefined {
  const trimmed = pathname.replace(/\/+$/, '')
  if (trimmed === RELEASES_ROOT_PATH) return { kind: 'none' }
  if (!trimmed.startsWith(RELEASE_TAG_PATH_PREFIX)) return undefined
  const rawTag = trimmed.slice(RELEASE_TAG_PATH_PREFIX.length)
  if (!rawTag || rawTag.includes('/')) return undefined
  try {
    return { kind: 'tag', tag: decodeURIComponent(rawTag) }
  } catch {
    return undefined
  }
}

function resolveRedirectStep(
  response: FetchResponseLike,
  currentUrl: string
): { done?: WebReleaseResolution; nextUrl?: string } {
  if (response.status === 404) return { done: { kind: 'none' } }
  const location = response.headers?.get('location')?.trim()
  if (response.status >= 300 && response.status < 400 && location) {
    const target = safeGithubUrl(location, currentUrl)
    if (!target) return {}
    const classified = classifyReleasePathname(target.pathname)
    if (classified) return { done: classified }
    return target.pathname.startsWith(RELEASES_ROOT_PATH) ? { nextUrl: target.toString() } : {}
  }
  if (!response.ok || !response.url) return {}
  const finalUrl = safeGithubUrl(response.url, currentUrl)
  const classified = finalUrl ? classifyReleasePathname(finalUrl.pathname) : undefined
  return classified ? { done: classified } : {}
}

async function resolveLatestTagFromWeb(
  request: WebFallbackRequest
): Promise<WebReleaseResolution | undefined> {
  let currentUrl = RELEASES_PAGE_URL
  for (let hop = 0; hop < MAX_WEB_REDIRECT_HOPS; hop += 1) {
    const response = await request.fetchImpl(currentUrl, {
      headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': request.userAgent },
      credentials: 'omit',
      redirect: 'manual',
      signal: request.signal
    })
    const step = resolveRedirectStep(response, currentUrl)
    if (step.done) return step.done
    if (!step.nextUrl) return undefined
    currentUrl = step.nextUrl
  }
  return undefined
}

function latestMetadataFileName(platform: NodeJS.Platform): string | undefined {
  if (platform === 'darwin') return 'latest-mac.yml'
  if (platform === 'win32') return 'latest.yml'
  if (platform === 'linux') return 'latest-linux.yml'
  return undefined
}

async function fetchOptionalReleaseText(
  request: WebFallbackRequest,
  url: string
): Promise<string | undefined> {
  try {
    const response = await request.fetchImpl(url, {
      headers: { Accept: 'text/plain, application/yaml, */*', 'User-Agent': request.userAgent },
      credentials: 'omit',
      signal: request.signal
    })
    if (!response.ok || typeof response.text !== 'function') return undefined
    return await response.text()
  } catch (error) {
    if (request.signal.aborted) throw error
    return undefined
  }
}

function recordBuilderFileSize(
  sizes: Map<string, number>,
  rawUrl: unknown,
  rawSize: unknown
): void {
  if (typeof rawUrl !== 'string' || typeof rawSize !== 'number') return
  if (!Number.isFinite(rawSize) || rawSize <= 0) return
  const normalized = rawUrl.trim().replace(/\\/g, '/')
  if (!normalized || normalized.includes('..')) return
  const lastSegment = normalized.split('/').pop()?.trim() ?? ''
  if (!lastSegment) return
  sizes.set(lastSegment, rawSize)
  try {
    const decoded = decodeURIComponent(lastSegment).trim()
    if (decoded) sizes.set(decoded, rawSize)
  } catch {
    // Ignore malformed percent-encoding and keep the raw segment.
  }
}

function parseElectronBuilderMetadata(content: string | undefined): ReleaseBuilderMetadata {
  const sizes = new Map<string, number>()
  if (!content) return { sizes }
  try {
    const parsed = parseYaml(content)
    if (!parsed || typeof parsed !== 'object') return { sizes }
    const record = parsed as Record<string, unknown>
    const files = Array.isArray(record.files) ? record.files : []
    for (const entry of files) {
      if (entry && typeof entry === 'object') {
        const item = entry as Record<string, unknown>
        recordBuilderFileSize(sizes, item.url, item.size)
      }
    }
    recordBuilderFileSize(sizes, record.path, record.size)
    const publishedAt = nonEmptyString(record.releaseDate, true)
    const releaseNotes = nonEmptyString(record.releaseNotes, true)
      ? String(record.releaseNotes)
      : undefined
    return {
      sizes,
      ...(publishedAt ? { publishedAt } : {}),
      ...(releaseNotes ? { releaseNotes } : {})
    }
  } catch {
    return { sizes }
  }
}

function parseSha256AssetNames(content: string): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(rawLine.trim())
    if (!match) continue
    const rawTarget = match[2].trim().replace(/\\/g, '/')
    if (rawTarget.includes('..')) continue
    const fileName = rawTarget.split('/').pop()?.trim() ?? ''
    if (!fileName || /\s/.test(fileName) || seen.has(fileName)) continue
    seen.add(fileName)
    names.push(fileName)
  }
  return names
}

function buildAssetsFromSums(
  tag: string,
  sumsText: string,
  sizes: Map<string, number>
): Array<{ name: string; browser_download_url: string; size: number }> {
  const prefix = `${RELEASE_DOWNLOAD_PREFIX}${tag}/`
  const names = parseSha256AssetNames(sumsText)
  if (names.length === 0) return []
  const assets = names.map((name) => ({
    name,
    browser_download_url: `${prefix}${name}`,
    size: sizes.get(name) ?? 0
  }))
  if (!names.includes('SHA256SUMS.txt')) {
    assets.push({
      name: 'SHA256SUMS.txt',
      browser_download_url: `${prefix}SHA256SUMS.txt`,
      size: Buffer.byteLength(sumsText, 'utf8')
    })
  }
  return assets
}

function isSafeReleaseTag(tag: string): boolean {
  return SAFE_RELEASE_TAG.test(tag) && tag !== '.' && tag !== '..'
}

/**
 * Resolves the latest release via `github.com/.../releases/latest` + `SHA256SUMS.txt`
 * when `api.github.com` is rate-limited (HTTP 403/429, 60 req/hr per shared NAT IP)
 * or unreachable. Uses zero REST API quota.
 */
async function resolveViaWebRelease(
  request: WebFallbackRequest
): Promise<AppUpdateCheck | undefined> {
  try {
    const resolved = await resolveLatestTagFromWeb(request)
    if (!resolved) return undefined
    if (resolved.kind === 'none') return { ...request.base, status: 'up-to-date' }

    const { tag } = resolved
    const latestVersion = isSafeReleaseTag(tag) ? versionOf(tag) : undefined
    if (!latestVersion) {
      return { ...request.base, status: 'error', error: request.copy.updateInvalidReleaseVersion }
    }

    const releasesUrl = `https://github.com/${RELEASES_REPOSITORY}/releases/tag/${tag}`
    const current = valid(request.base.currentVersion)
    const available = current ? gt(latestVersion, current) : false
    if (!available) {
      return { ...request.base, status: 'up-to-date', latestVersion, releasesUrl }
    }

    const platform = request.platformContext?.platform ?? process.platform
    const metadataFile = latestMetadataFileName(platform)
    const downloadPrefix = `${RELEASE_DOWNLOAD_PREFIX}${tag}/`
    const [sumsText, metadataText] = await Promise.all([
      fetchOptionalReleaseText(request, `${downloadPrefix}SHA256SUMS.txt`),
      metadataFile
        ? fetchOptionalReleaseText(request, `${downloadPrefix}${metadataFile}`)
        : Promise.resolve(undefined)
    ])
    const metadata = parseElectronBuilderMetadata(metadataText)
    const asset = sumsText
      ? selectReleaseUpdateAsset(
          buildAssetsFromSums(tag, sumsText, metadata.sizes),
          request.platformContext
        )
      : undefined

    return {
      ...request.base,
      status: 'available',
      latestVersion,
      releasesUrl,
      ...(metadata.releaseNotes ? { releaseNotes: metadata.releaseNotes } : {}),
      ...(metadata.publishedAt ? { publishedAt: metadata.publishedAt } : {}),
      ...(asset ? { asset } : {})
    }
  } catch {
    return undefined
  }
}

async function resolveViaOfficialMirror(input: {
  mirrorBaseUrl: string
  base: Pick<AppUpdateCheck, 'currentVersion' | 'checkedAt' | 'releasesUrl'>
  fetchImpl: FetchLike
  userAgent: string
  signal: AbortSignal
  copy: NativeUiCopy
  platformContext?: AppUpdatePlatformContext
}): Promise<{ result?: AppUpdateCheck; error?: string }> {
  const { mirrorBaseUrl, base, fetchImpl, userAgent, signal, copy, platformContext } = input
  const latestUrl = `${mirrorBaseUrl}/latest.json`
  try {
    const response = await fetchImpl(latestUrl, {
      headers: { Accept: 'application/json', 'User-Agent': userAgent },
      credentials: 'omit',
      signal
    })
    if (!response.ok) {
      return {
        error: signal.aborted ? copy.updateCheckTimedOut : copy.updateHttpStatus(response.status)
      }
    }
    const rawPayload = await response.json()
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      return { error: copy.updateInvalidReleaseVersion }
    }
    const payload = rawPayload as Record<string, unknown>
    const rawTag = nonEmptyString(payload.tag, true) ?? nonEmptyString(payload.version, true)
    const latestVersion = versionOf(rawTag)
    if (!latestVersion) {
      return { error: copy.updateInvalidReleaseVersion }
    }
    const tag = rawTag && isSafeReleaseTag(rawTag) ? rawTag : `v${latestVersion}`
    const current = valid(base.currentVersion)
    const available = current ? gt(latestVersion, current) : false
    const releasesUrl = `https://github.com/${RELEASES_REPOSITORY}/releases/tag/${tag}`
    if (!available) {
      return { result: { ...base, status: 'up-to-date', latestVersion, releasesUrl } }
    }

    const allowedPrefixes = [`${mirrorBaseUrl}/`, RELEASE_DOWNLOAD_PREFIX]
    const rawAssets = Array.isArray(payload.assets) ? [...payload.assets] : []
    const checksumsUrl = nonEmptyString(payload.checksumsUrl, true)
    if (
      checksumsUrl &&
      isTrustedChecksumUrl(checksumsUrl, mirrorBaseUrl) &&
      !rawAssets.some(
        (item) =>
          item &&
          typeof item === 'object' &&
          (item as Record<string, unknown>).name === 'SHA256SUMS.txt'
      )
    ) {
      rawAssets.push({ name: 'SHA256SUMS.txt', url: checksumsUrl, size: 0 })
    }
    const selectedAsset = selectReleaseUpdateAsset(rawAssets, platformContext, allowedPrefixes)
    const asset = selectedAsset ? { ...selectedAsset, releaseTag: tag } : undefined
    const releaseTitle = nonEmptyString(payload.releaseTitle, true)
    const releaseNotes = nonEmptyString(payload.releaseNotes, true)
      ? String(payload.releaseNotes)
      : undefined
    const publishedAt = nonEmptyString(payload.publishedAt, true)
    return {
      result: {
        ...base,
        status: 'available',
        latestVersion,
        releasesUrl,
        ...(releaseTitle ? { releaseTitle } : {}),
        ...(releaseNotes ? { releaseNotes } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        ...(asset ? { asset } : {})
      }
    }
  } catch (error) {
    return { error: signal.aborted ? copy.updateCheckTimedOut : errorMessage(error) }
  }
}

async function probeOfficialMirrorWithBudget(input: {
  sourceMode: AppUpdateSourceMode
  mirrorBaseUrl: string
  base: Pick<AppUpdateCheck, 'currentVersion' | 'checkedAt' | 'releasesUrl'>
  fetchImpl: FetchLike
  userAgent: string
  outerSignal: AbortSignal
  copy: NativeUiCopy
  platformContext?: AppUpdatePlatformContext
}): Promise<{ result?: AppUpdateCheck; error?: string }> {
  const { sourceMode, outerSignal, platformContext } = input
  if (sourceMode !== 'auto') {
    return await resolveViaOfficialMirror({
      mirrorBaseUrl: input.mirrorBaseUrl,
      base: input.base,
      fetchImpl: input.fetchImpl,
      userAgent: input.userAgent,
      signal: outerSignal,
      copy: input.copy,
      platformContext
    })
  }
  const mirrorController = new AbortController()
  const mirrorTimeoutMs = Math.max(
    50,
    Math.min(
      CHECK_TIMEOUT_MS,
      platformContext?.officialMirrorTimeoutMs ?? OFFICIAL_MIRROR_AUTO_TIMEOUT_MS
    )
  )
  const onOuterAbort = (): void => mirrorController.abort()
  outerSignal.addEventListener('abort', onOuterAbort, { once: true })
  const mirrorTimer = setTimeout(() => mirrorController.abort(), mirrorTimeoutMs)
  try {
    return await resolveViaOfficialMirror({
      mirrorBaseUrl: input.mirrorBaseUrl,
      base: input.base,
      fetchImpl: input.fetchImpl,
      userAgent: input.userAgent,
      signal: mirrorController.signal,
      copy: input.copy,
      platformContext
    })
  } finally {
    clearTimeout(mirrorTimer)
    outerSignal.removeEventListener('abort', onOuterAbort)
  }
}

/**
 * Compares this build with the latest published release and extracts release
 * notes plus the verified platform installer asset when an update is available.
 */
export async function checkForAppUpdate(
  currentVersion: string,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
  now: () => Date = () => new Date(),
  platformContext?: AppUpdatePlatformContext
): Promise<AppUpdateCheck> {
  const checkedAt = now().toISOString()
  const base = { currentVersion, checkedAt, releasesUrl: RELEASES_PAGE_URL }
  const copy = nativeUiCopy(platformContext?.language ?? DEFAULT_UI_LANGUAGE)
  const userAgent = `Phi/${currentVersion}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS)
  const sourceMode: AppUpdateSourceMode = platformContext?.sourceMode ?? 'auto'
  const configuredOfficialMirror = normalizeOfficialMirrorBaseUrl(
    platformContext?.officialMirrorBaseUrl
  )
  const fallbackRequest: WebFallbackRequest = {
    base,
    fetchImpl,
    userAgent,
    signal: controller.signal,
    copy,
    platformContext
  }
  try {
    const mirrorBaseToTry =
      sourceMode === 'official-mirror'
        ? (configuredOfficialMirror ?? OFFICIAL_MIRROR_BASE_URL)
        : sourceMode === 'auto'
          ? configuredOfficialMirror
          : null
    if (mirrorBaseToTry) {
      const mirrorResolution = await probeOfficialMirrorWithBudget({
        sourceMode,
        mirrorBaseUrl: mirrorBaseToTry,
        base,
        fetchImpl,
        userAgent,
        outerSignal: controller.signal,
        copy,
        platformContext
      })
      if (mirrorResolution.result) return mirrorResolution.result
      if (sourceMode === 'official-mirror') {
        return {
          ...base,
          status: 'error',
          error: mirrorResolution.error ?? copy.updateCheckTimedOut
        }
      }
    }

    const response = await fetchImpl(LATEST_RELEASE_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': userAgent },
      credentials: 'omit',
      signal: controller.signal
    })
    if (response.status === 404) return { ...base, status: 'up-to-date' }
    if (!response.ok) {
      const fallback = await resolveViaWebRelease(fallbackRequest)
      if (fallback) return fallback
      return {
        ...base,
        status: 'error',
        error: controller.signal.aborted
          ? copy.updateCheckTimedOut
          : copy.updateHttpStatus(response.status)
      }
    }
    const release = (await response.json()) as Record<string, unknown>
    return parseReleasePayload(base, release, copy, platformContext)
  } catch (error) {
    if (!controller.signal.aborted) {
      const fallback = await resolveViaWebRelease(fallbackRequest)
      if (fallback) return fallback
    }
    return {
      ...base,
      status: 'error',
      error: controller.signal.aborted ? copy.updateCheckTimedOut : errorMessage(error)
    }
  } finally {
    clearTimeout(timer)
  }
}
