/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { createHash } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_MIRROR_BASE_URL = 'https://dl.omicsagent.cn/phi/releases'
export const SAFE_RELEASE_TAG_RE = /^v?[A-Za-z0-9][A-Za-z0-9._+-]*$/
const SHA256_LINE_RE = /^([a-fA-F0-9]{64})\s+\*?(.+)$/
const CHECKSUM_FILE_NAME = 'SHA256SUMS.txt'

export function assertSafeReleaseTag(tag) {
  if (typeof tag !== 'string') {
    throw new Error('Release tag must be a string')
  }
  const trimmed = tag.trim()
  if (
    !trimmed ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    !SAFE_RELEASE_TAG_RE.test(trimmed)
  ) {
    throw new Error(`Unsafe release tag: ${JSON.stringify(tag)}`)
  }
  return trimmed
}

export function parseSha256SumsStrict(content) {
  const entries = new Map()
  const lines = String(content)
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = SHA256_LINE_RE.exec(line)
    if (!match) {
      throw new Error(`Malformed SHA256SUMS.txt line: ${line}`)
    }
    const digest = match[1].toLowerCase()
    const rawName = match[2].trim().replace(/^\.\//, '')
    if (
      !rawName ||
      rawName === '.' ||
      rawName === CHECKSUM_FILE_NAME ||
      rawName.includes('/') ||
      rawName.includes('\\') ||
      rawName.includes('..')
    ) {
      throw new Error(`Unsafe filename in SHA256SUMS.txt: ${rawName}`)
    }
    if (entries.has(rawName)) {
      throw new Error(`Duplicate entry in SHA256SUMS.txt: ${rawName}`)
    }
    entries.set(rawName, digest)
  }
  if (entries.size === 0) {
    throw new Error('SHA256SUMS.txt contains no checksum entries')
  }
  return entries
}

export async function sha256File(filePath) {
  return await new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function parseSemverTuple(tag) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(tag)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? ''
  }
}

function comparePrereleaseDesc(a, b) {
  if (a === b) return 0
  if (!a) return -1
  if (!b) return 1
  const aParts = a.split('.')
  const bParts = b.split('.')
  const len = Math.max(aParts.length, bParts.length)
  for (let i = 0; i < len; i += 1) {
    const ap = aParts[i]
    const bp = bParts[i]
    if (ap === undefined) return 1
    if (bp === undefined) return -1
    if (ap === bp) continue
    const aNum = /^\d+$/.test(ap)
    const bNum = /^\d+$/.test(bp)
    if (aNum && bNum) {
      const diff = Number(bp) - Number(ap)
      if (diff !== 0) return diff
      continue
    }
    if (aNum !== bNum) return aNum ? 1 : -1
    return bp.localeCompare(ap)
  }
  return 0
}

export function compareReleaseTagsDesc(a, b) {
  const pa = parseSemverTuple(a)
  const pb = parseSemverTuple(b)
  if (pa && pb) {
    if (pa.major !== pb.major) return pb.major - pa.major
    if (pa.minor !== pb.minor) return pb.minor - pa.minor
    if (pa.patch !== pb.patch) return pb.patch - pa.patch
    return comparePrereleaseDesc(pa.prerelease, pb.prerelease)
  }
  if (pa && !pb) return -1
  if (!pa && pb) return 1
  return b.localeCompare(a)
}

/**
 * Selects old release directories to prune while keeping the highest SemVer releases
 * and always protecting `protectedTags` (for example the currently synced tag and
 * the tag referenced by `latest.json`).
 */
export function selectRetentionRemovals(existingDirs, options = {}) {
  const parsedKeep = Number(options.keepCount ?? 3)
  const keepCount = Number.isFinite(parsedKeep) ? Math.max(1, Math.floor(parsedKeep)) : 3
  const protectedSet = new Set(
    (options.protectedTags ?? [])
      .filter((item) => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim())
  )
  const candidates = existingDirs
    .filter((name) => typeof name === 'string' && /^v[0-9]/.test(name))
    .sort(compareReleaseTagsDesc)

  const keep = new Set(candidates.filter((dir) => protectedSet.has(dir)))
  for (const dir of candidates) {
    if (keep.size >= keepCount) break
    keep.add(dir)
  }
  return candidates.filter((dir) => !keep.has(dir))
}

/**
 * Verifies every staged asset against `SHA256SUMS.txt` (fail-closed on missing
 * checksums, missing files, hash mismatches, or unlisted assets) and constructs
 * the mirror `latest.json` manifest consumed by both Phi desktop and phi-site.
 */
export async function buildVerifiedMirrorManifest(input) {
  const { releaseMetadata, stageDir, baseUrl = DEFAULT_MIRROR_BASE_URL } = input
  if (!releaseMetadata || typeof releaseMetadata !== 'object') {
    throw new Error('releaseMetadata must be an object')
  }
  const tag = assertSafeReleaseTag(releaseMetadata.tag_name)
  const normalizedBaseUrl = String(baseUrl).replace(/\/+$/, '')

  const checksumPath = path.join(stageDir, CHECKSUM_FILE_NAME)
  if (!existsSync(checksumPath)) {
    throw new Error(`Missing required ${CHECKSUM_FILE_NAME} in ${stageDir}`)
  }
  const expectedChecksums = parseSha256SumsStrict(readFileSync(checksumPath, 'utf8'))

  const stagedEntries = readdirSync(stageDir).sort()
  for (const name of stagedEntries) {
    const st = lstatSync(path.join(stageDir, name))
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular file in stage directory: ${name}`)
    }
  }
  const stagedFiles = stagedEntries

  const nonChecksumFiles = stagedFiles.filter((name) => name !== CHECKSUM_FILE_NAME)
  if (nonChecksumFiles.length === 0) {
    throw new Error(`No release assets found in ${stageDir}`)
  }

  for (const expectedName of expectedChecksums.keys()) {
    if (!stagedFiles.includes(expectedName)) {
      throw new Error(
        `Asset listed in ${CHECKSUM_FILE_NAME} is missing from stage: ${expectedName}`
      )
    }
  }

  const encodedTag = encodeURIComponent(tag)
  const assets = []
  let checksumsUrl = `${normalizedBaseUrl}/${encodedTag}/${encodeURIComponent(CHECKSUM_FILE_NAME)}`
  let firstInstallerAsset = null

  for (const name of stagedFiles) {
    const fullPath = path.join(stageDir, name)
    const size = lstatSync(fullPath).size
    const url = `${normalizedBaseUrl}/${encodedTag}/${encodeURIComponent(name)}`
    if (name === CHECKSUM_FILE_NAME) {
      checksumsUrl = url
      assets.push({ name, url, size })
      continue
    }
    const expectedHash = expectedChecksums.get(name)
    if (!expectedHash) {
      throw new Error(`Staged asset is not covered by ${CHECKSUM_FILE_NAME}: ${name}`)
    }
    const actualHash = await sha256File(fullPath)
    if (actualHash !== expectedHash) {
      throw new Error(`SHA-256 mismatch for ${name}: expected ${expectedHash}, got ${actualHash}`)
    }
    if (!firstInstallerAsset && /\.(dmg|zip|exe|AppImage|deb|rpm)$/i.test(name)) {
      firstInstallerAsset = name
    }
    assets.push({ name, url, size, sha256: actualHash })
  }

  const manifest = {
    version: tag.replace(/^v/, ''),
    tag,
    releaseTitle:
      typeof releaseMetadata.name === 'string' && releaseMetadata.name.trim().length > 0
        ? releaseMetadata.name.trim()
        : `Phi ${tag}`,
    releaseNotes: typeof releaseMetadata.body === 'string' ? releaseMetadata.body : '',
    publishedAt:
      typeof releaseMetadata.published_at === 'string' ? releaseMetadata.published_at : '',
    checksumsUrl,
    assets
  }

  return {
    manifest,
    firstInstallerAsset: firstInstallerAsset ?? nonChecksumFiles[0]
  }
}

async function runCli(argv) {
  const [mode, ...rest] = argv
  if (mode === 'prune') {
    const [keepCountRaw, ...restArgs] = rest
    const keepCount = Number(keepCountRaw || 3)
    const stdinIndex = restArgs.indexOf('--stdin')
    let protectedTags = []
    let existingDirs = []
    if (stdinIndex !== -1) {
      protectedTags = restArgs.slice(0, stdinIndex)
      existingDirs = readFileSync(0, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    } else {
      const sepIndex = restArgs.indexOf('--')
      protectedTags = sepIndex === -1 ? [] : restArgs.slice(0, sepIndex)
      existingDirs = sepIndex === -1 ? restArgs : restArgs.slice(sepIndex + 1)
    }
    const removals = selectRetentionRemovals(existingDirs, { keepCount, protectedTags })
    for (const dir of removals) {
      process.stdout.write(`${dir}\n`)
    }
    return
  }

  const [releaseJsonPath, stageDir, outPath, baseUrl = DEFAULT_MIRROR_BASE_URL] = argv
  if (!releaseJsonPath || !stageDir || !outPath) {
    throw new Error(
      'Usage: node scripts/build-release-mirror-manifest.mjs <release.json> <stage-dir> <latest.json> [base-url]'
    )
  }
  const releaseMetadata = JSON.parse(readFileSync(releaseJsonPath, 'utf8'))
  const { manifest, firstInstallerAsset } = await buildVerifiedMirrorManifest({
    releaseMetadata,
    stageDir,
    baseUrl
  })
  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  process.stdout.write(`${firstInstallerAsset}\n`)
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMain) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
