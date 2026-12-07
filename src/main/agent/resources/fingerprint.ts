import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync
} from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'

import { collectIncludedFiles } from '../wrappers/composition/includes'
import { isValidAssetFingerprint, isValidAssetKind, parseSharedAssetRecord } from './local-store'

const CONTAINER_DIRECTIVE = /^\s*container\s+(['"])([\s\S]*?)\1/gm
const CONDA_DIRECTIVE = /^\s*conda\s+(['"])([\s\S]*?)\1/gm
const RUNTIME_ONLY_PARAMS = new Set(['cpus', 'memory', 'time', 'outdir'])
const LARGE_FILE_THRESHOLD_BYTES = 64 * 1024 * 1024
const SAMPLE_CHUNK_BYTES = 1024 * 1024
const DIR_FILE_FULL_HASH_LIMIT_BYTES = 1024 * 1024
const DIR_SAMPLE_CHUNK_BYTES = 64 * 1024

export interface InputFingerprintResult {
  token: unknown
  upstreamAssetId?: string
  upstreamAssetIds?: string[]
}

export interface ComputeSharedAssetFingerprintInput {
  wrapperId: string
  outputId: string
  kind: string
  keyParams: readonly string[]
  params: Record<string, unknown>
  toolVersionFingerprint: string
  platform: {
    os: string
    arch: string
  }
  valueResolver?: (paramName: string, rawValue: unknown) => InputFingerprintResult
}

export interface SharedAssetFingerprintResult {
  fingerprint: string
  assetId: string
  canonicalKeyParams: Record<string, unknown>
  upstreamAssetIds: string[]
}

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

function normalizeText(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

function extractDirectiveLiterals(content: string, pattern: RegExp): string[] {
  const values: string[] = []
  for (const match of content.matchAll(pattern)) {
    const normalized = match[2].trim().replace(/\s+/g, ' ')
    if (normalized) values.push(normalized)
  }
  return values
}

function resolveCondaEnvFiles(nfFile: string, directives: string[]): string[] {
  const dir = dirname(nfFile)
  const paths = new Set<string>()
  for (const directive of directives) {
    const expanded = directive
      .replace(/\$\{?moduleDir\}?/g, dir)
      .replace(/\$\{?projectDir\}?/g, dir)
    for (const token of expanded.split(/\s+/)) {
      if (!/\.ya?ml$/i.test(token)) continue
      const candidate = isAbsolute(token) ? token : resolve(dir, token)
      if (existsSync(candidate) && statSync(candidate).isFile()) paths.add(candidate)
    }
  }
  for (const fallback of ['environment.yml', 'environment.yaml']) {
    const candidate = join(dir, fallback)
    if (directives.length > 0 && existsSync(candidate) && statSync(candidate).isFile()) {
      paths.add(candidate)
    }
  }
  return [...paths].sort()
}

function hashContainerToolVersion(files: string[]): string | undefined {
  const containers = new Set<string>()
  for (const file of files) {
    for (const literal of extractDirectiveLiterals(
      readFileSync(file, 'utf8'),
      CONTAINER_DIRECTIVE
    )) {
      containers.add(literal)
    }
  }
  if (containers.size === 0) return undefined
  const sorted = [...containers].sort()
  return `container:${sha256Hex(JSON.stringify(sorted)).slice(0, 16)}`
}

function hashCondaToolVersion(files: string[]): string | undefined {
  const directives = new Set<string>()
  const envContents = new Map<string, string>()
  for (const file of files) {
    const found = extractDirectiveLiterals(readFileSync(file, 'utf8'), CONDA_DIRECTIVE)
    for (const directive of found) directives.add(directive)
    for (const envFile of resolveCondaEnvFiles(file, found)) {
      if (!envContents.has(envFile)) {
        envContents.set(envFile, normalizeText(readFileSync(envFile, 'utf8')))
      }
    }
  }
  if (directives.size === 0 && envContents.size === 0) return undefined
  const payload = {
    directives: [...directives].sort(),
    envFiles: [...envContents.values()].sort()
  }
  return `conda:${sha256Hex(JSON.stringify(payload)).slice(0, 16)}`
}

export function extractWrapperToolVersionFingerprint(
  wrapperMainNf: string,
  profile: string
): string {
  const resolvedMain = resolve(wrapperMainNf)
  const baseDir = dirname(resolvedMain)
  const includedFiles = collectIncludedFiles(resolvedMain).sort((a, b) =>
    relative(baseDir, a).localeCompare(relative(baseDir, b))
  )
  const normalizedProfile = profile.trim().toLowerCase()
  if (normalizedProfile === 'docker' || normalizedProfile === 'singularity') {
    const containerHash = hashContainerToolVersion(includedFiles)
    if (containerHash) return containerHash
  }
  if (normalizedProfile === 'conda') {
    const condaHash = hashCondaToolVersion(includedFiles)
    if (condaHash) return condaHash
  }
  const workflowPayload = includedFiles.map((file) => ({
    path: relative(baseDir, file).split(sep).join('/'),
    content: normalizeText(readFileSync(file, 'utf8'))
  }))
  return `workflow:${sha256Hex(JSON.stringify(workflowPayload)).slice(0, 16)}`
}

function safeRealpathOrResolve(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

function resolvePosixAssetId(targetPath: string, assetsRoot: string): string | undefined {
  if (!targetPath.startsWith('/') || !assetsRoot.startsWith('/')) return undefined
  const rel = posix.relative(posix.normalize(assetsRoot), posix.normalize(targetPath))
  if (!rel || rel.startsWith('..') || posix.isAbsolute(rel)) return undefined
  const [kind, fingerprint] = rel.split('/')
  if (!kind || !fingerprint) return undefined
  if (!isValidAssetKind(kind) || !isValidAssetFingerprint(fingerprint)) return undefined
  return `${kind}/${fingerprint}`
}

function verifyLocalAssetManifest(
  assetsRoot: string,
  kind: string,
  fingerprint: string,
  requireManifest: boolean
): string | undefined {
  const expectedId = `${kind}/${fingerprint}`
  const manifestPath = join(assetsRoot, kind, fingerprint, 'asset.json')
  if (!existsSync(manifestPath)) {
    return requireManifest ? undefined : expectedId
  }
  try {
    const parsed = parseSharedAssetRecord(JSON.parse(readFileSync(manifestPath, 'utf8')))
    return parsed?.assetId === expectedId ? expectedId : undefined
  } catch {
    return undefined
  }
}

export function resolveUpstreamAssetIdFromPath(
  targetPath: string,
  assetsRoot: string,
  options?: { posixMode?: boolean; requireManifest?: boolean }
): string | undefined {
  if (!targetPath || !assetsRoot) return undefined
  if (options?.posixMode) return resolvePosixAssetId(targetPath, assetsRoot)

  const resolvedRoot = safeRealpathOrResolve(assetsRoot)
  const resolvedTarget = safeRealpathOrResolve(targetPath)
  const rel = relative(resolvedRoot, resolvedTarget)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
  const [kind, fingerprint] = rel.split(/[\\/]+/)
  if (!kind || !fingerprint || !isValidAssetKind(kind) || !isValidAssetFingerprint(fingerprint)) {
    return undefined
  }
  return verifyLocalAssetManifest(
    resolvedRoot,
    kind,
    fingerprint,
    options?.requireManifest === true
  )
}

function readChunk(fd: number, offset: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length)
  let totalRead = 0
  while (totalRead < length) {
    const bytes = readSync(fd, buffer, totalRead, length - totalRead, offset + totalRead)
    if (bytes === 0) break
    totalRead += bytes
  }
  return totalRead === length ? buffer : buffer.subarray(0, totalRead)
}

function hashFileFull(filePath: string): string {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(SAMPLE_CHUNK_BYTES)
  const fd = openSync(filePath, 'r')
  try {
    let bytesRead = readSync(fd, buffer, 0, buffer.length, null)
    while (bytesRead > 0) {
      hash.update(buffer.subarray(0, bytesRead))
      bytesRead = readSync(fd, buffer, 0, buffer.length, null)
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function hashFileSampled(filePath: string, size: number, chunkSize: number): string {
  const hash = createHash('sha256')
  hash.update(`${size}\n`)
  const fd = openSync(filePath, 'r')
  try {
    const headLen = Math.min(chunkSize, size)
    const midOffset = Math.max(0, Math.floor((size - chunkSize) / 2))
    const tailOffset = Math.max(0, size - chunkSize)
    hash.update(readChunk(fd, 0, headLen))
    hash.update(readChunk(fd, midOffset, Math.min(chunkSize, size - midOffset)))
    hash.update(readChunk(fd, tailOffset, Math.min(chunkSize, size - tailOffset)))
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function collectDirectoryEntries(
  rootDir: string,
  currentDir: string,
  out: Array<{ relPath: string; type: string; size: number; hash?: string }>,
  visitedDirs: Set<string>
): void {
  const canonicalDir = safeRealpathOrResolve(currentDir)
  if (visitedDirs.has(canonicalDir)) return
  visitedDirs.add(canonicalDir)
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name)
    const relPath = relative(rootDir, fullPath).split(sep).join('/')
    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(fullPath)
    } catch {
      // Skip dangling symlinks inside directory inputs.
      continue
    }
    if (stat.isDirectory()) {
      out.push({ relPath, type: 'dir', size: 0 })
      collectDirectoryEntries(rootDir, fullPath, out, visitedDirs)
      continue
    }
    if (stat.isFile()) {
      const hash =
        stat.size <= DIR_FILE_FULL_HASH_LIMIT_BYTES
          ? hashFileFull(fullPath)
          : hashFileSampled(fullPath, stat.size, DIR_SAMPLE_CHUNK_BYTES)
      out.push({ relPath, type: 'file', size: stat.size, hash })
    }
  }
}

function fingerprintLocalDirectory(dirPath: string): string {
  const entries: Array<{ relPath: string; type: string; size: number; hash?: string }> = []
  collectDirectoryEntries(dirPath, dirPath, entries, new Set<string>())
  return `dir:${sha256Hex(JSON.stringify(entries))}`
}

export function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item))
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key]
      if (item !== undefined) result[key] = canonicalizeValue(item)
    }
    return result
  }
  return value
}

export function canonicalStableStringify(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value))
}

function fingerprintLocalPathString(value: string, assetsRoot?: string): InputFingerprintResult {
  if (assetsRoot) {
    const assetId = resolveUpstreamAssetIdFromPath(value, assetsRoot, { requireManifest: true })
    if (assetId) return { token: `asset:${assetId}`, upstreamAssetId: assetId }
  }
  try {
    const stat = statSync(value)
    if (stat.isFile()) {
      if (stat.size <= LARGE_FILE_THRESHOLD_BYTES) {
        return { token: `file:${stat.size}:${hashFileFull(value)}` }
      }
      return {
        token: `file-sampled:${stat.size}:${hashFileSampled(value, stat.size, SAMPLE_CHUNK_BYTES)}`
      }
    }
    if (stat.isDirectory()) {
      return { token: fingerprintLocalDirectory(value) }
    }
  } catch {
    // Non-existent path or scalar string falls through to canonical scalar value.
  }
  return { token: value }
}

export function fingerprintLocalInputValue(
  value: unknown,
  assetsRoot?: string
): InputFingerprintResult {
  if (typeof value === 'string' && value.length > 0) {
    return fingerprintLocalPathString(value, assetsRoot)
  }
  if (Array.isArray(value)) {
    const tokens: unknown[] = []
    const upstreamIds = new Set<string>()
    for (const item of value) {
      const resolved = fingerprintLocalInputValue(item, assetsRoot)
      tokens.push(resolved.token)
      if (resolved.upstreamAssetId) upstreamIds.add(resolved.upstreamAssetId)
      for (const id of resolved.upstreamAssetIds ?? []) upstreamIds.add(id)
    }
    const upstreamAssetIds = [...upstreamIds].sort()
    return {
      token: tokens,
      ...(upstreamAssetIds.length > 0 ? { upstreamAssetIds } : {})
    }
  }
  return { token: canonicalizeValue(value) }
}

export function computeSharedAssetFingerprint(
  input: ComputeSharedAssetFingerprintInput
): SharedAssetFingerprintResult {
  const canonicalKeyParams: Record<string, unknown> = {}
  const upstreamSet = new Set<string>()
  const sortedKeyParams = [...new Set(input.keyParams)]
    .filter((name) => !RUNTIME_ONLY_PARAMS.has(name))
    .sort()

  for (const paramName of sortedKeyParams) {
    const rawValue = input.params[paramName]
    if (rawValue === undefined) continue
    const resolved = input.valueResolver
      ? input.valueResolver(paramName, rawValue)
      : { token: canonicalizeValue(rawValue) }
    canonicalKeyParams[paramName] = canonicalizeValue(resolved.token)
    if (resolved.upstreamAssetId) upstreamSet.add(resolved.upstreamAssetId)
    for (const id of resolved.upstreamAssetIds ?? []) upstreamSet.add(id)
  }

  const payload = {
    schemaVersion: 1,
    wrapperId: input.wrapperId,
    outputId: input.outputId,
    kind: input.kind,
    toolVersionFingerprint: input.toolVersionFingerprint,
    platform: {
      os: input.platform.os,
      arch: input.platform.arch
    },
    keyParams: canonicalKeyParams
  }

  const fingerprint = sha256Hex(canonicalStableStringify(payload)).slice(0, 24)
  return {
    fingerprint,
    assetId: `${input.kind}/${fingerprint}`,
    canonicalKeyParams,
    upstreamAssetIds: [...upstreamSet].sort()
  }
}
