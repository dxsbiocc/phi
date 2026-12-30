import type { MeasuredVirtualWindowIndex } from '../../../lib/virtualWindow'
import type { FileTreeRowDescriptor } from './fileTreeRows'

function isWindowsDrivePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(value)
}

export function normalizeAbsoluteTreePath(value: string): string | null {
  if (value.includes('\0')) return null
  if (isWindowsDrivePath(value)) {
    const drive = value.slice(0, 2)
    const segments: string[] = []
    for (const segment of value.slice(2).split(/[\\/]+/)) {
      if (!segment || segment === '.') continue
      if (segment === '..') {
        if (segments.length === 0) return null
        segments.pop()
        continue
      }
      segments.push(segment)
    }
    return segments.length === 0 ? `${drive}\\` : `${drive}\\${segments.join('\\')}`
  }
  if (!value.startsWith('/')) return null
  const segments: string[] = []
  for (const segment of value.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (segments.length === 0) return null
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return `/${segments.join('/')}`
}

export function fileTreeRevealPaths(rootPath: string, targetPath: string): string[] {
  const root = normalizeAbsoluteTreePath(rootPath)
  const target = normalizeAbsoluteTreePath(targetPath)
  if (!root || !target) return []
  if (isWindowsDrivePath(root) && isWindowsDrivePath(target)) {
    const rootLower = root.toLowerCase()
    const targetLower = target.toLowerCase()
    const isRootDrive = /^[A-Za-z]:\\$/u.test(root)
    if (!isRootDrive && targetLower !== rootLower && !targetLower.startsWith(`${rootLower}\\`)) {
      return []
    }
    if (isRootDrive && !targetLower.startsWith(rootLower)) return []
    const relative = isRootDrive ? target.slice(root.length) : target.slice(root.length + 1)
    const paths = [root]
    let current = root
    for (const segment of relative.split('\\').filter(Boolean)) {
      current = isRootDrive && current === root ? `${current}${segment}` : `${current}\\${segment}`
      paths.push(current)
    }
    return paths
  }
  if (root !== '/' && target !== root && !target.startsWith(`${root}/`)) return []

  const relative = root === '/' ? target.slice(1) : target.slice(root.length + 1)
  const paths = [root]
  let current = root
  for (const segment of relative.split('/').filter(Boolean)) {
    current = current === '/' ? `/${segment}` : `${current}/${segment}`
    paths.push(current)
  }
  return paths
}

export function shouldRestoreRememberedTreeScroll(
  revealTarget: string,
  alreadyRestored: boolean
): boolean {
  return !revealTarget && !alreadyRestored
}

export function shouldAutoRevealTreePath(
  revealTarget: string,
  previousTarget: string,
  layoutKey: string,
  previousLayoutKey: string
): boolean {
  return (
    Boolean(revealTarget) && (revealTarget !== previousTarget || layoutKey !== previousLayoutKey)
  )
}

/** Locate by stable row id; only a status-row id collision needs a flat lookup. */
export function fileTreeRevealGeometry(
  index: MeasuredVirtualWindowIndex<{ id: string; row: FileTreeRowDescriptor }>,
  targetPath: string
): { offset: number; height: number } | null {
  let rowIndex = index.rowIndexById.get(targetPath)
  if (rowIndex === undefined) return null
  const item = index.items[rowIndex].row
  if (item.kind !== 'entry' || item.entry.path !== targetPath) {
    rowIndex = index.items.findIndex(
      ({ row }) => row.kind === 'entry' && row.entry.path === targetPath
    )
    if (rowIndex < 0) return null
  }
  return { offset: index.offsetAt(rowIndex), height: index.heightAt(rowIndex) }
}

export function fileTreeRevealScrollCorrection(options: {
  containerTop: number
  containerHeight: number
  targetTop: number
  targetHeight: number
}): number {
  const containerCenter = options.containerTop + options.containerHeight / 2
  const targetCenter = options.targetTop + options.targetHeight / 2
  return targetCenter - containerCenter
}

export type TreeDirectoryCandidate = { name: string; path: string }
export type ListTreeDirectories = (path: string) => Promise<readonly TreeDirectoryCandidate[]>

function isSubsequence(query: string, candidate: string): boolean {
  let queryIndex = 0
  for (const character of candidate) {
    if (character === query[queryIndex]) queryIndex += 1
    if (queryIndex === query.length) return true
  }
  return false
}

function fuzzyDirectoryMatch(
  segment: string,
  candidates: readonly TreeDirectoryCandidate[]
): TreeDirectoryCandidate | null {
  const query = segment.toLocaleLowerCase()
  const ranked = candidates
    .map((candidate, index) => {
      const name = candidate.name.toLocaleLowerCase()
      const tier =
        candidate.name === segment
          ? 0
          : name === query
            ? 1
            : name.startsWith(query)
              ? 2
              : name.includes(query)
                ? 3
                : isSubsequence(query, name)
                  ? 4
                  : null
      return tier === null ? null : { candidate, index, tier }
    })
    .filter(
      (item): item is { candidate: TreeDirectoryCandidate; index: number; tier: number } =>
        item !== null
    )
    .sort((left, right) => left.tier - right.tier || left.index - right.index)
  return ranked[0]?.candidate ?? null
}

export async function resolveFuzzyTreePath(
  inputPath: string,
  listDirectories: ListTreeDirectories
): Promise<string> {
  const normalized = normalizeAbsoluteTreePath(inputPath)
  if (!normalized) return ''
  if (isWindowsDrivePath(normalized)) {
    const driveRoot = `${normalized.slice(0, 2)}\\`
    const segments = normalized.slice(3).split('\\').filter(Boolean)
    let current = driveRoot
    for (const segment of segments) {
      const match = fuzzyDirectoryMatch(segment, await listDirectories(current))
      if (!match) return current
      const resolved = normalizeAbsoluteTreePath(match.path)
      if (!resolved) return current
      current = resolved
    }
    return current
  }
  const segments = normalized.split('/').filter(Boolean)
  let current = '/'
  for (const segment of segments) {
    const match = fuzzyDirectoryMatch(segment, await listDirectories(current))
    if (!match) return current
    const resolved = normalizeAbsoluteTreePath(match.path)
    if (!resolved) return current
    current = resolved
  }
  return current
}
