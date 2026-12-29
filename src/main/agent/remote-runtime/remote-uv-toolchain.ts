import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'

import { errorMessage } from '../../../shared/errorCodes'
import { desktopFetch } from '../desktop-fetch'
import { readHostRemoteMicromambaMirrorPrefix } from '../remote-micromamba-mirror-store'
import { getPhiAgentDir } from '../runtime-paths'
import { getBundledResourceDir } from '../runtime/runtime-adapter'
import { shellQuote } from '../wrappers/remote-ssh-session'
import type { HostCapabilityProfile } from '../workspace-host/types'
import { untilAbort } from './abort-wait'
import type { RemoteRuntimeWorkspace } from './types'

export type RemoteUvPlatform = 'linux-x64' | 'linux-arm64'

export interface RemoteUvReleasePlan {
  version: string
  platform: RemoteUvPlatform
  url: string
  sha256: string
  archivePath: string
  mirrorPrefixes: readonly string[]
}

interface RuntimeUvManifest {
  uv?: {
    version?: string
    platforms?: Readonly<
      Record<
        string,
        {
          url?: string
          sha256?: string
          archivePath?: string
          mirrorPrefixes?: readonly string[]
        }
      >
    >
  }
}

const PROBE_TIMEOUT_MS = 10_000
const PROVISION_TIMEOUT_MS = 5 * 60_000
const DESKTOP_DOWNLOAD_TIMEOUT_MS = 2 * 60_000
const MAX_SCRIPT_OUTPUT_BYTES = 64 * 1024

interface SharedRemoteUvFlight {
  promise: Promise<string>
  controller: AbortController
  settled: boolean
  waiters: number
}

const inflightUvInstalls = new Map<string, SharedRemoteUvFlight>()
const localArchiveDownloads = new Map<string, Promise<string>>()

export function remoteUvPath(runtimeRoot: string, version: string): string {
  return posix.join(runtimeRoot, 'bin', `uv-${version}`, 'uv')
}

export function remoteUvTargetPlatform(
  platform: HostCapabilityProfile['platform']
): RemoteUvPlatform {
  if (platform.os.toLowerCase() !== 'linux') {
    throw new Error(
      `Unsupported: remote uv currently supports Linux only (detected ${platform.os})`
    )
  }
  if (platform.libc && platform.libc.name !== 'glibc') {
    throw new Error(
      `Unsupported: remote uv requires glibc; detected ${platform.libc.name || 'unknown libc'}`
    )
  }
  const arch = platform.arch.toLowerCase()
  if (['x86_64', 'amd64', 'x64'].includes(arch)) {
    return 'linux-x64'
  }
  if (['aarch64', 'arm64'].includes(arch)) {
    return 'linux-arm64'
  }
  throw new Error(`Unsupported: remote uv does not support architecture ${platform.arch}`)
}

export function describeRemoteUvRelease(
  platform: HostCapabilityProfile['platform'],
  options: { manifestPath?: string } = {}
): RemoteUvReleasePlan {
  const target = remoteUvTargetPlatform(platform)
  const manifestPath =
    options.manifestPath ?? join(getBundledResourceDir('runtime'), 'manifest.json')
  let manifest: RuntimeUvManifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as RuntimeUvManifest
  } catch {
    throw new Error('Unable to read the uv runtime manifest')
  }
  const version = manifest.uv?.version?.trim()
  const entry = manifest.uv?.platforms?.[target]
  if (
    !version ||
    !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(version) ||
    !entry ||
    typeof entry.url !== 'string' ||
    typeof entry.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(entry.sha256) ||
    typeof entry.archivePath !== 'string' ||
    !entry.archivePath.trim()
  ) {
    throw new Error(`Invalid uv runtime manifest entry for ${target}`)
  }
  const mirrorPrefixes = Array.isArray(entry.mirrorPrefixes)
    ? entry.mirrorPrefixes.filter(
        (prefix): prefix is string =>
          typeof prefix === 'string' && prefix.startsWith('https://') && prefix.endsWith('/')
      )
    : []
  return {
    version,
    platform: target,
    url: entry.url,
    sha256: entry.sha256.toLowerCase(),
    archivePath: entry.archivePath,
    mirrorPrefixes
  }
}

export function remoteUvCandidateUrls(
  plan: Pick<RemoteUvReleasePlan, 'url' | 'mirrorPrefixes'>,
  userMirrorPrefix?: string
): string[] {
  const prefixes = [...(userMirrorPrefix ? [userMirrorPrefix] : []), ...plan.mirrorPrefixes]
  return [...new Set([plan.url, ...prefixes.map((prefix) => `${prefix}${plan.url}`)])]
}

export interface EnsureRemoteUvOptions {
  agentDir?: string
  manifestPath?: string
  fetch?: typeof globalThis.fetch
  onStatus?: (message: string) => void
}

export async function ensureRemoteUvBinary(
  workspace: RemoteRuntimeWorkspace,
  signal: AbortSignal,
  options: EnsureRemoteUvOptions = {}
): Promise<string> {
  signal.throwIfAborted()
  if (workspace.uvPath) {
    return workspace.uvPath
  }

  const plan = describeRemoteUvRelease(workspace.runtimeHost.capabilities().platform, {
    manifestPath: options.manifestPath
  })
  const targetBinary = remoteUvPath(workspace.runtimeRoot, plan.version)
  if (await probeInstalledRemoteUv(workspace, targetBinary, plan.sha256, signal)) {
    return targetBinary
  }

  const flightKey = `${workspace.hostId ?? ''}\0${workspace.runtimeRoot}\0${plan.version}\0${plan.sha256}`
  const existing = inflightUvInstalls.get(flightKey)
  if (existing) {
    existing.waiters += 1
    try {
      return await untilAbort(existing.promise, signal)
    } catch (joinError) {
      if (signal.aborted) throw joinError
      if (await probeInstalledRemoteUv(workspace, targetBinary, plan.sha256, signal)) {
        return targetBinary
      }
      // Initiator workspace may have closed after initiator abort; retry on caller's own live workspace.
    } finally {
      existing.waiters -= 1
      if (existing.waiters <= 0 && !existing.settled) {
        existing.controller.abort()
        if (inflightUvInstalls.get(flightKey) === existing) {
          inflightUvInstalls.delete(flightKey)
        }
      }
    }
  }

  const controller = new AbortController()
  const entry: SharedRemoteUvFlight = {
    promise: Promise.resolve(targetBinary),
    controller,
    settled: false,
    waiters: 1
  }
  entry.promise = provisionRemoteUv(
    workspace,
    plan,
    targetBinary,
    controller.signal,
    options
  ).finally(() => {
    entry.settled = true
    if (inflightUvInstalls.get(flightKey) === entry) {
      inflightUvInstalls.delete(flightKey)
    }
  })
  inflightUvInstalls.set(flightKey, entry)
  // Prevent unhandled rejection if caller aborts while background provision settles.
  void entry.promise.catch(() => undefined)
  try {
    return await untilAbort(entry.promise, signal)
  } finally {
    entry.waiters -= 1
    if (entry.waiters <= 0 && !entry.settled) {
      entry.controller.abort(signal.reason)
      if (inflightUvInstalls.get(flightKey) === entry) {
        inflightUvInstalls.delete(flightKey)
      }
    }
  }
}

async function probeInstalledRemoteUv(
  workspace: RemoteRuntimeWorkspace,
  targetBinary: string,
  expectedSha256: string,
  signal: AbortSignal
): Promise<boolean> {
  const stampPath = posix.join(posix.dirname(targetBinary), '.archive-sha256')
  const script = [
    'set -eu',
    `phi_bin=${shellQuote(targetBinary)}`,
    `phi_stamp=${shellQuote(stampPath)}`,
    '[ ! -L "$phi_bin" ] && [ -f "$phi_bin" ] && [ -x "$phi_bin" ] || exit 1',
    '[ ! -L "$phi_stamp" ] && [ -f "$phi_stamp" ] || exit 1',
    `phi_actual=$(tr -d ' \\t\\r\\n' < "$phi_stamp")`,
    `[ "$phi_actual" = ${shellQuote(expectedSha256)} ] || exit 1`,
    'printf "READY\\n"'
  ].join('\n')
  const res = await workspace.execWithInput(`${script}\n`, {
    signal,
    timeoutMs: PROBE_TIMEOUT_MS,
    maxOutputBytes: 4 * 1024
  })
  return res.code === 0 && res.stdout.includes('READY')
}

async function provisionRemoteUv(
  workspace: RemoteRuntimeWorkspace,
  plan: RemoteUvReleasePlan,
  targetBinary: string,
  signal: AbortSignal,
  options: EnsureRemoteUvOptions
): Promise<string> {
  const agentDir = options.agentDir ?? getPhiAgentDir()
  let userMirrorPrefix: string | undefined
  if (workspace.hostProfileId) {
    try {
      userMirrorPrefix = readHostRemoteMicromambaMirrorPrefix(workspace.hostProfileId, agentDir)
    } catch {
      userMirrorPrefix = undefined
    }
  }
  const urls = remoteUvCandidateUrls(plan, userMirrorPrefix)

  options.onStatus?.(`Provisioning remote uv ${plan.version} toolchain...`)
  const directOk = await tryDirectRemoteUvInstall(workspace, plan, urls, targetBinary, signal)
  if (directOk) {
    return targetBinary
  }

  signal.throwIfAborted()
  options.onStatus?.(`Relaying verified uv ${plan.version} archive to remote host...`)
  const localArchive = await obtainVerifiedLocalUvArchive(
    plan,
    urls,
    agentDir,
    signal,
    options.fetch
  )
  await relayLocalUvArchiveToRemote(workspace, plan, localArchive, targetBinary, signal)
  return targetBinary
}

function remoteSha256ShellFunctions(): string[] {
  return [
    'phi_sha256() {',
    '  if command -v sha256sum >/dev/null 2>&1; then sha256sum -- "$1" | awk \'{print tolower($1)}\'',
    '  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -- "$1" | awk \'{print tolower($1)}\'',
    '  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$1" | awk \'{print tolower($NF)}\'',
    '  else return 43; fi',
    '}'
  ]
}

function remoteExtractAndActivateLines(
  runtimeRoot: string,
  targetDir: string,
  plan: RemoteUvReleasePlan
): string[] {
  return [
    `phi_actual=$(phi_sha256 "$phi_archive")`,
    `[ "$phi_actual" = ${shellQuote(plan.sha256)} ] || { printf 'uv archive sha256 mismatch: got %s\\n' "$phi_actual" >&2; exit 45; }`,
    'mkdir -p -- "$phi_stage/unpacked"',
    'tar -xzf "$phi_archive" -C "$phi_stage/unpacked"',
    `phi_extracted="$phi_stage/unpacked/"${shellQuote(plan.archivePath)}`,
    '[ ! -L "$phi_extracted" ] && [ -f "$phi_extracted" ] || { printf "extracted uv binary missing\\n" >&2; exit 46; }',
    'mkdir -p -- "$phi_stage/final"',
    'mv -f -- "$phi_extracted" "$phi_stage/final/uv"',
    'chmod 0700 "$phi_stage/final/uv"',
    '"$phi_stage/final/uv" --version >/dev/null',
    `printf '%s\\n' ${shellQuote(plan.sha256)} > "$phi_stage/final/.archive-sha256"`,
    'chmod 0600 "$phi_stage/final/.archive-sha256"',
    `phi_target_dir=${shellQuote(targetDir)}`,
    'if [ -L "$phi_target_dir" ]; then exit 42; fi',
    'phi_backup=""',
    'if [ -e "$phi_target_dir" ]; then',
    `  phi_backup="$phi_target_dir.old-$$-${randomUUID().slice(0, 8)}"`,
    '  mv -- "$phi_target_dir" "$phi_backup" 2>/dev/null || true',
    'fi',
    'if ! mv -- "$phi_stage/final" "$phi_target_dir"; then',
    '  if [ -n "$phi_backup" ] && [ ! -e "$phi_target_dir" ]; then mv -- "$phi_backup" "$phi_target_dir" 2>/dev/null || true; fi',
    '  [ -x "$phi_target_dir/uv" ] || exit 47',
    'fi',
    'if [ -n "$phi_backup" ]; then rm -rf -- "$phi_backup" 2>/dev/null || true; fi',
    `[ -d ${shellQuote(runtimeRoot)} ]`
  ]
}

async function tryDirectRemoteUvInstall(
  workspace: RemoteRuntimeWorkspace,
  plan: RemoteUvReleasePlan,
  urls: readonly string[],
  targetBinary: string,
  signal: AbortSignal
): Promise<boolean> {
  const binRoot = posix.join(workspace.runtimeRoot, 'bin')
  const targetDir = posix.dirname(targetBinary)
  const quotedUrls = urls.map(shellQuote).join(' ')
  const script = [
    'set -eu',
    'umask 077',
    `phi_root=${shellQuote(workspace.runtimeRoot)}`,
    `phi_bin_root=${shellQuote(binRoot)}`,
    'if [ -L "$phi_root" ] || [ -L "$phi_bin_root" ]; then exit 42; fi',
    'mkdir -p -m 700 -- "$phi_bin_root" || [ -d "$phi_bin_root" ]',
    '[ ! -L "$phi_bin_root" ] || exit 42',
    ...remoteSha256ShellFunctions(),
    'phi_stage=$(mktemp -d "$phi_bin_root/.uv-stage.XXXXXX")',
    'trap \'rm -rf -- "$phi_stage" 2>/dev/null || true\' 0 1 2 3 15',
    'phi_archive="$phi_stage/uv.tar.gz"',
    'phi_downloaded=0',
    `for phi_url in ${quotedUrls}; do`,
    '  rm -f -- "$phi_archive"',
    '  if command -v curl >/dev/null 2>&1; then',
    '    if curl -fsSL --connect-timeout 15 --max-time 180 -o "$phi_archive" "$phi_url" 2>/dev/null; then',
    `      if [ "$(phi_sha256 "$phi_archive" || true)" = ${shellQuote(plan.sha256)} ]; then phi_downloaded=1; break; fi`,
    '    fi',
    '  elif command -v wget >/dev/null 2>&1; then',
    '    if wget -q -T 30 -O "$phi_archive" "$phi_url" 2>/dev/null; then',
    `      if [ "$(phi_sha256 "$phi_archive" || true)" = ${shellQuote(plan.sha256)} ]; then phi_downloaded=1; break; fi`,
    '    fi',
    '  fi',
    'done',
    '[ "$phi_downloaded" -eq 1 ] || exit 44',
    ...remoteExtractAndActivateLines(workspace.runtimeRoot, targetDir, plan)
  ].join('\n')

  const res = await workspace.execWithInput(`${script}\n`, {
    signal,
    timeoutMs: PROVISION_TIMEOUT_MS,
    maxOutputBytes: MAX_SCRIPT_OUTPUT_BYTES
  })
  if (res.code === 42) {
    throw new Error('The remote runtime bin path contains an unsafe symlink')
  }
  return res.code === 0
}

async function obtainVerifiedLocalUvArchive(
  plan: RemoteUvReleasePlan,
  urls: readonly string[],
  agentDir: string,
  signal: AbortSignal,
  fetchOverride?: typeof globalThis.fetch
): Promise<string> {
  const fetchImpl = desktopFetch(fetchOverride)
  const cacheDir = join(agentDir, 'cache', 'remote-uv', plan.version)
  const archivePath = join(cacheDir, `uv-${plan.platform}.tar.gz`)
  if (existsSync(archivePath)) {
    try {
      const digest = createHash('sha256').update(readFileSync(archivePath)).digest('hex')
      if (digest === plan.sha256) return archivePath
    } catch {
      // Re-download corrupted or unreadable cached archive.
    }
  }

  const localKey = `${agentDir}\0${plan.version}\0${plan.platform}\0${plan.sha256}`
  const inflightLocal = localArchiveDownloads.get(localKey)
  if (inflightLocal) {
    return untilAbort(inflightLocal, signal)
  }

  const downloadPromise = (async (): Promise<string> => {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
    const errors: string[] = []
    for (const url of urls) {
      const tempPath = `${archivePath}.tmp-${process.pid}-${randomUUID()}`
      const timer = new AbortController()
      const timeout = setTimeout(
        () => timer.abort(new Error('uv download timed out')),
        DESKTOP_DOWNLOAD_TIMEOUT_MS
      )
      timeout.unref?.()
      try {
        const response = await fetchImpl(url, { redirect: 'follow', signal: timer.signal })
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`)
        }
        const bytes = Buffer.from(await response.arrayBuffer())
        const actual = createHash('sha256').update(bytes).digest('hex')
        if (actual !== plan.sha256) {
          throw new Error(`SHA-256 mismatch (expected ${plan.sha256}, got ${actual})`)
        }
        writeFileSync(tempPath, bytes, { mode: 0o600 })
        renameSync(tempPath, archivePath)
        return archivePath
      } catch (error) {
        rmSync(tempPath, { force: true })
        errors.push(`${new URL(url).hostname}: ${errorMessage(error)}`)
      } finally {
        clearTimeout(timeout)
      }
    }

    throw new Error(
      `Unable to provision remote uv ${plan.version}: remote direct download failed and desktop download could not reach any mirror (${errors.join('; ')})`
    )
  })().finally(() => {
    if (localArchiveDownloads.get(localKey) === downloadPromise) {
      localArchiveDownloads.delete(localKey)
    }
  })
  localArchiveDownloads.set(localKey, downloadPromise)
  void downloadPromise.catch(() => undefined)
  return untilAbort(downloadPromise, signal)
}

async function relayLocalUvArchiveToRemote(
  workspace: RemoteRuntimeWorkspace,
  plan: RemoteUvReleasePlan,
  localArchivePath: string,
  targetBinary: string,
  signal: AbortSignal
): Promise<void> {
  const relDir = 'bin'
  await workspace.runtimeHost.fs.mkdirp(relDir)
  const relayRelPath = posix.join(relDir, `.uv-relay-${randomUUID()}.tar.gz`)
  const relayAbsPath = posix.join(workspace.runtimeRoot, relayRelPath)
  const targetDir = posix.dirname(targetBinary)

  try {
    if (workspace.runtimeHost.transfer?.uploadFile) {
      await workspace.runtimeHost.transfer.uploadFile(localArchivePath, relayAbsPath, { signal })
    } else {
      const content = readFileSync(localArchivePath)
      await workspace.runtimeHost.fs.writeAtomic(relayRelPath, content)
    }
    signal.throwIfAborted()

    const script = [
      'set -eu',
      'umask 077',
      `phi_root=${shellQuote(workspace.runtimeRoot)}`,
      `phi_bin_root=${shellQuote(posix.join(workspace.runtimeRoot, 'bin'))}`,
      `phi_relay=${shellQuote(relayAbsPath)}`,
      'if [ -L "$phi_root" ] || [ -L "$phi_bin_root" ] || [ -L "$phi_relay" ]; then exit 42; fi',
      '[ -f "$phi_relay" ] || { printf "relayed uv archive missing\\n" >&2; exit 44; }',
      ...remoteSha256ShellFunctions(),
      'phi_stage=$(mktemp -d "$phi_bin_root/.uv-stage.XXXXXX")',
      'trap \'rm -rf -- "$phi_stage" "$phi_relay" 2>/dev/null || true\' 0 1 2 3 15',
      'phi_archive="$phi_relay"',
      ...remoteExtractAndActivateLines(workspace.runtimeRoot, targetDir, plan)
    ].join('\n')

    const res = await workspace.execWithInput(`${script}\n`, {
      signal,
      timeoutMs: PROVISION_TIMEOUT_MS,
      maxOutputBytes: MAX_SCRIPT_OUTPUT_BYTES
    })
    if (res.code === 42) {
      throw new Error('The remote runtime bin path contains an unsafe symlink')
    }
    if (res.code !== 0) {
      throw new Error(
        `Failed to activate relayed uv ${plan.version} on remote host: ${res.stderr.trim() || `exit code ${res.code}`}`
      )
    }
  } finally {
    await workspace.runtimeHost.fs.remove(relayRelPath, { force: true }).catch(() => undefined)
  }
}
