import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { posix } from 'node:path'
import {
  assertVerificationActive,
  verificationFailure,
  verificationRecord,
  SESSION_VERIFICATION_DEFAULT_BUDGETS,
  verificationText,
  type SessionVerificationCapability
} from './rpc-session-verification-protocol'

function stamp(stat: Stats): string {
  return [
    stat.dev,
    stat.ino,
    stat.mode,
    stat.uid,
    stat.nlink,
    stat.size,
    stat.mtimeMs,
    stat.ctimeMs
  ].join(':')
}
function privateStat(stat: Stats, directory: boolean, allowLinks = false): boolean {
  return (
    (directory ? stat.isDirectory() : stat.isFile() && (allowLinks || stat.nlink === 1)) &&
    (stat.mode & 0o777) === (directory ? 0o700 : 0o600) &&
    (!process.getuid || stat.uid === process.getuid()) &&
    !stat.isSymbolicLink()
  )
}

async function boundedNames(
  directory: string,
  capability: SessionVerificationCapability
): Promise<string[]> {
  const names: string[] = []
  const handle = await opendir(directory)
  for await (const entry of handle) {
    assertVerificationActive(capability)
    if (names.length >= (capability.budgets ?? SESSION_VERIFICATION_DEFAULT_BUDGETS).references)
      verificationFailure('VERIFICATION_LIMIT')
    names.push(entry.name)
  }
  return names
}

/** SDK image sidecars are legitimate hardlinks; all links must remain in this private store. */
async function verifyBlobAliases(
  path: string,
  stat: Stats,
  names: readonly string[]
): Promise<void> {
  const basename = posix.basename(path)
  let count = 1
  for (const name of names) {
    if (!name.startsWith(basename + '.')) continue
    const alias = await lstat(posix.join(posix.dirname(path), name))
    if (alias.dev !== stat.dev || alias.ino !== stat.ino) continue
    if (
      !/^[0-9a-f]{64}\.[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/u.test(name) ||
      !privateStat(alias, false, true)
    )
      verificationFailure('FILE_INVALID')
    count++
  }
  if (count !== stat.nlink) verificationFailure('FILE_INVALID')
}
export async function verifyManagedDirectories(
  capability: SessionVerificationCapability
): Promise<void> {
  assertVerificationActive(capability)
  for (const path of [
    capability.directory,
    capability.journals,
    posix.join(capability.directory, 'data'),
    posix.join(capability.directory, 'data/omp'),
    capability.blobs
  ]) {
    try {
      if (!privateStat(await lstat(path), true) || (await realpath(path)) !== path)
        verificationFailure('FILE_INVALID')
    } catch {
      verificationFailure('FILE_INVALID')
    }
    assertVerificationActive(capability)
  }
  if ((await realpath(capability.projectRoot)) !== capability.projectRoot)
    verificationFailure('IDENTITY_MISMATCH')
}

export interface VerifiedFile {
  readonly digest: string
  readonly identity: string
  readonly size: number
}

export interface SessionShakeReference {
  readonly artifactId: string
  readonly region: number
  readonly tokens: number
  readonly toolName: string
  readonly spill?: boolean
}

/** Match only explicitly referenced SDK region headers, retaining a bounded line prefix. */
function shakeHeaderReader(regions: readonly SessionShakeReference[]): {
  write(text: string): void
  finish(): void
} {
  const expected = new Set(
    regions.map(
      (region) =>
        '### region ' + region.region + ' (' + region.toolName + ', ~' + region.tokens + ' tok)'
    )
  )
  let prefix = '',
    oversized = false
  let first = true,
    pending: string | undefined
  const endLine = (): void => {
    if (first) {
      first = false
      if (oversized || !/^### region 1 \(.+, ~(0|[1-9][0-9]{0,15}) tok\)$/u.test(prefix))
        verificationFailure('FILE_INVALID')
    }
    if (pending !== undefined) {
      if (!oversized && prefix === '') expected.delete(pending)
      pending = undefined
    }
    if (!oversized && expected.has(prefix)) pending = prefix
    prefix = ''
    oversized = false
  }
  return {
    write(text) {
      let start = 0
      for (;;) {
        const newline = text.indexOf('\n', start)
        const segment = text.slice(start, newline < 0 ? text.length : newline)
        if (!oversized) {
          if (prefix.length + segment.length > 8192) oversized = true
          else prefix += segment
        }
        if (newline < 0) break
        endLine()
        start = newline + 1
      }
    },
    finish() {
      if (prefix.length || oversized) endLine()
      if (expected.size) verificationFailure('FILE_INVALID')
    }
  }
}
/** Streams arbitrary asset sizes; the journal has an independent parse-work bound. */
export async function hashPrivateFile(
  path: string,
  capability: SessionVerificationCapability,
  options: {
    maxBytes?: number
    missingAsset?: boolean
    blobNames?: readonly string[]
    utf8?: boolean
    shakeRegions?: readonly SessionShakeReference[]
  } = {}
): Promise<VerifiedFile> {
  assertVerificationActive(capability)
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && options.missingAsset)
      verificationFailure('ASSET_MISSING')
    verificationFailure('FILE_INVALID')
  }
  try {
    const before = await handle.stat()
    if (!privateStat(before, false, options.blobNames !== undefined))
      verificationFailure('FILE_INVALID')
    if (options.blobNames) await verifyBlobAliases(path, before, options.blobNames)
    if (options.maxBytes !== undefined && before.size > options.maxBytes)
      verificationFailure('VERIFICATION_LIMIT')
    const hash = createHash('sha256')
    const decoder =
      options.utf8 || options.shakeRegions?.length
        ? new TextDecoder('utf-8', { fatal: true })
        : undefined
    const headers = options.shakeRegions?.length
      ? shakeHeaderReader(options.shakeRegions)
      : undefined
    const buffer = Buffer.alloc(64 * 1024)
    let length = 0
    for (;;) {
      assertVerificationActive(capability)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (!bytesRead) break
      length += bytesRead
      if (options.maxBytes !== undefined && length > options.maxBytes)
        verificationFailure('VERIFICATION_LIMIT')
      hash.update(buffer.subarray(0, bytesRead))
      try {
        const decoded = decoder?.decode(buffer.subarray(0, bytesRead), { stream: true })
        if (decoded !== undefined) headers?.write(decoded)
      } catch {
        verificationFailure('FILE_INVALID')
      }
    }
    try {
      const decoded = decoder?.decode()
      if (decoded !== undefined) headers?.write(decoded)
    } catch {
      verificationFailure('FILE_INVALID')
    }
    headers?.finish()
    assertVerificationActive(capability)
    const after = await handle.stat()
    if (options.blobNames) await verifyBlobAliases(path, after, options.blobNames)
    if (
      length !== before.size ||
      stamp(before) !== stamp(after) ||
      stamp(await lstat(path)) !== stamp(before)
    )
      verificationFailure('FILE_INVALID')
    return Object.freeze({ digest: hash.digest('hex'), identity: stamp(before), size: length })
  } finally {
    await handle.close()
  }
}

export interface SessionAssetReferences {
  readonly blobs: readonly string[]
  readonly artifacts: readonly string[]
  readonly hydration: readonly string[]
  readonly shake?: readonly SessionShakeReference[]
}

function parseShakeDeltaReplacement(
  text: string
): { tokens: number; artifactId: string; region: number } | null {
  const fallback =
    /^\[shaken ~(0|[1-9][0-9]{0,15}) tokens\]$/u.exec(text) ??
    /(?:^|\n)\[… [1-9][0-9]* lines? compacted \(~(0|[1-9][0-9]{0,15}) tokens\)\]$/u.exec(text)
  if (fallback) {
    if (!Number.isSafeInteger(Number(fallback[1]))) verificationFailure('FILE_INVALID')
    return null
  }
  const match =
    /^\[shaken ~(0|[1-9][0-9]{0,15}) tokens — recover: local:\/\/(0|[1-9][0-9]{0,15})\.log \(region ([1-9][0-9]{0,15})\)\]$/u.exec(
      text
    ) ??
    /(?:^|\n)\[… [1-9][0-9]* lines? compacted \(~(0|[1-9][0-9]{0,15}) tokens\) — recover: local:\/\/(0|[1-9][0-9]{0,15})\.log \(region ([1-9][0-9]{0,15})\)\]$/u.exec(
      text
    )
  if (!match || !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[3])))
    verificationFailure('FILE_INVALID')
  return { tokens: Number(match[1]), artifactId: match[2], region: Number(match[3]) }
}

interface ShakeDeltaCollectorContext {
  readonly toolResultById: ReadonlyMap<string, Record<string, unknown>>
  readonly capability: SessionVerificationCapability
  readonly maxNodes: number
  readonly nodes: { count: number }
  readonly artifact: (value: unknown) => void
  readonly shake: SessionShakeReference[]
}

function collectShakeDeltaEntry(
  entry: Record<string, unknown>,
  ctx: ShakeDeltaCollectorContext
): void {
  if (
    !verificationRecord(entry.data) ||
    !Number.isSafeInteger(entry.data.at) ||
    (entry.data.at as number) < 0 ||
    !Array.isArray(entry.data.ops)
  )
    verificationFailure('FILE_INVALID')
  for (const op of entry.data.ops) {
    assertVerificationActive(ctx.capability)
    if (++ctx.nodes.count > ctx.maxNodes) verificationFailure('VERIFICATION_LIMIT')
    if (!verificationRecord(op)) verificationFailure('FILE_INVALID')
    if (op.kind !== 'toolResult') continue
    if (typeof op.entryId !== 'string' || typeof op.replacement !== 'string')
      verificationFailure('FILE_INVALID')
    const target = ctx.toolResultById.get(op.entryId)
    if (!target || !verificationText(target.toolName, 1024)) verificationFailure('FILE_INVALID')
    const parsed = parseShakeDeltaReplacement(op.replacement)
    if (!parsed) continue
    ctx.artifact(parsed.artifactId)
    ctx.shake.push(
      Object.freeze({
        artifactId: parsed.artifactId,
        tokens: parsed.tokens,
        region: parsed.region,
        toolName: target.toolName,
        spill: true
      })
    )
  }
}

/** Only actual persistence carriers confer dependency authority, never free-form prose. */
export function collectSessionAssetReferences(
  entries: readonly unknown[],
  capability: SessionVerificationCapability
): SessionAssetReferences {
  const budgets = capability.budgets ?? SESSION_VERIFICATION_DEFAULT_BUDGETS
  const blobs = new Set<string>(),
    artifacts = new Set<string>()
  const hydration = new Set<string>()
  const shake: SessionShakeReference[] = []
  const stack: Array<{ value: unknown; key?: string }> = [{ value: entries }]
  const nodeCounter = { count: 0 }
  let references = 0
  const blob = (value: unknown, url = false): void => {
    if (typeof value !== 'string' || !value.startsWith('blob:')) return
    if (!/^blob:sha256:[0-9a-f]{64}$/u.test(value)) verificationFailure('FILE_INVALID')
    if (++references > budgets.references) verificationFailure('VERIFICATION_LIMIT')
    blobs.add(value.slice(12))
    hydration.add((url ? 'url:' : 'base64:') + value.slice(12))
  }
  const artifact = (value: unknown): void => {
    if (value === undefined) return
    if (
      typeof value !== 'string' ||
      !/^(0|[1-9][0-9]{0,15})$/u.test(value) ||
      !Number.isSafeInteger(Number(value))
    )
      verificationFailure('FILE_INVALID')
    if (++references > budgets.references) verificationFailure('VERIFICATION_LIMIT')
    artifacts.add(value)
  }
  const artifactUri = (value: unknown): void => {
    if (typeof value !== 'string' || !value.startsWith('artifact:')) return
    const match =
      /^artifact:\/\/(0|[1-9][0-9]{0,15})(?::(?:raw:)?[1-9][0-9]*(?:-[1-9][0-9]*)?)?$/u.exec(value)
    if (!match) verificationFailure('FILE_INVALID')
    artifact(match[1])
  }
  // SDK shake persistence uses either append-only custom 'shake-delta-v1' entries
  // (referencing spill files local://<id>.log) or legacy in-place prunedAt toolResult
  // messages (artifact://<id>). Ordinary URI prose and nested objects grant no authority.
  const toolResultById = new Map<string, Record<string, unknown>>()
  const shakeDeltaCtx: ShakeDeltaCollectorContext = {
    toolResultById,
    capability,
    maxNodes: budgets.nodes,
    nodes: nodeCounter,
    artifact,
    shake
  }
  for (const entry of entries) {
    assertVerificationActive(capability)
    if (++nodeCounter.count > budgets.nodes) verificationFailure('VERIFICATION_LIMIT')
    if (!verificationRecord(entry)) continue
    if (entry.type === 'custom' && entry.customType === 'shake-delta-v1') {
      collectShakeDeltaEntry(entry, shakeDeltaCtx)
      continue
    }
    if (entry.type !== 'message' || !verificationRecord(entry.message)) continue
    const message = entry.message
    if (message.role !== 'toolResult') continue
    if (typeof entry.id === 'string') toolResultById.set(entry.id, message)
    if (!Object.hasOwn(message, 'prunedAt')) continue
    if (typeof message.content === 'string' && message.content.startsWith('[shaken'))
      verificationFailure('FILE_INVALID')
    if (!Array.isArray(message.content)) continue
    const texts = message.content.filter(
      (block) => verificationRecord(block) && block.type === 'text'
    )
    if (!texts.some((block) => typeof block.text === 'string' && block.text.startsWith('[shaken')))
      continue
    if (
      !Number.isSafeInteger(message.prunedAt) ||
      (message.prunedAt as number) < 0 ||
      texts.length !== 1 ||
      typeof texts[0].text !== 'string' ||
      !verificationText(message.toolName, 1024)
    )
      verificationFailure('FILE_INVALID')
    const text = texts[0].text
    // This is the SDK's legitimate no-artifact fallback, with no recovery URI.
    const fallback = /^\[shaken ~(0|[1-9][0-9]{0,15}) tokens\]$/u.exec(text)
    if (fallback) {
      if (!Number.isSafeInteger(Number(fallback[1]))) verificationFailure('FILE_INVALID')
      continue
    }
    const match =
      /^\[shaken ~(0|[1-9][0-9]{0,15}) tokens — recover: artifact:\/\/(0|[1-9][0-9]{0,15}) \(region ([1-9][0-9]{0,15})\)\]$/u.exec(
        text
      )
    if (
      !match ||
      !Number.isSafeInteger(Number(match[1])) ||
      !Number.isSafeInteger(Number(match[3]))
    )
      verificationFailure('FILE_INVALID')
    artifact(match[2])
    shake.push(
      Object.freeze({
        artifactId: match[2],
        tokens: Number(match[1]),
        region: Number(match[3]),
        toolName: message.toolName
      })
    )
  }
  while (stack.length) {
    assertVerificationActive(capability)
    if (++nodeCounter.count > budgets.nodes) verificationFailure('VERIFICATION_LIMIT')
    const { value, key } = stack.pop()!
    if (Array.isArray(value)) {
      if (nodeCounter.count + stack.length + value.length > budgets.nodes)
        verificationFailure('VERIFICATION_LIMIT')
      for (const child of value) stack.push({ value: child, key })
      continue
    }
    if (!verificationRecord(value)) continue
    const image =
      typeof value.data === 'string' &&
      (value.type === 'image' ||
        (typeof value.mimeType === 'string' && value.mimeType.toLowerCase().startsWith('image/')))
    if (
      image &&
      ((key === 'content' && value.type === 'image') || key === 'images' || key === 'frames')
    )
      blob(value.data)
    if (value.type === 'image_generation_call') blob(value.result)
    blob(value.image_url, true)
    if (key === 'meta') {
      if (verificationRecord(value.truncation)) artifact(value.truncation.artifactId)
      if (verificationRecord(value.limits) && verificationRecord(value.limits.columnTruncated)) {
        artifact(value.limits.columnTruncated.artifactId)
        artifactUri(value.limits.columnTruncated.selectorBase)
      }
      if (verificationRecord(value.source) && value.source.type === 'internal')
        artifactUri(value.source.value)
    }
    for (const [childKey, child] of Object.entries(value)) {
      if (nodeCounter.count + stack.length >= budgets.nodes)
        verificationFailure('VERIFICATION_LIMIT')
      stack.push({ value: child, key: childKey })
    }
  }
  return Object.freeze({
    blobs: Object.freeze([...blobs].sort()),
    artifacts: Object.freeze([...artifacts].sort()),
    hydration: Object.freeze([...hydration].sort()),
    ...(shake.length ? { shake: Object.freeze(shake) } : {})
  })
}

async function indexArtifactDirectory(
  directory: string,
  capability: SessionVerificationCapability,
  requirePresent: boolean
): Promise<{ files: string[]; byId: Map<string, string[]> }> {
  let files: string[] = []
  try {
    if (!privateStat(await lstat(directory), true) || (await realpath(directory)) !== directory)
      verificationFailure('FILE_INVALID')
    files = await boundedNames(directory, capability)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (requirePresent) verificationFailure('ASSET_MISSING')
      return { files: [], byId: new Map() }
    }
    verificationFailure('FILE_INVALID')
  }
  if (files.length > (capability.budgets ?? SESSION_VERIFICATION_DEFAULT_BUDGETS).references)
    verificationFailure('VERIFICATION_LIMIT')
  const byId = new Map<string, string[]>()
  for (const name of files) {
    const id = /^([0-9]+)\./u.exec(name)?.[1]
    if (id === undefined) continue
    const matches = byId.get(id) ?? []
    matches.push(name)
    byId.set(id, matches)
  }
  return { files, byId }
}

interface ArtifactLocationInput {
  readonly id: string
  readonly shakeRegions: readonly SessionShakeReference[] | undefined
  readonly directory: string
  readonly byId: ReadonlyMap<string, string[]>
  readonly localDirectory: string
  readonly localById: ReadonlyMap<string, string[]>
}

function singleArtifactMatch(matches: readonly string[] | undefined): string {
  if (!matches?.length) verificationFailure('ASSET_MISSING')
  if (matches.length !== 1) verificationFailure('FILE_INVALID')
  return matches[0]
}

function resolveShakeArtifactLocation(
  input: ArtifactLocationInput,
  shakeRegions: readonly SessionShakeReference[]
): { assetDir: string; name: string; relName: string } {
  const { id, directory, byId, localDirectory, localById } = input
  const hasSpill = shakeRegions.some((region) => region.spill)
  const hasLegacy = shakeRegions.some((region) => !region.spill)
  if (hasSpill && hasLegacy) verificationFailure('FILE_INVALID')
  const name = singleArtifactMatch(hasSpill ? localById.get(id) : byId.get(id))
  const expectedName = hasSpill ? id + '.log' : id + '.shake.log'
  if (name !== expectedName) verificationFailure('FILE_INVALID')
  return {
    assetDir: hasSpill ? localDirectory : directory,
    name,
    relName: hasSpill ? 'local/' + name : name
  }
}

function resolveArtifactLocation(input: ArtifactLocationInput): {
  assetDir: string
  name: string
  relName: string
} {
  const { id, shakeRegions, directory, byId, localDirectory, localById } = input
  if (shakeRegions) return resolveShakeArtifactLocation(input, shakeRegions)
  const rootMatches = byId.get(id) ?? []
  const localMatches = localById.get(id) ?? []
  if (rootMatches.length && localMatches.length) verificationFailure('FILE_INVALID')
  const useLocal = localMatches.length > 0
  const name = singleArtifactMatch(useLocal ? localMatches : rootMatches)
  return {
    assetDir: useLocal ? localDirectory : directory,
    name,
    relName: useLocal ? 'local/' + name : name
  }
}

/** Artifacts are pinned to this journal; another registry session cannot satisfy a missing id. */
export async function verifySessionAssets(
  refs: SessionAssetReferences,
  journalPath: string,
  capability: SessionVerificationCapability
): Promise<{ readonly digest: string; readonly revision: string }> {
  const inventory = createHash('sha256')
  const revision = createHash('sha256')
  const hydration = new Set(refs.hydration)
  let decodedWork = 0
  const blobNames = refs.blobs.length ? await boundedNames(capability.blobs, capability) : []
  const aliases = new Map<string, string[]>()
  for (const name of blobNames) {
    const hash = name.slice(0, 64)
    const names = aliases.get(hash) ?? []
    names.push(name)
    aliases.set(hash, names)
  }
  for (const hash of refs.blobs) {
    const file = await hashPrivateFile(posix.join(capability.blobs, hash), capability, {
      missingAsset: true,
      blobNames: aliases.get(hash) ?? []
    })
    if (file.digest !== hash) verificationFailure('FILE_INVALID')
    // SDK.open eagerly keeps base64/URL strings, and context may hydrate lazy
    // frames. Budget the raw buffer and UTF-16 strings before either SDK step.
    if (hydration.has('base64:' + hash)) decodedWork += file.size + Math.ceil(file.size / 3) * 8
    if (hydration.has('url:' + hash)) decodedWork += file.size * 3
    if (
      !Number.isSafeInteger(decodedWork) ||
      decodedWork > (capability.budgets ?? SESSION_VERIFICATION_DEFAULT_BUDGETS).hydratedBytes
    )
      verificationFailure('VERIFICATION_LIMIT')
    inventory.update(JSON.stringify(['blob', hash, file.digest]))
    revision.update(JSON.stringify(['blob', hash, file]))
  }
  if (refs.artifacts.length) {
    const shakeById = new Map<string, SessionShakeReference[]>()
    for (const region of refs.shake ?? []) {
      const regions = shakeById.get(region.artifactId) ?? []
      regions.push(region)
      shakeById.set(region.artifactId, regions)
    }
    const directory = journalPath.slice(0, -'.jsonl'.length)
    const { files, byId } = await indexArtifactDirectory(directory, capability, true)
    const hasSpillRef = refs.shake?.some((region) => region.spill) ?? false
    const localDirectory = posix.join(directory, 'local')
    const localById =
      hasSpillRef || files.includes('local')
        ? (await indexArtifactDirectory(localDirectory, capability, hasSpillRef)).byId
        : new Map<string, string[]>()
    for (const id of refs.artifacts) {
      const shakeRegions = shakeById.get(id)
      const resolved = resolveArtifactLocation({
        id,
        shakeRegions,
        directory,
        byId,
        localDirectory,
        localById
      })
      const file = await hashPrivateFile(posix.join(resolved.assetDir, resolved.name), capability, {
        missingAsset: true,
        ...(shakeRegions ? { shakeRegions } : {})
      })
      inventory.update(JSON.stringify(['artifact', id, resolved.relName, file.digest]))
      revision.update(JSON.stringify(['artifact', id, resolved.relName, file]))
    }
  }
  assertVerificationActive(capability)
  return Object.freeze({ digest: inventory.digest('hex'), revision: revision.digest('hex') })
}
