import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs'
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { errorMessage } from '../shared/errorCodes'
import type { NativeUiCopy } from './native-ui-copy'

const PROGRESS_THROTTLE_MS = 80
const RETRYABLE_NETWORK_ERROR_PATTERN =
  /ERR_HTTP2_PROTOCOL_ERROR|HTTP2_PROTOCOL_ERROR|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_TIMED_OUT|ERR_NETWORK_CHANGED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_SOCKET_NOT_CONNECTED|ERR_CONNECTION_ABORTED|ECONNRESET|ETIMEDOUT|EPIPE|ECONNABORTED|UND_ERR_SOCKET|UND_ERR_BODY_TIMEOUT|UND_ERR_CONNECT_TIMEOUT|socket hang up|terminated|network error/i
const HTTP2_PROTOCOL_ERROR_PATTERN = /ERR_HTTP2_PROTOCOL_ERROR|HTTP2_PROTOCOL_ERROR/i
const FATAL_FS_CODES = new Set(['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'EISDIR', 'ENOTDIR'])
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504])
const SWITCH_SOURCE_HTTP_STATUSES = new Set([401, 403, 404, 410])

export type DownloadErrorKind = 'aborted' | 'retryable' | 'switch-source' | 'fatal'

export class DownloadHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

export class DownloadStallError extends Error {}
export class DownloadChecksumMismatchError extends Error {}

export interface PartDownloadMeta {
  version: string
  assetName: string
  expectedSha256: string
  totalBytes: number
  etag?: string
  sourceUrl?: string
}

export function calcPercent(downloadedBytes: number, totalBytes: number): number | null {
  return totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : null
}

export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(rawLine.trim())
    if (!match) continue
    const fileName = path.posix.basename(match[2].trim().replace(/\\/g, '/'))
    if (fileName) map.set(fileName, match[1].toLowerCase())
  }
  return map
}

export function parseContentRange(
  header: string | null
): { start: number; end: number; total: number | null } | null {
  if (!header) return null
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim())
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  const total = match[3] === '*' ? null : Number(match[3])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null
  if (total !== null && (!Number.isSafeInteger(total) || total <= end)) return null
  return { start, end, total }
}

export function isHttp2ProtocolError(error: unknown): boolean {
  return HTTP2_PROTOCOL_ERROR_PATTERN.test(errorMessage(error))
}

export function classifyDownloadError(
  error: unknown,
  outerSignal?: AbortSignal
): DownloadErrorKind {
  if (outerSignal?.aborted) return 'aborted'
  if (error instanceof DownloadStallError) return 'retryable'
  if (error instanceof DownloadChecksumMismatchError) return 'switch-source'
  if (error instanceof DownloadHttpError) {
    if (RETRYABLE_HTTP_STATUSES.has(error.status)) return 'retryable'
    return SWITCH_SOURCE_HTTP_STATUSES.has(error.status) ? 'switch-source' : 'fatal'
  }
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : ''
  if (FATAL_FS_CODES.has(code)) return 'fatal'
  if (
    RETRYABLE_NETWORK_ERROR_PATTERN.test(code) ||
    RETRYABLE_NETWORK_ERROR_PATTERN.test(errorMessage(error))
  ) {
    return 'retryable'
  }
  return 'fatal'
}

export async function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal.aborted) throw new Error('Aborted')
    return
  }
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Aborted'))
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('Aborted'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function computeFileSha256(
  filePath: string
): Promise<{ sha256: string; size: number }> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    let size = 0
    const stream = createReadStream(filePath)
    stream.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      size += buf.byteLength
      hash.update(buf)
    })
    stream.on('error', reject)
    stream.on('end', () => resolve({ sha256: hash.digest('hex').toLowerCase(), size }))
  })
}

async function writeChunkWithBackpressure(stream: WriteStream, chunk: Buffer): Promise<void> {
  if (stream.write(chunk)) return
  await new Promise<void>((resolve, reject) => {
    const onDrain = (): void => {
      stream.off('error', onError)
      resolve()
    }
    const onError = (err: Error): void => {
      stream.off('drain', onDrain)
      reject(err)
    }
    stream.once('drain', onDrain)
    stream.once('error', onError)
  })
}

async function closeWriteStream(stream: WriteStream): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    stream.end((err?: Error | null) => (err ? reject(err) : resolve()))
  )
}

export async function readPartMeta(metaPath: string): Promise<PartDownloadMeta | null> {
  try {
    const r = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown> | null
    if (
      !r ||
      typeof r !== 'object' ||
      typeof r.version !== 'string' ||
      typeof r.assetName !== 'string' ||
      typeof r.expectedSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(r.expectedSha256) ||
      typeof r.totalBytes !== 'number' ||
      !Number.isFinite(r.totalBytes) ||
      r.totalBytes < 0
    ) {
      return null
    }
    return {
      version: r.version,
      assetName: r.assetName,
      expectedSha256: r.expectedSha256,
      totalBytes: r.totalBytes,
      ...(typeof r.etag === 'string' && r.etag.trim() ? { etag: r.etag } : {}),
      ...(typeof r.sourceUrl === 'string' && r.sourceUrl.trim() ? { sourceUrl: r.sourceUrl } : {})
    }
  } catch {
    return null
  }
}

export async function writePartMeta(metaPath: string, meta: PartDownloadMeta): Promise<void> {
  await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
}

export async function removePartFiles(partPath: string, metaPath: string): Promise<void> {
  await Promise.all([
    rm(partPath, { force: true }).catch(() => undefined),
    rm(metaPath, { force: true }).catch(() => undefined)
  ])
}

export async function inspectResumablePart(ctx: {
  partPath: string
  metaPath: string
  version: string
  asset: { name: string; size: number }
  targetSha256: string
}): Promise<{ resumeOffset: number; totalBytes: number; etag?: string; sourceUrl?: string }> {
  const partStat = await stat(ctx.partPath).catch(() => null)
  if (!partStat?.isFile() || partStat.size <= 0) {
    return { resumeOffset: 0, totalBytes: ctx.asset.size }
  }
  const meta = await readPartMeta(ctx.metaPath)
  const matches =
    meta !== null &&
    meta.version === ctx.version &&
    meta.assetName === ctx.asset.name &&
    meta.expectedSha256 === ctx.targetSha256
  if (!matches || (meta.totalBytes > 0 && partStat.size > meta.totalBytes)) {
    await removePartFiles(ctx.partPath, ctx.metaPath)
    return { resumeOffset: 0, totalBytes: ctx.asset.size }
  }
  return {
    resumeOffset: partStat.size,
    totalBytes: meta.totalBytes > 0 ? meta.totalBytes : ctx.asset.size,
    etag: meta.etag,
    sourceUrl: meta.sourceUrl
  }
}

async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  attemptController: AbortController,
  copy: NativeUiCopy
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const { signal } = attemptController
  if (signal.aborted) throw new Error('Aborted')
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error('Aborted'))
        signal.addEventListener('abort', onAbort, { once: true })
        if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
          timer = setTimeout(() => {
            if (onAbort) signal.removeEventListener('abort', onAbort)
            attemptController.abort()
            reject(new DownloadStallError(copy.updateDownloadStreamUnavailable))
          }, idleTimeoutMs)
        }
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

function isTruncatedUnencodedBody(
  response: Response,
  downloadedBytes: number,
  totalBytes: number
): boolean {
  const contentEncoding = response.headers.get('content-encoding')?.trim().toLowerCase()
  const isUnencoded = !contentEncoding || contentEncoding === 'identity'
  return isUnencoded && totalBytes > 0 && downloadedBytes < totalBytes
}

export interface StreamDownloadOptions {
  response: Response
  partPath: string
  append: boolean
  baseOffset: number
  totalBytes: number
  idleTimeoutMs: number
  attemptController: AbortController
  copy: NativeUiCopy
  onProgress: (downloadedBytes: number, totalBytes: number, percent: number | null) => void
}

export async function streamDownloadToPartFile(
  opts: StreamDownloadOptions
): Promise<{ downloadedBytes: number; totalBytes: number }> {
  const {
    response,
    partPath,
    append,
    baseOffset,
    totalBytes,
    idleTimeoutMs,
    attemptController,
    copy,
    onProgress
  } = opts
  if (!response.body) throw new Error(copy.updateDownloadStreamUnavailable)
  const fileStream = createWriteStream(partPath, { flags: append ? 'a' : 'w' })
  let streamError: Error | null = null
  fileStream.on('error', (err) => {
    streamError = err
  })
  const reader = response.body.getReader()
  let downloadedBytes = baseOffset
  let lastEmitAt = 0
  try {
    while (true) {
      if (streamError) throw streamError
      const { done, value } = await readChunkWithIdleTimeout(
        reader,
        idleTimeoutMs,
        attemptController,
        copy
      )
      if (done) break
      if (!value || value.byteLength === 0) continue
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      downloadedBytes += chunk.byteLength
      await writeChunkWithBackpressure(fileStream, chunk)
      const nowMs = Date.now()
      if (nowMs - lastEmitAt >= PROGRESS_THROTTLE_MS) {
        lastEmitAt = nowMs
        onProgress(downloadedBytes, totalBytes, calcPercent(downloadedBytes, totalBytes))
      }
    }
    await closeWriteStream(fileStream)
    if (streamError) throw streamError
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    await closeWriteStream(fileStream).catch(() => fileStream.destroy())
    throw streamError ?? error
  }
  if (isTruncatedUnencodedBody(response, downloadedBytes, totalBytes)) {
    throw new DownloadStallError(copy.updateDownloadStreamUnavailable)
  }
  return { downloadedBytes, totalBytes: totalBytes || downloadedBytes }
}

export async function pruneSiblingVersionDirs(
  updatesDir: string,
  keepVersion: string
): Promise<void> {
  try {
    const entries = await readdir(updatesDir, { withFileTypes: true })
    await Promise.all(
      entries
        .filter((e) => e.isDirectory() && e.name !== keepVersion)
        .map((e) => rm(path.join(updatesDir, e.name), { recursive: true, force: true }))
    )
  } catch {
    // Best-effort cache cleanup never fails the active update.
  }
}

const CHECKSUM_TIMEOUT_MS = 15_000

export async function fetchChecksumFromUrl(opts: {
  fetchImpl: typeof globalThis.fetch
  url: string
  userAgent: string
  assetName: string
  signal: AbortSignal
  copy: NativeUiCopy
  timeoutMs?: number
}): Promise<string> {
  const {
    fetchImpl,
    url,
    userAgent,
    assetName,
    signal,
    copy,
    timeoutMs = CHECKSUM_TIMEOUT_MS
  } = opts
  const timeoutController = new AbortController()
  const onOuterAbort = (): void => timeoutController.abort()
  signal.addEventListener('abort', onOuterAbort, { once: true })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    timeoutController.abort()
  }, timeoutMs)
  try {
    const response = await fetchImpl(url, {
      headers: { 'User-Agent': userAgent },
      credentials: 'omit',
      signal: timeoutController.signal
    })
    if (!response.ok) {
      throw new DownloadHttpError(response.status, copy.updateFetchChecksumFailed(response.status))
    }
    const expected = parseSha256Sums(await response.text()).get(assetName)
    if (!expected) throw new Error(copy.updateChecksumEntryMissing(assetName))
    return expected
  } catch (error) {
    if (timedOut && !signal.aborted) {
      throw new DownloadStallError(copy.updateDownloadStreamUnavailable)
    }
    throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onOuterAbort)
  }
}

export async function fetchChecksumWithRetries(opts: {
  fetchImpl: typeof globalThis.fetch
  fallbackFetchImpl?: typeof globalThis.fetch
  retryDelaysMs: readonly number[]
  url: string
  userAgent: string
  assetName: string
  signal: AbortSignal
  copy: NativeUiCopy
  timeoutMs?: number
}): Promise<string> {
  const {
    fetchImpl,
    fallbackFetchImpl,
    retryDelaysMs,
    url,
    userAgent,
    assetName,
    signal,
    copy,
    timeoutMs
  } = opts
  let attempt = 0
  let useFallback = false
  const maxRetries = retryDelaysMs.length
  while (true) {
    if (signal.aborted) throw new Error('Aborted')
    const activeFetch = useFallback && fallbackFetchImpl ? fallbackFetchImpl : fetchImpl
    try {
      return await fetchChecksumFromUrl({
        fetchImpl: activeFetch,
        url,
        userAgent,
        assetName,
        signal,
        copy,
        timeoutMs
      })
    } catch (error) {
      if (signal.aborted) throw error
      if (classifyDownloadError(error, signal) !== 'retryable' || attempt >= maxRetries) throw error
      if (isHttp2ProtocolError(error) && fallbackFetchImpl) useFallback = true
      await delayWithAbort(retryDelaysMs[attempt++] ?? 0, signal)
    }
  }
}
