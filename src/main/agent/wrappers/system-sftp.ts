import { spawnSync } from 'node:child_process'

const NEGATIVE_SFTP_CACHE_TTL_MS = 5_000

let cachedAvailable: boolean | undefined
let negativeCacheExpiresAt = 0

/**
 * Checks whether the host OS provides an `sftp` executable without repeatedly
 * blocking the Electron main thread on missing-binary systems.
 */
export function systemSftpAvailable(): boolean {
  if (cachedAvailable === true) return true
  const now = Date.now()
  if (cachedAvailable === false && now < negativeCacheExpiresAt) return false
  const result = spawnSync('sftp', ['-h'], { stdio: 'ignore', timeout: 2_000 })
  const available = !result.error
  cachedAvailable = available
  negativeCacheExpiresAt = available ? 0 : now + NEGATIVE_SFTP_CACHE_TTL_MS
  return available
}

export function clearSystemSftpCache(): void {
  cachedAvailable = undefined
  negativeCacheExpiresAt = 0
}
