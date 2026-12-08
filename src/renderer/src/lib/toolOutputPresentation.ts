import { chatCopy } from '../features/chat/lib/chatCopy'
const SAVED_OUTPUT_MARKER = /\n?\.{3}（完整输出已保存到 .+）\s*$/s

export const INLINE_OUTPUT_PREVIEW_CHARS = 12000
export const PERSISTED_OUTPUT_PREVIEW_CHARS = 1600
export const TOOL_ARGS_PREVIEW_CHARS = 4000

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  const kib = bytes / 1024
  if (kib < 1024) return `${kib.toFixed(kib >= 10 ? 0 : 1)} KB`
  const mib = kib / 1024
  return `${mib.toFixed(mib >= 10 ? 0 : 1)} MB`
}

export function stripSavedOutputMarker(output: string): string {
  return output.replace(SAVED_OUTPUT_MARKER, '').trimEnd()
}

export function sliceUtf16Safe(text: string, limit: number): string {
  if (limit <= 0) return ''
  if (text.length <= limit) return text
  const lastCode = text.charCodeAt(limit - 1)
  const cut = lastCode >= 0xd800 && lastCode <= 0xdbff ? limit - 1 : limit
  return text.slice(0, cut)
}

function truncatePreviewText(text: string, limit: number): string {
  if (text.length <= limit) return text
  return chatCopy.valuePreviewTruncated(sliceUtf16Safe(text, limit))
}

export function outputPreviewText({
  output,
  outputPath,
  outputTruncated
}: {
  output: string
  outputPath?: string
  outputTruncated?: boolean
}): string {
  const cleanOutput = outputTruncated && outputPath ? stripSavedOutputMarker(output) : output
  const limit =
    outputTruncated && outputPath ? PERSISTED_OUTPUT_PREVIEW_CHARS : INLINE_OUTPUT_PREVIEW_CHARS
  return truncatePreviewText(cleanOutput, limit)
}

export function isOutputPreviewTruncated({
  output,
  outputPath,
  outputTruncated
}: {
  output: string
  outputPath?: string
  outputTruncated?: boolean
}): boolean {
  const cleanOutput = outputTruncated && outputPath ? stripSavedOutputMarker(output) : output
  const limit =
    outputTruncated && outputPath ? PERSISTED_OUTPUT_PREVIEW_CHARS : INLINE_OUTPUT_PREVIEW_CHARS
  return cleanOutput.length > limit
}

function isSurrogatePairAt(text: string, index: number, highCode: number): boolean {
  if (highCode < 0xd800 || highCode > 0xdbff || index + 1 >= text.length) return false
  const lowCode = text.charCodeAt(index + 1)
  return lowCode >= 0xdc00 && lowCode <= 0xdfff
}

export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (isSurrogatePairAt(text, i, code)) {
      bytes += 4
      i += 1
    } else {
      bytes += 3
    }
  }
  return bytes
}

export function toolArgsPreviewText(argsJson: string): string {
  return truncatePreviewText(argsJson, TOOL_ARGS_PREVIEW_CHARS)
}

export function isToolArgsPreviewTruncated(argsJson: string): boolean {
  return argsJson.length > TOOL_ARGS_PREVIEW_CHARS
}

export function toolStreamingArgsPreviewText(previewHead: string, receivedBytes?: number): string {
  if (!previewHead) return ''
  const previewBytes = utf8ByteLength(previewHead)
  if (receivedBytes !== undefined && receivedBytes > previewBytes) {
    return chatCopy.valuePreviewTruncated(previewHead)
  }
  return previewHead
}
