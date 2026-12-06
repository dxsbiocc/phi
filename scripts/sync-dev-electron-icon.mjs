#!/usr/bin/env node
/**
 * Syncs build/icon.icns into the local macOS dev Electron.app bundle so Dock
 * does not flash the default Electron icon during launch, quit, or in Dock Recents.
 *
 * Why: app.dock.setIcon() only overrides the in-memory NSApplication icon while the
 * process is alive. Before app.whenReady() and after quit begins, macOS LaunchServices
 * reads Electron.app/Contents/Resources/electron.icns directly from disk.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync, utimesSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'darwin') {
  process.exit(0)
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sourceIcon = join(repoRoot, 'build', 'icon.icns')
const electronAppDir = join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app')
const targetIcon = join(electronAppDir, 'Contents', 'Resources', 'electron.icns')
const lsregisterPath =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'

if (!existsSync(sourceIcon) || !existsSync(targetIcon)) {
  process.exit(0)
}

const sourceHash = createHash('sha256').update(readFileSync(sourceIcon)).digest('hex')
const targetHash = createHash('sha256').update(readFileSync(targetIcon)).digest('hex')

if (sourceHash === targetHash) {
  process.exit(0)
}

copyFileSync(sourceIcon, targetIcon)

// Touch the .app bundle and re-register with LaunchServices so macOS invalidates its icon cache.
const now = new Date()
try {
  utimesSync(electronAppDir, now, now)
} catch {
  // Best effort only.
}
if (existsSync(lsregisterPath)) {
  try {
    execFileSync(lsregisterPath, ['-f', electronAppDir], { stdio: 'ignore' })
  } catch {
    // Best effort only.
  }
}

console.log('[phi] Synced build/icon.icns into dev Electron.app bundle')
