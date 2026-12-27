import type { Dirent } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_SIZE_CONCURRENCY = 32

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined
}

async function safeFileOrDirLstatSize(target: string): Promise<number> {
  try {
    const st = await lstat(target)
    return st.isSymbolicLink() ? 0 : st.size
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 0
    throw error
  }
}

/** Bounded parallel async traversal keeps prefix sizing fast without exhausting file descriptors. */
export async function directorySize(rootPath: string): Promise<number> {
  let rootStat: Awaited<ReturnType<typeof lstat>>
  try {
    rootStat = await lstat(rootPath)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 0
    throw error
  }
  if (rootStat.isSymbolicLink()) return 0
  if (!rootStat.isDirectory()) return rootStat.size

  let total = rootStat.size
  const dirQueue: string[] = [rootPath]
  const filePaths: string[] = []

  while (dirQueue.length > 0) {
    const batchDirs = dirQueue.splice(0, MAX_SIZE_CONCURRENCY)
    await Promise.all(
      batchDirs.map(async (dir) => {
        let entries: Dirent[]
        try {
          entries = await readdir(dir, { withFileTypes: true, encoding: 'utf8' })
        } catch (error) {
          if (errorCode(error) === 'ENOENT') return
          throw error
        }
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue
          const child = join(dir, entry.name)
          if (entry.isDirectory()) {
            total += await safeFileOrDirLstatSize(child)
            dirQueue.push(child)
          } else {
            filePaths.push(child)
          }
        }
      })
    )
    while (filePaths.length >= MAX_SIZE_CONCURRENCY * 4) {
      const batchFiles = filePaths.splice(0, MAX_SIZE_CONCURRENCY)
      const sizes = await Promise.all(batchFiles.map(safeFileOrDirLstatSize))
      for (const s of sizes) total += s
    }
  }

  for (let i = 0; i < filePaths.length; i += MAX_SIZE_CONCURRENCY) {
    const batchFiles = filePaths.slice(i, i + MAX_SIZE_CONCURRENCY)
    const sizes = await Promise.all(batchFiles.map(safeFileOrDirLstatSize))
    for (const s of sizes) total += s
  }

  return total
}
