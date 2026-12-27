/**
 * Pure, zero-allocation UTF-8 byte length and O(log(maxBytes)) byte-bounded
 * prefix scanner.
 *
 * Matches `new TextEncoder().encode(text)` byte counts 100% across ASCII,
 * BMP/CJK, valid Astral UTF-16 surrogate pairs (4 bytes), and lone high/low
 * surrogates (3 bytes via U+FFFD replacement) without allocating per-call
 * Uint8Arrays.
 */

type GlobalWithOptionalBuffer = {
  readonly Buffer?: {
    byteLength(value: string, encoding: 'utf8'): number
  }
}

const NATIVE_BUFFER = (globalThis as unknown as GlobalWithOptionalBuffer).Buffer
const SHARED_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null
const ENCODE_INTO_SCRATCH =
  SHARED_ENCODER && typeof SHARED_ENCODER.encodeInto === 'function' ? new Uint8Array(8192) : null

function isValidSurrogatePairAt(text: string, index: number, firstCode: number): boolean {
  if (firstCode < 0xd800 || firstCode > 0xdbff || index + 1 >= text.length) {
    return false
  }
  const secondCode = text.charCodeAt(index + 1)
  return secondCode >= 0xdc00 && secondCode <= 0xdfff
}

function utf8ByteLengthRangeJs(text: string, start: number, end: number): number {
  let bytes = 0
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < end &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4
      i += 1
    } else {
      bytes += 3
    }
  }
  return bytes
}

function utf8ByteLengthEncodeInto(text: string): number {
  const encoder = SHARED_ENCODER!
  const scratch = ENCODE_INTO_SCRATCH!
  // Max 3 bytes per UTF-16 code unit -> 2730 code units safely fit in 8192 bytes without splitting unless trailing high surrogate
  const maxChunkUnits = 2700
  let pos = 0
  let total = 0
  const len = text.length
  while (pos < len) {
    let nextEnd = Math.min(len, pos + maxChunkUnits)
    if (nextEnd < len && isValidSurrogatePairAt(text, nextEnd - 1, text.charCodeAt(nextEnd - 1))) {
      nextEnd -= 1
    }
    const stats = encoder.encodeInto(text.slice(pos, nextEnd), scratch)
    total += stats.written
    pos = nextEnd
  }
  return total
}

export function utf8ByteLength(text: string): number {
  const len = text.length
  if (len === 0) return 0
  if (len < 64) {
    return utf8ByteLengthRangeJs(text, 0, len)
  }
  if (NATIVE_BUFFER) {
    return NATIVE_BUFFER.byteLength(text, 'utf8')
  }
  if (ENCODE_INTO_SCRATCH && len >= 128) {
    return utf8ByteLengthEncodeInto(text)
  }
  return utf8ByteLengthRangeJs(text, 0, len)
}

export function utf8SelectionBoundary(
  value: string,
  maxBytes: number
): {
  byteLength: number
  includedCharacters: number
  truncated: boolean
} {
  const len = value.length
  if (len === 0) {
    return { byteLength: 0, includedCharacters: 0, truncated: maxBytes < 0 }
  }

  const byteLength = utf8ByteLength(value)
  if (byteLength <= maxBytes) {
    return { byteLength, includedCharacters: len, truncated: false }
  }
  if (maxBytes <= 0) {
    return { byteLength, includedCharacters: 0, truncated: true }
  }

  // Safe O(log(maxBytes)) lower-bound jumps: every UTF-16 code unit encodes to at most
  // 3 UTF-8 bytes (ASCII=1, 2-byte=2, BMP/lone-surrogate=3, valid surrogate pair=4/2=2 per unit).
  // So advancing by floor(remainingBytes / 3) code units (adjusted not to split a surrogate pair)
  // can NEVER exceed `maxBytes`.
  let pos = 0
  let usedBytes = 0
  while (maxBytes - usedBytes >= 96 && pos < len) {
    let stepUnits = Math.min(len - pos, Math.floor((maxBytes - usedBytes) / 3))
    if (stepUnits <= 1) break
    const boundaryIdx = pos + stepUnits - 1
    if (
      boundaryIdx + 1 < len &&
      isValidSurrogatePairAt(value, boundaryIdx, value.charCodeAt(boundaryIdx))
    ) {
      stepUnits -= 1
      if (stepUnits <= 0) break
    }
    usedBytes += utf8ByteLength(value.slice(pos, pos + stepUnits))
    pos += stepUnits
  }

  // Finish the final <96 bytes with exact code-point / surrogate-pair precision.
  while (pos < len) {
    const code = value.charCodeAt(pos)
    let stepBytes: number
    let stepUnits = 1
    if (code <= 0x7f) {
      stepBytes = 1
    } else if (code <= 0x7ff) {
      stepBytes = 2
    } else if (isValidSurrogatePairAt(value, pos, code)) {
      stepBytes = 4
      stepUnits = 2
    } else {
      stepBytes = 3
    }
    if (usedBytes + stepBytes > maxBytes) {
      break
    }
    usedBytes += stepBytes
    pos += stepUnits
  }

  return {
    byteLength,
    includedCharacters: pos,
    truncated: true
  }
}
