import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { access, mkdir, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import type { NativeUiCopy } from './native-ui-copy'

const execFileAsync = promisify(execFile)

const MAC_APP_EXEC_PATTERN = /^(\/.+\.app)\/Contents\/MacOS\/[^/]+$/
const DISALLOWED_MAC_BUNDLE_PREFIXES = ['/Volumes/', '/AppTranslocation/']

export interface PreparedMacAppReplace {
  targetAppPath: string
  stagedAppPath: string
  stagingDir: string
  backupAppPath: string
}

export type ExtractMacZipFn = (zipPath: string, destinationDir: string) => Promise<void>

/**
 * Extracts the `.app` bundle path from a macOS executable path when the bundle
 * is packaged, persistent (not mounted from a DMG or App Translocation), and writable.
 */
export function resolveWritableMacAppBundlePath(
  execPath: string,
  options: {
    isPackaged?: boolean
    checkWritable?: (targetPath: string) => boolean
  } = {}
): string | undefined {
  if (options.isPackaged === false) return undefined
  const normalized = path.posix.normalize(execPath.trim())
  const match = MAC_APP_EXEC_PATTERN.exec(normalized)
  const bundlePath = match?.[1]
  if (!bundlePath) return undefined
  if (path.posix.basename(bundlePath).toLowerCase() === 'electron.app') return undefined
  if (
    DISALLOWED_MAC_BUNDLE_PREFIXES.some((prefix) => bundlePath.startsWith(prefix)) ||
    bundlePath.includes('/AppTranslocation/')
  ) {
    return undefined
  }
  const canWrite =
    options.checkWritable ??
    ((targetPath: string): boolean => {
      try {
        accessSync(targetPath, fsConstants.W_OK)
        return true
      } catch {
        return false
      }
    })
  const parentDir = path.posix.dirname(bundlePath)
  if (!canWrite(bundlePath) || !canWrite(parentDir)) return undefined
  return bundlePath
}

export async function defaultExtractMacZip(zipPath: string, destinationDir: string): Promise<void> {
  await execFileAsync('/usr/bin/ditto', ['-xk', zipPath, destinationDir], {
    maxBuffer: 10 * 1024 * 1024
  })
}

async function clearQuarantineBestEffort(appBundlePath: string): Promise<void> {
  try {
    await execFileAsync('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', appBundlePath])
  } catch {
    // Missing xattr or no quarantine attribute is expected and non-fatal.
  }
}

async function findExtractedAppBundle(stagingDir: string): Promise<string | undefined> {
  const entries = await readdir(stagingDir, { withFileTypes: true })
  const apps = entries.filter((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
  if (apps.length === 0) return undefined
  const preferred = apps.find((entry) => entry.name.toLowerCase() === 'phi.app') ?? apps[0]
  const candidatePath = path.join(stagingDir, preferred.name)
  const infoPlist = await stat(path.join(candidatePath, 'Contents', 'Info.plist')).catch(() => null)
  const macOsDir = await stat(path.join(candidatePath, 'Contents', 'MacOS')).catch(() => null)
  if (!infoPlist?.isFile() || !macOsDir?.isDirectory()) return undefined
  return candidatePath
}

/**
 * Unpacks and validates the downloaded macOS `.zip` update into a staging directory
 * before the app quits, leaving the running `.app` untouched if extraction fails.
 */
export async function prepareMacAppAutoReplace(input: {
  zipPath: string
  targetAppPath: string
  pid?: number
  copy: NativeUiCopy
  extractZip?: ExtractMacZipFn
  skipQuarantineClear?: boolean
}): Promise<PreparedMacAppReplace> {
  const { zipPath, targetAppPath, copy } = input
  const parentDir = path.dirname(targetAppPath)
  try {
    await access(targetAppPath, fsConstants.W_OK)
    await access(parentDir, fsConstants.W_OK)
  } catch {
    throw new Error(copy.updateMacAppNotWritable)
  }

  const stagingDir = path.join(path.dirname(zipPath), '.staging-mac-app')
  await rm(stagingDir, { recursive: true, force: true })
  await mkdir(stagingDir, { recursive: true })

  try {
    const extract = input.extractZip ?? defaultExtractMacZip
    await extract(zipPath, stagingDir)
    const stagedAppPath = await findExtractedAppBundle(stagingDir)
    if (!stagedAppPath) throw new Error(copy.updateMacBundleInvalid)
    if (!input.skipQuarantineClear) {
      await clearQuarantineBestEffort(stagedAppPath)
    }
    const backupAppPath = path.join(
      parentDir,
      `.${path.basename(targetAppPath)}.phi-backup-${input.pid ?? process.pid}`
    )
    return { targetAppPath, stagedAppPath, stagingDir, backupAppPath }
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

const MAC_REPLACE_HELPER_SCRIPT = [
  'old_pid="$1"',
  'target_app="$2"',
  'staged_app="$3"',
  'staging_dir="$4"',
  'backup_app="$5"',
  'skip_relaunch="$6"',
  'i=0',
  'while kill -0 "$old_pid" 2>/dev/null; do',
  '  i=$((i + 1))',
  '  if [ "$i" -ge 150 ]; then break; fi',
  '  sleep 0.2',
  'done',
  'sleep 0.3',
  'rm -rf "$backup_app"',
  'if ! mv "$target_app" "$backup_app"; then',
  '  rm -rf "$staging_dir"',
  '  exit 1',
  'fi',
  'if ! mv "$staged_app" "$target_app"; then',
  '  mv "$backup_app" "$target_app" 2>/dev/null || true',
  '  rm -rf "$staging_dir"',
  '  exit 1',
  'fi',
  'rm -rf "$backup_app" "$staging_dir"',
  'touch "$target_app" 2>/dev/null || true',
  'if [ "$skip_relaunch" != "1" ]; then',
  '  /usr/bin/open -n "$target_app"',
  'fi'
].join('\n')

/** Builds the detached `/bin/sh` invocation that swaps the bundle once Phi exits. */
export function buildMacAppReplaceCommand(
  prepared: PreparedMacAppReplace,
  options: { pid?: number; skipRelaunch?: boolean } = {}
): { command: string; args: string[] } {
  return {
    command: '/bin/sh',
    args: [
      '-c',
      MAC_REPLACE_HELPER_SCRIPT,
      'phi-mac-updater',
      String(options.pid ?? process.pid),
      prepared.targetAppPath,
      prepared.stagedAppPath,
      prepared.stagingDir,
      prepared.backupAppPath,
      options.skipRelaunch ? '1' : '0'
    ]
  }
}
