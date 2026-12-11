/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

export const UV_PLATFORM_IDS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64']

export function uvFileName(platformId) {
  return platformId.startsWith('win32-') ? 'uv.exe' : 'uv'
}

export function phiPlatformId(platform = process.platform, arch = process.arch) {
  const id = `${platform}-${arch}`
  return UV_PLATFORM_IDS.includes(id) ? id : undefined
}

export function lookupUvPlatform(manifest, platformId) {
  const entry = manifest?.uv?.platforms?.[platformId]
  if (
    !entry ||
    typeof entry.url !== 'string' ||
    typeof entry.sha256 !== 'string' ||
    typeof entry.archivePath !== 'string'
  ) {
    return undefined
  }
  const release = {
    url: entry.url,
    sha256: entry.sha256,
    archivePath: entry.archivePath
  }
  if (
    Array.isArray(entry.mirrorPrefixes) &&
    entry.mirrorPrefixes.every((value) => typeof value === 'string')
  ) {
    release.mirrorPrefixes = entry.mirrorPrefixes
  }
  return release
}

export function uvDownloadUrls(release) {
  const prefixes = release.mirrorPrefixes ?? []
  return [release.url, ...prefixes.map((prefix) => `${prefix}${release.url}`)]
}

export function fileSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function loadManifest() {
  const manifestPath = path.join(repoRoot, 'resources', 'runtime', 'manifest.json')
  return JSON.parse(readFileSync(manifestPath, 'utf8'))
}

function selectedPlatforms(argv) {
  let all = false
  let platformId
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--all') {
      all = true
      continue
    }
    if (arg === '--platform') {
      platformId = argv[index + 1]
      index += 1
      continue
    }
  }
  if (all) return [...UV_PLATFORM_IDS]
  if (platformId) {
    if (!UV_PLATFORM_IDS.includes(platformId)) {
      console.error(
        `fetch-uv: unsupported platform "${platformId}" (supported: ${UV_PLATFORM_IDS.join(', ')})`
      )
      process.exit(1)
    }
    return [platformId]
  }
  const current = phiPlatformId()
  if (!current) {
    console.warn(
      `fetch-uv: skipping unsupported platform ${process.platform}-${process.arch} ` +
        `(bundled: ${UV_PLATFORM_IDS.join(', ')})`
    )
    process.exit(0)
  }
  return [current]
}

function downloadFile(urls, expectedSha256, destPath) {
  const errors = []
  for (const url of urls) {
    const tmpPath = `${destPath}.tmp-${Date.now()}-${randomBytes(4).toString('hex')}`
    try {
      execFileSync('curl', ['-fsSL', '--retry', '3', '-o', tmpPath, url], { stdio: 'inherit' })
      const actual = fileSha256(tmpPath)
      if (actual !== expectedSha256.toLowerCase()) {
        throw new Error(`sha256 mismatch: expected ${expectedSha256}, got ${actual}`)
      }
      renameSync(tmpPath, destPath)
      return
    } catch (error) {
      rmSync(tmpPath, { force: true })
      errors.push(`${url}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`fetch-uv: failed to download from all mirrors:\n${errors.join('\n')}`)
}

function errorDetail(error) {
  if (typeof error !== 'object' || error === null) return String(error)
  const stderr = 'stderr' in error ? error.stderr : ''
  const stderrText = Buffer.isBuffer(stderr)
    ? stderr.toString('utf8').trim()
    : typeof stderr === 'string'
      ? stderr.trim()
      : ''
  if (stderrText) return stderrText
  return error instanceof Error ? error.message : String(error)
}

function extractZipArchive(archivePath, unpackDir) {
  const escapedArchive = archivePath.replace(/'/g, "''")
  const escapedDest = unpackDir.replace(/'/g, "''")
  const attempts = [
    ['unzip', ['-qo', archivePath, '-d', unpackDir]],
    // Windows ships bsdtar (tar.exe), which extracts zip archives directly; GNU tar on Linux does not.
    ['tar', ['-xf', archivePath, '-C', unpackDir]]
  ]
  if (process.platform === 'win32') {
    attempts.push(
      [
        'pwsh',
        [
          '-NoProfile',
          '-Command',
          `$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath '${escapedArchive}' -DestinationPath '${escapedDest}' -Force`
        ]
      ],
      [
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${escapedArchive}', '${escapedDest}')`
        ]
      ]
    )
  }

  const errors = []
  for (const [command, args] of attempts) {
    rmSync(unpackDir, { recursive: true, force: true })
    mkdirSync(unpackDir, { recursive: true })
    try {
      execFileSync(command, args, { stdio: ['ignore', 'ignore', 'pipe'] })
      return
    } catch (error) {
      errors.push(`${command}: ${errorDetail(error)}`)
    }
  }
  throw new Error(`fetch-uv: failed to extract ${archivePath}:\n${errors.join('\n')}`)
}

function extractArchive(archivePath, unpackDir) {
  mkdirSync(unpackDir, { recursive: true })
  if (archivePath.endsWith('.tar.gz')) {
    execFileSync('tar', ['-xzf', archivePath, '-C', unpackDir], { stdio: 'inherit' })
    return
  }
  if (archivePath.endsWith('.zip')) {
    extractZipArchive(archivePath, unpackDir)
    return
  }
  throw new Error(`fetch-uv: unsupported archive format: ${archivePath}`)
}

function fetchPlatform(manifest, platformId) {
  const release = lookupUvPlatform(manifest, platformId)
  if (!release) {
    throw new Error(`fetch-uv: missing manifest entry for ${platformId}`)
  }
  const targetDir = path.join(repoRoot, 'resources', 'runtime', 'uv', platformId)
  const targetBin = path.join(targetDir, uvFileName(platformId))
  const stampPath = path.join(targetDir, '.archive-sha256')

  if (
    existsSync(targetBin) &&
    existsSync(stampPath) &&
    readFileSync(stampPath, 'utf8').trim() === release.sha256.toLowerCase()
  ) {
    console.log(`fetch-uv: ${platformId} already up to date (${manifest.uv.version})`)
    return
  }

  mkdirSync(targetDir, { recursive: true })
  const stagingDir = path.join(
    targetDir,
    `.staging-${Date.now()}-${randomBytes(4).toString('hex')}`
  )
  const ext = release.url.endsWith('.zip') ? '.zip' : '.tar.gz'
  const archivePath = path.join(stagingDir, `uv-${platformId}${ext}`)
  const unpackDir = path.join(stagingDir, 'unpacked')
  let stagedBin

  try {
    mkdirSync(stagingDir, { recursive: true })
    console.log(`fetch-uv: downloading uv ${manifest.uv.version} for ${platformId}...`)
    downloadFile(uvDownloadUrls(release), release.sha256, archivePath)
    extractArchive(archivePath, unpackDir)

    const extracted = path.join(unpackDir, ...release.archivePath.split('/'))
    if (!existsSync(extracted)) {
      throw new Error(`fetch-uv: expected binary "${release.archivePath}" not found in archive`)
    }
    stagedBin = `${targetBin}.tmp-${Date.now()}-${randomBytes(4).toString('hex')}`
    copyFileSync(extracted, stagedBin)
    if (!platformId.startsWith('win32-')) {
      chmodSync(stagedBin, 0o755)
    }
    renameSync(stagedBin, targetBin)
    stagedBin = undefined
    writeFileSync(stampPath, `${release.sha256.toLowerCase()}\n`)
    console.log(`fetch-uv: installed ${targetBin}`)
  } finally {
    if (stagedBin) rmSync(stagedBin, { force: true })
    rmSync(stagingDir, { recursive: true, force: true })
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const manifest = loadManifest()
  for (const platformId of selectedPlatforms(process.argv.slice(2))) {
    fetchPlatform(manifest, platformId)
  }
}
