import { isRecord } from './guards'

/**
 * Optional mirror settings for Wrapper container registries (Docker Hub, Quay.io)
 * and Conda channels (`conda-forge`, `bioconda`).
 *
 * Global defaults live in `PhiAppSettings.wrapperMirrors` and apply to both local
 * and remote runs. Remote connections may override individual fields in
 * `RemoteHpcSettings.mirrors`, including setting a field to `WRAPPER_MIRROR_DIRECT`
 * (`'direct'`) to bypass an inherited global mirror and connect directly.
 */

export const WRAPPER_MIRROR_DIRECT = 'direct' as const

export interface WrapperMirrorSettings {
  /** Docker Hub registry mirror host (e.g. `docker.m.daocloud.io`), or `'direct'` on a remote override. */
  dockerRegistry?: string
  /** Quay.io registry mirror host (e.g. `quay.m.daocloud.io`), or `'direct'` on a remote override. */
  quayRegistry?: string
  /** Conda channel mirror base URL (e.g. `https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud`), or `'direct'` on a remote override. */
  condaMirrorBaseUrl?: string
}

export interface ResolvedWrapperMirrors {
  dockerRegistry?: string
  quayRegistry?: string
  condaMirrorBaseUrl?: string
}

export interface WrapperMirrorPreset {
  readonly value: string
  readonly label: string
}

export const DOCKER_REGISTRY_MIRROR_PRESETS: readonly WrapperMirrorPreset[] = [
  { value: 'docker.m.daocloud.io', label: 'DaoCloud (docker.m.daocloud.io)' },
  { value: 'docker.1ms.run', label: '1ms (docker.1ms.run)' },
  { value: 'docker.xuanyuan.me', label: 'Xuanyuan (docker.xuanyuan.me)' }
] as const

export const QUAY_REGISTRY_MIRROR_PRESETS: readonly WrapperMirrorPreset[] = [
  { value: 'quay.m.daocloud.io', label: 'DaoCloud (quay.m.daocloud.io)' },
  { value: 'quay.nju.edu.cn', label: 'NJU (quay.nju.edu.cn)' }
] as const

export const CONDA_MIRROR_PRESETS: readonly WrapperMirrorPreset[] = [
  {
    value: 'https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud',
    label: 'TUNA (mirrors.tuna.tsinghua.edu.cn)'
  },
  {
    value: 'https://mirrors.bfsu.edu.cn/anaconda/cloud',
    label: 'BFSU (mirrors.bfsu.edu.cn)'
  },
  {
    value: 'https://mirrors.ustc.edu.cn/anaconda/cloud',
    label: 'USTC (mirrors.ustc.edu.cn)'
  },
  {
    value: 'https://mirrors.nju.edu.cn/anaconda/cloud',
    label: 'NJU (mirrors.nju.edu.cn)'
  },
  {
    value: 'https://mirrors.sjtug.sjtu.edu.cn/anaconda/cloud',
    label: 'SJTUG (mirrors.sjtug.sjtu.edu.cn)'
  }
] as const

export const DEFAULT_WRAPPER_MIRRORS: WrapperMirrorSettings = {}

const REGISTRY_HOST_PATTERN =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*(?::\d{1,5})?(?:\/[a-zA-Z0-9._-]+)*$/

/**
 * Normalizes a container registry mirror host (`host[:port][/path]`).
 * Returns `undefined` when empty, `'direct'` when `allowDirect` is true and input is `'direct'`,
 * or `null` when invalid.
 */
export function normalizeRegistryMirrorHost(
  raw: unknown,
  options?: { allowDirect?: boolean }
): string | undefined | null {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.toLowerCase() === WRAPPER_MIRROR_DIRECT) {
    return options?.allowDirect ? WRAPPER_MIRROR_DIRECT : null
  }
  const withoutScheme = trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (
    !withoutScheme ||
    withoutScheme.includes('..') ||
    !REGISTRY_HOST_PATTERN.test(withoutScheme)
  ) {
    return null
  }
  const hostPart = withoutScheme.split('/')[0] ?? ''
  if (!hostPart.includes('.') && !hostPart.includes(':') && hostPart !== 'localhost') {
    return null
  }
  return withoutScheme
}

function isValidHttpMirrorUrl(parsed: URL): boolean {
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false
  return Boolean(parsed.hostname)
}

/**
 * Normalizes a Conda mirror base URL (`https://...` or `http://...` without credentials/query/hash).
 * Returns `undefined` when empty, `'direct'` when `allowDirect` is true and input is `'direct'`,
 * or `null` when invalid.
 */
export function normalizeCondaMirrorBaseUrl(
  raw: unknown,
  options?: { allowDirect?: boolean }
): string | undefined | null {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.toLowerCase() === WRAPPER_MIRROR_DIRECT) {
    return options?.allowDirect ? WRAPPER_MIRROR_DIRECT : null
  }
  if (/[\s'"\\`$]/.test(trimmed)) return null
  try {
    return isValidHttpMirrorUrl(new URL(trimmed)) ? trimmed.replace(/\/+$/, '') : null
  } catch {
    return null
  }
}

/**
 * Validates and normalizes a `WrapperMirrorSettings` object.
 * Returns `null` when `raw` is not an object or any field is invalid.
 */
export function normalizeWrapperMirrorSettings(
  raw: unknown,
  options?: { allowDirect?: boolean }
): WrapperMirrorSettings | null {
  if (raw === undefined || raw === null) return {}
  if (!isRecord(raw)) return null
  const dockerRegistry = normalizeRegistryMirrorHost(raw.dockerRegistry, options)
  if (dockerRegistry === null) return null
  const quayRegistry = normalizeRegistryMirrorHost(raw.quayRegistry, options)
  if (quayRegistry === null) return null
  const condaMirrorBaseUrl = normalizeCondaMirrorBaseUrl(raw.condaMirrorBaseUrl, options)
  if (condaMirrorBaseUrl === null) return null
  return {
    ...(dockerRegistry ? { dockerRegistry } : {}),
    ...(quayRegistry ? { quayRegistry } : {}),
    ...(condaMirrorBaseUrl ? { condaMirrorBaseUrl } : {})
  }
}

/** Lenient reader for persisted settings on disk: ignores invalid fields instead of throwing. */
export function sanitizeWrapperMirrorSettings(
  raw: unknown,
  options?: { allowDirect?: boolean }
): WrapperMirrorSettings {
  if (!isRecord(raw)) return {}
  const dockerRegistry = normalizeRegistryMirrorHost(raw.dockerRegistry, options)
  const quayRegistry = normalizeRegistryMirrorHost(raw.quayRegistry, options)
  const condaMirrorBaseUrl = normalizeCondaMirrorBaseUrl(raw.condaMirrorBaseUrl, options)
  return {
    ...(dockerRegistry ? { dockerRegistry } : {}),
    ...(quayRegistry ? { quayRegistry } : {}),
    ...(condaMirrorBaseUrl ? { condaMirrorBaseUrl } : {})
  }
}

function resolveField(
  globalValue: string | undefined,
  remoteValue: string | undefined
): string | undefined {
  if (remoteValue === WRAPPER_MIRROR_DIRECT) return undefined
  if (remoteValue) return remoteValue
  if (globalValue && globalValue !== WRAPPER_MIRROR_DIRECT) return globalValue
  return undefined
}

/**
 * Merges global default mirrors with optional per-remote-host overrides.
 * A remote field set to `'direct'` explicitly disables the inherited global mirror.
 */
export function resolveEffectiveWrapperMirrors(
  globalMirrors: WrapperMirrorSettings | undefined,
  remoteMirrors?: WrapperMirrorSettings
): ResolvedWrapperMirrors {
  const safeGlobal = sanitizeWrapperMirrorSettings(globalMirrors, { allowDirect: false })
  const safeRemote = sanitizeWrapperMirrorSettings(remoteMirrors, { allowDirect: true })
  const dockerRegistry = resolveField(safeGlobal.dockerRegistry, safeRemote.dockerRegistry)
  const quayRegistry = resolveField(safeGlobal.quayRegistry, safeRemote.quayRegistry)
  const condaMirrorBaseUrl = resolveField(
    safeGlobal.condaMirrorBaseUrl,
    safeRemote.condaMirrorBaseUrl
  )
  return {
    ...(dockerRegistry ? { dockerRegistry } : {}),
    ...(quayRegistry ? { quayRegistry } : {}),
    ...(condaMirrorBaseUrl ? { condaMirrorBaseUrl } : {})
  }
}

export function hasAnyWrapperMirror(mirrors: ResolvedWrapperMirrors | undefined): boolean {
  return Boolean(
    mirrors && (mirrors.dockerRegistry || mirrors.quayRegistry || mirrors.condaMirrorBaseUrl)
  )
}

/** Builds micromamba `mirrored_channels` map for `conda-forge` and `bioconda`. */
export function condaChannelMirrorsFromBaseUrl(
  condaMirrorBaseUrl: string | undefined
): Record<string, string> | undefined {
  const normalized = normalizeCondaMirrorBaseUrl(condaMirrorBaseUrl, { allowDirect: false })
  if (!normalized) return undefined
  return {
    'conda-forge': `${normalized}/conda-forge`,
    bioconda: `${normalized}/bioconda`
  }
}
