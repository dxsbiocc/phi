import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, posix, relative, sep } from 'node:path'

import { KeyedAbortableLock } from './keyed-lock'
import {
  publishRemoteSkillBundle,
  validateRemoteSkillBundle,
  validateRemoteSkillBundlesBatch
} from './skill-bundle-transport'
import type {
  RemoteRuntimeWorkspace,
  RemoteSkillBundleFile,
  RemoteSkillPackageLayout
} from './types'

export type { RemoteSkillBundleFile, RemoteSkillPackageLayout } from './types'

export const MAX_REMOTE_SKILL_FILES = 5_000
export const MAX_REMOTE_SKILL_BYTES = 128 * 1024 * 1024 // 128 MiB
const bundleLocks = new KeyedAbortableLock()
const PREVALIDATED_BUNDLE_FILE = Symbol('phi.prevalidatedRemoteSkillBundleFile')
const MAX_CACHED_SKILL_FILES = 4_096

interface CachedSkillFileEntry {
  readonly dev: number
  readonly ino: number
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly content: Buffer
  readonly contentHash: string
}

const fileContentCache = new Map<string, CachedSkillFileEntry>()

function readCachedSkillFileContent(
  readPath: string,
  stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }
): { content: Buffer; contentHash: string } {
  const cached = fileContentCache.get(readPath)
  if (
    cached &&
    cached.dev === stat.dev &&
    cached.ino === stat.ino &&
    cached.size === stat.size &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.ctimeMs === stat.ctimeMs
  ) {
    fileContentCache.delete(readPath)
    fileContentCache.set(readPath, cached)
    return { content: cached.content, contentHash: cached.contentHash }
  }
  const content = readFileSync(readPath)
  const contentHash = createHash('sha256').update(content).digest('hex')
  if (fileContentCache.size >= MAX_CACHED_SKILL_FILES) {
    const oldest = fileContentCache.keys().next().value
    if (oldest !== undefined) fileContentCache.delete(oldest)
  }
  fileContentCache.set(readPath, {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    content,
    contentHash
  })
  return { content, contentHash }
}

function markPrevalidatedFile(file: RemoteSkillBundleFile): RemoteSkillBundleFile {
  Object.defineProperty(file, PREVALIDATED_BUNDLE_FILE, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false
  })
  return file
}

function isPrevalidatedFile(file: RemoteSkillBundleFile): boolean {
  return Boolean(
    (file as RemoteSkillBundleFile & { [PREVALIDATED_BUNDLE_FILE]?: boolean })[
      PREVALIDATED_BUNDLE_FILE
    ]
  )
}

const EXCLUDED_DIR_NAMES = new Set([
  '__pycache__',
  '.git',
  'node_modules',
  '.pytest_cache',
  '.mypy_cache'
])

const EXCLUDED_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db'])

function shouldExcludeRemoteSkillDir(name: string): boolean {
  return EXCLUDED_DIR_NAMES.has(name)
}

export function shouldExcludeRemoteSkillFile(name: string): boolean {
  if (EXCLUDED_FILE_NAMES.has(name)) return true
  if (name.endsWith('.pyc') || name.endsWith('.pyo')) return true
  // Desktop gallery preview images (preview.png / preview_*.png) are UI-only assets.
  if (/^preview(?:_.*)?\.png$/i.test(name)) return true
  return false
}

function formatUploadLimitError(fileCount: number, bytes: number, relativePath: string): Error {
  const mib = (bytes / (1024 * 1024)).toFixed(2)
  const limitMiB = Math.round(MAX_REMOTE_SKILL_BYTES / (1024 * 1024))
  return new Error(
    `Skill resources exceed the remote upload limit (${MAX_REMOTE_SKILL_FILES} files or ${limitMiB} MiB): ` +
      `reached ${fileCount} files and ${mib} MiB at "${relativePath}"`
  )
}

const SHARED_PACKAGE_DIRS = ['lib', 'data', 'references', 'templates', 'assets'] as const
const SHARED_PACKAGE_DIR_SET = new Set<string>(SHARED_PACKAGE_DIRS)

export interface RemoteSkillBundle {
  hash: string
  relativeDir: string
  absoluteDir: string
  /** Staged package root directory when shared plugin libraries are bundled alongside the skill. */
  rootRelativeDir?: string
  rootDir?: string
  files: ReadonlySet<string>
}

export interface CollectRemoteSkillBundleOptions {
  /** Optional outer package/plugin directory boundary for dereferencing internal symlinks. */
  allowedRoot?: string
}

export interface PrepareRemoteSkillBundleFilesOptions {
  /** Optional shared plugin/package layout preserving relative imports (e.g. `../../../lib`). */
  packageLayout?: RemoteSkillPackageLayout
}

export interface RemoteSkillBatchInput {
  id: string
  skillDir: string
  allowedRoot?: string
}

export type RemoteSkillBatchOutcome =
  | { readonly id: string; readonly ok: true; readonly bundle: RemoteSkillBundle }
  | { readonly id: string; readonly ok: false; readonly error: unknown }

export async function prepareRemoteSkillBundle(
  skillDir: string,
  workspace: RemoteRuntimeWorkspace,
  signal?: AbortSignal,
  options?: CollectRemoteSkillBundleOptions
): Promise<RemoteSkillBundle> {
  const files = collectRemoteSkillBundleFiles(skillDir, options)
  const packageLayout = collectRemoteSkillPackageLayout(skillDir, options)
  return prepareRemoteSkillBundleFiles(files, workspace, signal, {
    ...(packageLayout ? { packageLayout } : {})
  })
}

function normalizeValidatedSkillSubdir(skillSubdir: string): string {
  const parts = skillSubdir.split('/')
  if (
    !skillSubdir ||
    posix.isAbsolute(skillSubdir) ||
    skillSubdir.includes('\\') ||
    parts.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        part.includes('\0') ||
        part.includes('\n') ||
        part.includes('\r')
    )
  ) {
    throw new Error(`Invalid Skill package subdirectory: ${skillSubdir}`)
  }
  if (parts[0] === '.phi-skill-bundle' || SHARED_PACKAGE_DIR_SET.has(parts[0])) {
    throw new Error(`Skill package subdirectory collides with shared resources: ${skillSubdir}`)
  }
  return parts.join('/')
}

export function assertCombinedRemoteSkillLimits(
  skillFiles: readonly RemoteSkillBundleFile[],
  packageLayout?: RemoteSkillPackageLayout
): void {
  const sharedFiles = packageLayout?.sharedFiles ?? []
  let count = 0
  let bytes = 0
  for (const file of skillFiles) {
    count += 1
    bytes += file.content.length
    if (count > MAX_REMOTE_SKILL_FILES || bytes > MAX_REMOTE_SKILL_BYTES) {
      throw formatUploadLimitError(count, bytes, file.relativePath)
    }
  }
  const prefix = packageLayout?.skillSubdir ?? ''
  for (const file of sharedFiles) {
    count += 1
    bytes += file.content.length
    if (count > MAX_REMOTE_SKILL_FILES || bytes > MAX_REMOTE_SKILL_BYTES) {
      throw formatUploadLimitError(
        count,
        bytes,
        prefix ? `${file.relativePath} (with ${prefix})` : file.relativePath
      )
    }
  }
}

function buildStagedBundle(
  skillFiles: readonly RemoteSkillBundleFile[],
  runtimeRoot: string,
  packageLayout?: RemoteSkillPackageLayout
): { bundle: RemoteSkillBundle; archiveFiles: RemoteSkillBundleFile[] } {
  const checkedSkillFiles = validateRemoteSkillBundleFiles(skillFiles)
  if (!packageLayout || packageLayout.sharedFiles.length === 0) {
    const hash = bundleHash(checkedSkillFiles)
    const relativeDir = posix.join('skills', hash)
    return {
      bundle: {
        hash,
        relativeDir,
        absoluteDir: posix.join(runtimeRoot, relativeDir),
        files: new Set(checkedSkillFiles.map((file) => file.relativePath))
      },
      archiveFiles: checkedSkillFiles
    }
  }
  const skillSubdir = normalizeValidatedSkillSubdir(packageLayout.skillSubdir)
  const checkedSharedFiles = validateRemoteSkillBundleFiles(packageLayout.sharedFiles)
  for (const shared of checkedSharedFiles) {
    const topDir = shared.relativePath.split('/')[0]
    if (!SHARED_PACKAGE_DIR_SET.has(topDir)) {
      throw new Error(`Invalid shared Skill package resource path: ${shared.relativePath}`)
    }
  }
  const archiveFiles = validateRemoteSkillBundleFiles([
    ...checkedSkillFiles.map((file) =>
      markPrevalidatedFile({
        ...file,
        relativePath: posix.join(skillSubdir, file.relativePath)
      })
    ),
    ...checkedSharedFiles
  ])
  const hash = bundleHash(archiveFiles)
  const rootRelativeDir = posix.join('skills', hash)
  const rootDir = posix.join(runtimeRoot, rootRelativeDir)
  const relativeDir = posix.join(rootRelativeDir, skillSubdir)
  return {
    bundle: {
      hash,
      relativeDir,
      absoluteDir: posix.join(rootDir, skillSubdir),
      rootRelativeDir,
      rootDir,
      files: new Set(checkedSkillFiles.map((file) => file.relativePath))
    },
    archiveFiles
  }
}

export async function prepareRemoteSkillBundleFiles(
  files: readonly RemoteSkillBundleFile[],
  workspace: RemoteRuntimeWorkspace,
  signal?: AbortSignal,
  options?: PrepareRemoteSkillBundleFilesOptions
): Promise<RemoteSkillBundle> {
  const { bundle, archiveFiles } = buildStagedBundle(
    files,
    workspace.runtimeRoot,
    options?.packageLayout
  )
  return withBundleLock(`${workspace.runtimeRoot}\0${bundle.hash}`, signal, async () => {
    const validation = await validateRemoteSkillBundle(workspace, bundle, archiveFiles, signal)
    if (validation.status === 'unsafe') {
      throw new Error('Remote Skill bundle destination contains an unsafe symlink')
    }
    if (validation.status === 'reusable') return bundle
    await publishRemoteSkillBundle(workspace, bundle, archiveFiles, signal)
    return bundle
  })
}

/**
 * Stages multiple local Skill directories against a remote workspace, coalescing
 * remote verification into a single SSH round-trip across all unique bundle hashes.
 */
export async function prepareRemoteSkillBundlesBatch(
  inputs: readonly RemoteSkillBatchInput[],
  workspace: RemoteRuntimeWorkspace,
  signal?: AbortSignal
): Promise<RemoteSkillBatchOutcome[]> {
  const outcomes = new Map<string, RemoteSkillBatchOutcome>()
  const byHash = new Map<
    string,
    { bundle: RemoteSkillBundle; files: RemoteSkillBundleFile[]; ids: string[] }
  >()
  const sharedByCanonicalAllowedRoot = new Map<
    string,
    readonly RemoteSkillBundleFile[] | undefined
  >()

  for (const input of inputs) {
    signal?.throwIfAborted()
    try {
      const collectOptions = { allowedRoot: input.allowedRoot }
      const rawFiles = collectRemoteSkillBundleFiles(input.skillDir, collectOptions)
      const packageLayout = collectRemoteSkillPackageLayout(
        input.skillDir,
        collectOptions,
        sharedByCanonicalAllowedRoot
      )
      const { bundle, archiveFiles } = buildStagedBundle(
        rawFiles,
        workspace.runtimeRoot,
        packageLayout
      )
      const existing = byHash.get(bundle.hash)
      if (existing) existing.ids.push(input.id)
      else byHash.set(bundle.hash, { bundle, files: archiveFiles, ids: [input.id] })
    } catch (error) {
      signal?.throwIfAborted()
      outcomes.set(input.id, { id: input.id, ok: false, error })
    }
  }

  const uniqueEntries = [...byHash.values()].sort((a, b) =>
    a.bundle.hash.localeCompare(b.bundle.hash)
  )
  if (uniqueEntries.length === 0) {
    return inputs.map((input) => outcomes.get(input.id)!)
  }

  const lockKeys = uniqueEntries.map((entry) => `${workspace.runtimeRoot}\0${entry.bundle.hash}`)
  await withMultiBundleLocks(lockKeys, signal, async () => {
    let batchValidations: Map<string, { status: 'reusable' | 'repair' | 'unsafe' }> | undefined
    try {
      batchValidations = await validateRemoteSkillBundlesBatch(workspace, uniqueEntries, signal)
    } catch {
      signal?.throwIfAborted()
      // Fall back to per-bundle validation if batch verification encounters a transport glitch.
    }

    for (const entry of uniqueEntries) {
      signal?.throwIfAborted()
      try {
        const validation =
          batchValidations?.get(entry.bundle.hash) ??
          (await validateRemoteSkillBundle(workspace, entry.bundle, entry.files, signal))
        if (validation.status === 'unsafe') {
          throw new Error('Remote Skill bundle destination contains an unsafe symlink')
        }
        if (validation.status !== 'reusable') {
          await publishRemoteSkillBundle(workspace, entry.bundle, entry.files, signal)
        }
        for (const id of entry.ids) {
          outcomes.set(id, { id, ok: true, bundle: entry.bundle })
        }
      } catch (error) {
        signal?.throwIfAborted()
        for (const id of entry.ids) {
          outcomes.set(id, { id, ok: false, error })
        }
      }
    }
  })

  return inputs.map((input) => outcomes.get(input.id)!)
}

export function validateRemoteSkillBundleFiles(
  files: readonly RemoteSkillBundleFile[]
): RemoteSkillBundleFile[] {
  const checked: RemoteSkillBundleFile[] = []
  const paths = new Set<string>()
  let bytes = 0
  for (const file of files) {
    const parts = file.relativePath.split('/')
    if (
      !file.relativePath ||
      posix.isAbsolute(file.relativePath) ||
      file.relativePath.includes('\\') ||
      parts.some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          part.includes('\0') ||
          part.includes('\n') ||
          part.includes('\r')
      )
    ) {
      throw new Error(`Invalid Skill resource path: ${file.relativePath}`)
    }
    if (parts[0] === '.phi-skill-bundle') {
      throw new Error(`Reserved Skill resource path: ${file.relativePath}`)
    }
    if (paths.has(file.relativePath)) {
      throw new Error(`Duplicate Skill resource path: ${file.relativePath}`)
    }
    if (!Buffer.isBuffer(file.content))
      throw new Error(`Invalid Skill resource content: ${file.relativePath}`)
    let content: Buffer
    let contentHash: string
    if (isPrevalidatedFile(file)) {
      content = file.content
      contentHash = file.contentHash
    } else {
      content = Buffer.from(file.content)
      contentHash = createHash('sha256').update(content).digest('hex')
      if (contentHash !== file.contentHash) {
        throw new Error(`Skill resource content hash mismatch: ${file.relativePath}`)
      }
    }
    bytes += content.length
    if (checked.length >= MAX_REMOTE_SKILL_FILES || bytes > MAX_REMOTE_SKILL_BYTES) {
      throw formatUploadLimitError(checked.length + 1, bytes, file.relativePath)
    }
    paths.add(file.relativePath)
    checked.push(
      isPrevalidatedFile(file)
        ? file
        : markPrevalidatedFile({
            relativePath: file.relativePath,
            content,
            contentHash,
            executable: file.executable === true
          })
    )
  }
  checked.sort((left, right) => left.relativePath.localeCompare(right.relativePath))
  return checked
}

function isInsideOrEqualCanonicalRoot(canonicalRoot: string, candidatePath: string): boolean {
  const rel = relative(canonicalRoot, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function resolveInternalSymlinkTarget(
  canonicalAllowedRoot: string,
  linkPath: string,
  entryName: string
): string {
  let targetPath: string
  try {
    targetPath = realpathSync(linkPath)
  } catch {
    throw new Error(`Skill resource contains an unsafe symlink: ${entryName}`)
  }
  const relToAllowed = relative(canonicalAllowedRoot, targetPath)
  if (!relToAllowed || relToAllowed.startsWith('..') || isAbsolute(relToAllowed)) {
    throw new Error(`Skill resource contains an unsafe symlink: ${entryName}`)
  }
  return targetPath
}

export function collectRemoteSkillBundleFiles(
  root: string,
  options?: CollectRemoteSkillBundleOptions
): RemoteSkillBundleFile[] {
  const canonicalSkillRoot = realpathSync(root)
  const canonicalAllowedRoot = options?.allowedRoot
    ? realpathSync(options.allowedRoot)
    : canonicalSkillRoot
  if (!isInsideOrEqualCanonicalRoot(canonicalAllowedRoot, canonicalSkillRoot)) {
    throw new Error('Skill directory lies outside its allowed package root')
  }
  const files: RemoteSkillBundleFile[] = []
  let bytes = 0

  const addFile = (
    logicalPath: string,
    readPath: string,
    stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number; mode: number }
  ): void => {
    const relativePath = remoteRelative(root, logicalPath)
    const { content, contentHash } = readCachedSkillFileContent(readPath, stat)
    bytes += content.length
    if (files.length >= MAX_REMOTE_SKILL_FILES || bytes > MAX_REMOTE_SKILL_BYTES) {
      throw formatUploadLimitError(files.length + 1, bytes, relativePath)
    }
    files.push(
      markPrevalidatedFile({
        relativePath,
        content,
        contentHash,
        executable: relativePath.startsWith('scripts/') || Boolean(stat.mode & 0o111)
      })
    )
  }

  const walkSymlinkEntry = (
    path: string,
    entryName: string,
    ancestors: ReadonlySet<string>
  ): void => {
    const targetPath = resolveInternalSymlinkTarget(canonicalAllowedRoot, path, entryName)
    const targetStat = statSync(targetPath)
    if (targetStat.isDirectory()) {
      if (shouldExcludeRemoteSkillDir(entryName)) return
      if (ancestors.has(targetPath)) {
        throw new Error(`Skill resource contains an unsafe symlink: ${entryName}`)
      }
      const nextAncestors = new Set(ancestors)
      nextAncestors.add(targetPath)
      walk(path, nextAncestors)
      return
    }
    if (!targetStat.isFile()) {
      throw new Error(`Skill resource contains an unsupported file type: ${entryName}`)
    }
    if (!shouldExcludeRemoteSkillFile(entryName)) {
      addFile(path, targetPath, targetStat)
    }
  }

  const walk = (directory: string, ancestors: ReadonlySet<string>): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        walkSymlinkEntry(path, entry.name, ancestors)
        continue
      }
      if (entry.isDirectory()) {
        if (shouldExcludeRemoteSkillDir(entry.name)) continue
        const nextAncestors = new Set(ancestors)
        nextAncestors.add(realpathSync(path))
        walk(path, nextAncestors)
        continue
      }
      if (!entry.isFile())
        throw new Error(`Skill resource contains an unsupported file type: ${entry.name}`)
      if (shouldExcludeRemoteSkillFile(entry.name)) continue
      addFile(path, path, lstatSync(path))
    }
  }
  walk(root, new Set([canonicalSkillRoot]))
  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath))
  return files
}

function collectSharedPackageFilesForRoot(
  canonicalAllowedRoot: string
): readonly RemoteSkillBundleFile[] | undefined {
  const sharedFiles: RemoteSkillBundleFile[] = []
  let bytes = 0
  for (const dirName of SHARED_PACKAGE_DIRS) {
    const candidateDir = join(canonicalAllowedRoot, dirName)
    let entryStat: ReturnType<typeof lstatSync>
    try {
      entryStat = lstatSync(candidateDir)
    } catch {
      continue
    }
    if (entryStat.isSymbolicLink()) {
      const resolvedDir = resolveInternalSymlinkTarget(canonicalAllowedRoot, candidateDir, dirName)
      if (!statSync(resolvedDir).isDirectory()) continue
    } else if (!entryStat.isDirectory()) {
      continue
    }
    const subFiles = collectRemoteSkillBundleFiles(candidateDir, {
      allowedRoot: canonicalAllowedRoot
    })
    for (const file of subFiles) {
      const relativePath = posix.join(dirName, file.relativePath)
      bytes += file.content.length
      if (sharedFiles.length >= MAX_REMOTE_SKILL_FILES || bytes > MAX_REMOTE_SKILL_BYTES) {
        throw formatUploadLimitError(sharedFiles.length + 1, bytes, relativePath)
      }
      sharedFiles.push(
        markPrevalidatedFile({
          ...file,
          relativePath,
          executable: Boolean(file.executable)
        })
      )
    }
  }
  if (sharedFiles.length === 0) return undefined
  sharedFiles.sort((left, right) => left.relativePath.localeCompare(right.relativePath))
  return sharedFiles
}

export function collectRemoteSkillPackageLayout(
  skillDir: string,
  options?: CollectRemoteSkillBundleOptions,
  sharedRootMemo?: Map<string, readonly RemoteSkillBundleFile[] | undefined>
): RemoteSkillPackageLayout | undefined {
  if (!options?.allowedRoot) return undefined
  const canonicalSkillRoot = realpathSync(skillDir)
  const canonicalAllowedRoot = realpathSync(options.allowedRoot)
  if (
    canonicalSkillRoot === canonicalAllowedRoot ||
    !isInsideOrEqualCanonicalRoot(canonicalAllowedRoot, canonicalSkillRoot)
  ) {
    return undefined
  }
  const skillSubdir = normalizeValidatedSkillSubdir(
    remoteRelative(canonicalAllowedRoot, canonicalSkillRoot)
  )
  let sharedFiles: readonly RemoteSkillBundleFile[] | undefined
  if (sharedRootMemo?.has(canonicalAllowedRoot)) {
    sharedFiles = sharedRootMemo.get(canonicalAllowedRoot)
  } else {
    sharedFiles = collectSharedPackageFilesForRoot(canonicalAllowedRoot)
    sharedRootMemo?.set(canonicalAllowedRoot, sharedFiles)
  }
  if (!sharedFiles || sharedFiles.length === 0) return undefined
  return { skillSubdir, sharedFiles }
}

function remoteRelative(root: string, path: string): string {
  const value = relative(root, path)
  const parts = value.split(sep)
  if (
    !value ||
    parts.includes('..') ||
    parts.some(
      (part) =>
        !part ||
        part.includes('\0') ||
        part.includes('\\') ||
        part.includes('\n') ||
        part.includes('\r')
    )
  ) {
    throw new Error('Invalid Skill resource path')
  }
  return parts.join('/')
}

function bundleHash(files: readonly RemoteSkillBundleFile[]): string {
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(file.relativePath).update('\0')
    hash.update(file.executable ? '755' : '600').update('\0')
    hash.update(String(file.content.length)).update('\0')
    hash.update(file.content)
  }
  return hash.digest('hex')
}

function withBundleLock<T>(
  key: string,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>
): Promise<T> {
  return bundleLocks.run(key, signal, operation)
}

async function withMultiBundleLocks<T>(
  sortedKeys: readonly string[],
  signal: AbortSignal | undefined,
  operation: () => Promise<T>
): Promise<T> {
  const runAt = (index: number): Promise<T> => {
    if (index >= sortedKeys.length) return operation()
    return withBundleLock(sortedKeys[index], signal, () => runAt(index + 1))
  }
  return runAt(0)
}
