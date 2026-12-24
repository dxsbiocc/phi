import { type Dirent, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import type {
  EnvironmentBuildEstimate,
  EnvironmentBuildProgress
} from '../../../shared/environmentBuildTypes'
import { parseExplicitLock, parseLockDownloadBytes } from './contract'

export type BuildEstimate = EnvironmentBuildEstimate

interface ParsedPackageEntry {
  filename: string
  extractDir: string
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error) return String(error.code)
  return undefined
}

/** Archive file name from an explicit-lock URL (`…/name.conda#md5`). */
export function packageArchiveName(url: string): string {
  const hash = url.indexOf('#')
  const bare = hash === -1 ? url : url.slice(0, hash)
  let pathname: string
  try {
    pathname = new URL(bare).pathname
  } catch {
    throw new Error(`invalid conda package url '${url}'`)
  }
  const filename = pathname
    .split('/')
    .filter((part) => part.length > 0)
    .at(-1)
  if (!filename) throw new Error(`invalid conda package url '${url}'`)
  try {
    return decodeURIComponent(filename)
  } catch {
    return filename
  }
}

/** Extracted package directory: the archive name without `.conda` or `.tar.bz2`. */
export function packageExtractDir(filename: string): string {
  if (filename.endsWith('.tar.bz2')) return filename.slice(0, -'.tar.bz2'.length)
  if (filename.endsWith('.conda')) return filename.slice(0, -'.conda'.length)
  return filename
}

function fileSize(path: string): number | undefined {
  try {
    const stat = statSync(path)
    return stat.isFile() ? stat.size : undefined
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false
    throw error
  }
}

function countLinkedPackages(condaMetaDir: string): number {
  let names: string[]
  try {
    names = readdirSync(condaMetaDir)
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return 0
    throw error
  }
  let count = 0
  for (const name of names) {
    if (name.endsWith('.json')) count += 1
  }
  return count
}

function readDirectoryEntries(dir: string): Map<string, Dirent> | undefined {
  let dirents: Dirent[]
  try {
    dirents = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
  const present = new Map<string, Dirent>()
  for (const dirent of dirents) {
    present.set(dirent.name, dirent)
  }
  return present
}

function cachedArchiveBytes(
  pkgs: string,
  present: ReadonlyMap<string, Dirent>,
  filename: string
): number | undefined {
  const dirent = present.get(filename)
  if (!dirent || (!dirent.isFile() && !dirent.isSymbolicLink())) return undefined
  return fileSize(join(pkgs, filename))
}

function hasExtractedDir(
  pkgs: string,
  present: ReadonlyMap<string, Dirent>,
  extractDir: string
): boolean {
  const dirent = present.get(extractDir)
  if (!dirent) return false
  return dirent.isDirectory() || (dirent.isSymbolicLink() && isDirectory(join(pkgs, extractDir)))
}

function cacheProgress(
  pkgs: string,
  entries: readonly ParsedPackageEntry[],
  share: number | undefined
): { cachedPackages: number; cachedBytes: number } {
  const present = readDirectoryEntries(pkgs)
  if (!present) return { cachedPackages: 0, cachedBytes: 0 }

  let cachedPackages = 0
  let cachedBytes = 0
  for (const entry of entries) {
    const archiveSize = cachedArchiveBytes(pkgs, present, entry.filename)
    if (archiveSize !== undefined) {
      cachedPackages += 1
      cachedBytes += archiveSize
    } else if (hasExtractedDir(pkgs, present, entry.extractDir)) {
      cachedPackages += 1
      if (share !== undefined) cachedBytes += share
    }
  }
  return { cachedPackages, cachedBytes: Math.round(cachedBytes) }
}

function buildEntriesFromLock(
  lockText: string,
  parsedEntries: ReadonlyArray<{ url: string }>
): {
  entries: ParsedPackageEntry[]
  downloadBytes: number | undefined
  share: number | undefined
} {
  const downloadBytes = parseLockDownloadBytes(lockText)
  const entries: ParsedPackageEntry[] = parsedEntries.map((entry) => {
    const filename = packageArchiveName(entry.url)
    return { filename, extractDir: packageExtractDir(filename) }
  })
  const share =
    downloadBytes !== undefined && entries.length > 0 ? downloadBytes / entries.length : undefined
  return { entries, downloadBytes, share }
}

function parseEntries(lockText: string): {
  entries: ParsedPackageEntry[]
  downloadBytes: number | undefined
  share: number | undefined
} {
  const parsed = parseExplicitLock(lockText)
  if (!parsed.ok) throw new Error(parsed.errors.join('\n'))
  return buildEntriesFromLock(lockText, parsed.entries)
}

function estimateFromParsed(
  root: string,
  lockText: string,
  parsedEntries: ReadonlyArray<{ url: string }>,
  runtime?: 'wsl2'
): BuildEstimate {
  const { entries, downloadBytes, share } = buildEntriesFromLock(lockText, parsedEntries)
  const packages = entries.length
  // The WSL cache belongs to the guest. Avoid synchronous scans over its network share.
  const { cachedPackages, cachedBytes } =
    runtime === 'wsl2'
      ? { cachedPackages: 0, cachedBytes: 0 }
      : cacheProgress(join(root, 'pkgs'), entries, share)
  const estimate: BuildEstimate = { packages, cachedPackages }
  if (downloadBytes !== undefined) {
    estimate.downloadBytes = downloadBytes
    estimate.remainingBytes = Math.max(0, downloadBytes - cachedBytes)
  }
  return estimate
}

/** An extracted package with no archive counts as its share of the total download size. */
export function estimateBuild(root: string, lockText: string, runtime?: 'wsl2'): BuildEstimate {
  const parsed = parseExplicitLock(lockText)
  if (!parsed.ok) throw new Error(parsed.errors.join('\n'))
  return estimateFromParsed(root, lockText, parsed.entries, runtime)
}

function countUvLockPackages(text: string): number {
  let packages = 0
  let virtualRoots = 0
  let inPackageTopLevel = false
  let pos = 0
  const len = text.length
  while (pos < len) {
    let end = text.indexOf('\n', pos)
    if (end === -1) end = len
    const lineEnd = end > pos && text.charCodeAt(end - 1) === 13 ? end - 1 : end
    const line = text.slice(pos, lineEnd).trim()
    pos = end + 1
    if (!line || line.startsWith('#')) continue
    if (line === '[[package]]') {
      packages += 1
      inPackageTopLevel = true
    } else if (line.startsWith('[')) {
      inPackageTopLevel = false
    } else if (
      inPackageTopLevel &&
      line.startsWith('source') &&
      /^source\s*=\s*\{\s*(?:virtual|editable)\s*=/.test(line)
    ) {
      virtualRoots += 1
    }
  }
  return packages > 0 ? Math.max(0, packages - virtualRoots) : 0
}

function countInlineYamlArray(inlineValue: string): number | undefined {
  const withoutComment = inlineValue.replace(/\s+#.*$/, '').trim()
  if (!withoutComment.startsWith('[') || !withoutComment.endsWith(']')) return undefined
  const inner = withoutComment.slice(1, -1).trim()
  if (!inner) return 0
  return inner
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean).length
}

function countRYamlPackages(text: string): number {
  let inPackages = false
  let packagesIndent = -1
  let itemIndent = -1
  let count = 0
  let pos = 0
  const len = text.length
  while (pos < len) {
    let end = text.indexOf('\n', pos)
    if (end === -1) end = len
    const lineEnd = end > pos && text.charCodeAt(end - 1) === 13 ? end - 1 : end
    const raw = text.slice(pos, lineEnd)
    const trimmed = raw.trim()
    pos = end + 1
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    if (!inPackages) {
      if (!trimmed.startsWith('packages:')) continue
      const inlineCount = countInlineYamlArray(trimmed.slice('packages:'.length).trim())
      if (inlineCount !== undefined) return inlineCount
      inPackages = true
      packagesIndent = indent
      itemIndent = -1
      continue
    }
    if (indent <= packagesIndent && !trimmed.startsWith('-')) {
      inPackages = false
      itemIndent = -1
      continue
    }
    const isListItem = trimmed.startsWith('-') && (trimmed.length === 1 || /\s/.test(trimmed[1]))
    if (!isListItem) continue
    if (itemIndent === -1) itemIndent = indent
    if (indent === itemIndent) count += 1
  }
  return count
}

function countModernLockPackages(lockText: string): number {
  const trimmed = lockText.trim()
  if (!trimmed) return 0
  // uv.lock TOML: single-pass scan without regex array allocations.
  if (trimmed.includes('[[package]]')) {
    return countUvLockPackages(trimmed)
  }
  // r.lock.json (renv/JSON lock): count array or map of packages.
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        packages?: unknown
        Packages?: unknown
      }
      if (Array.isArray(parsed.packages)) return parsed.packages.length
      if (parsed.packages && typeof parsed.packages === 'object') {
        return Object.keys(parsed.packages).length
      }
      if (parsed.Packages && typeof parsed.Packages === 'object') {
        return Object.keys(parsed.Packages).length
      }
    } catch {
      // Ignore malformed JSON and fall through to 0.
    }
    return 0
  }
  // r.yaml / declarative YAML package list fallback.
  return countRYamlPackages(trimmed)
}

/**
 * Best-effort build estimate for environments that may use modern non-conda locks
 * (uv.lock, r.lock.json, r.yaml) where `@EXPLICIT` conda lines do not apply.
 */
export function tryEstimateBuild(root: string, lockText: string, runtime?: 'wsl2'): BuildEstimate {
  const parsed = parseExplicitLock(lockText)
  if (!parsed.ok) {
    return { packages: countModernLockPackages(lockText), cachedPackages: 0 }
  }
  return estimateFromParsed(root, lockText, parsed.entries, runtime)
}

/**
 * Parses the lock file once and samples monotonic build progress from both the target
 * prefix's `conda-meta/*.json` (ground truth of linked packages, independent of micromamba's
 * internal cache layout) and the `pkgs/` cache (download progress before linking begins).
 */
export function createBuildProgressSampler(
  root: string,
  envId: string,
  lockText: string,
  initial?: EnvironmentBuildProgress
): () => EnvironmentBuildProgress {
  const { entries, downloadBytes, share } = parseEntries(lockText)
  const packages = entries.length
  const pkgsDir = join(root, 'pkgs')
  const condaMetaDir = join(root, 'envs', envId, 'conda-meta')
  let bestPackagesDone = Math.min(packages, Math.max(0, initial?.packagesDone ?? 0))
  let bestBytesDone =
    downloadBytes !== undefined ? Math.min(downloadBytes, Math.max(0, initial?.bytesDone ?? 0)) : 0

  return () => {
    const linkedPackages = Math.min(packages, countLinkedPackages(condaMetaDir))
    if (packages > 0 && linkedPackages >= packages) {
      bestPackagesDone = packages
      if (downloadBytes !== undefined) bestBytesDone = downloadBytes
      return downloadBytes !== undefined
        ? {
            packagesDone: bestPackagesDone,
            packages,
            bytesDone: bestBytesDone,
            bytesTotal: downloadBytes
          }
        : { packagesDone: bestPackagesDone, packages }
    }

    const { cachedPackages, cachedBytes } = cacheProgress(pkgsDir, entries, share)
    const packagesDone = Math.min(packages, Math.max(cachedPackages, linkedPackages))
    if (packagesDone > bestPackagesDone) bestPackagesDone = packagesDone

    if (downloadBytes === undefined) {
      return { packagesDone: bestPackagesDone, packages }
    }
    const linkedBytes = packages > 0 ? Math.round((downloadBytes * linkedPackages) / packages) : 0
    const bytesDone = Math.min(downloadBytes, Math.max(cachedBytes, linkedBytes))
    if (bytesDone > bestBytesDone) bestBytesDone = bytesDone
    return {
      packagesDone: bestPackagesDone,
      packages,
      bytesDone: bestBytesDone,
      bytesTotal: downloadBytes
    }
  }
}
