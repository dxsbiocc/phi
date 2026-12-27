import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

const FIRST_USER_MESSAGE_CHUNK_BYTES = 8192
const MAX_FIRST_USER_MESSAGE_SCAN_BYTES = 64 * 1024
const MAX_CACHED_FIRST_USER_MESSAGES = 512
const firstUserMessageCache = new Map<
  string,
  { ino: number; mtimeMs: number; size: number; content: string | undefined }
>()

function extractUserMessageContentFromLine(line: string): string | undefined {
  const trimmed = line.trim()
  if (!trimmed || !trimmed.includes('user_message')) return undefined
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown; content?: unknown }
    return parsed.type === 'user_message' && typeof parsed.content === 'string'
      ? parsed.content
      : undefined
  } catch {
    return undefined
  }
}

function findUserMessageInLines(lines: string[]): string | undefined {
  for (const line of lines) {
    const content = extractUserMessageContentFromLine(line)
    if (content !== undefined) return content
  }
  return undefined
}

function rememberFirstUserMessage(
  messagesPath: string,
  entry: { ino: number; mtimeMs: number; size: number; content: string | undefined }
): string | undefined {
  firstUserMessageCache.delete(messagesPath)
  firstUserMessageCache.set(messagesPath, entry)
  if (firstUserMessageCache.size > MAX_CACHED_FIRST_USER_MESSAGES) {
    const oldest = firstUserMessageCache.keys().next().value
    if (oldest !== undefined) firstUserMessageCache.delete(oldest)
  }
  return entry.content
}

export function readFirstUserMessageContent(messagesPath: string): string | undefined {
  let fd: number
  try {
    fd = openSync(messagesPath, 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      firstUserMessageCache.delete(messagesPath)
      return undefined
    }
    throw error
  }
  try {
    const st = fstatSync(fd)
    const cached = firstUserMessageCache.get(messagesPath)
    if (
      cached &&
      cached.ino === st.ino &&
      cached.mtimeMs === st.mtimeMs &&
      cached.size === st.size
    ) {
      return cached.content
    }
    const buffer = Buffer.allocUnsafe(FIRST_USER_MESSAGE_CHUNK_BYTES)
    const decoder = new StringDecoder('utf8')
    let remainder = ''
    let scannedBytes = 0
    while (scannedBytes < MAX_FIRST_USER_MESSAGE_SCAN_BYTES) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      scannedBytes += bytesRead
      remainder += decoder.write(buffer.subarray(0, bytesRead))
      const lines = remainder.split('\n')
      remainder = lines.pop() ?? ''
      const content = findUserMessageInLines(lines)
      if (content !== undefined) {
        return rememberFirstUserMessage(messagesPath, {
          ino: st.ino,
          mtimeMs: st.mtimeMs,
          size: st.size,
          content
        })
      }
    }
    const tail = `${remainder}${decoder.end()}`
    const content = extractUserMessageContentFromLine(tail)
    return rememberFirstUserMessage(messagesPath, {
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      size: st.size,
      content
    })
  } finally {
    closeSync(fd)
  }
}
