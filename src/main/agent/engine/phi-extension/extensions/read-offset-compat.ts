import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import { isRecord } from '../lib/common'

// Mirrors OMP's inline read selector grammar (`@oh-my-pi/pi-tui/src/tools/read.ts`
// and `line-ranges.ts`): `:N`, `:N-M`, `:N-`, `:N+K`, `:N..M`, `:-N`, comma lists,
// `:raw`, `:conflicts`, `:img`, plus compound `:raw:<range>` / `:<range>:raw`.
const LINE_RANGE_CHUNK = String.raw`L?\d+(?:(?:\.\.|[-+])L?\d*)?`
const RANGE_LIST = `${LINE_RANGE_CHUNK}(?:,${LINE_RANGE_CHUNK})*`
const READ_SELECTOR_CHUNK_RE = new RegExp(`^(?:${RANGE_LIST}|-\\d+|raw|conflicts|img)$`, 'i')

function parsePositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

function hasExistingReadSelector(rawPath: string): boolean {
  // Ignore leading colon (`:10`) and URL schemes (`scheme://`).
  // Windows drive letters (`C:\foo.ts`) also fail READ_SELECTOR_CHUNK_RE on the path suffix.
  const schemeSep = rawPath.indexOf('://')
  const minColonIndex = schemeSep >= 0 ? schemeSep + 3 : 0
  const colonIndex = rawPath.lastIndexOf(':')
  if (colonIndex <= minColonIndex) return false
  const suffix = rawPath.slice(colonIndex + 1)
  return READ_SELECTOR_CHUNK_RE.test(suffix)
}

function hasExplicitSel(input: Record<string, unknown>): boolean {
  return typeof input.sel === 'string' && input.sel.trim().length > 0
}

function isPlainSingleReadTarget(rawPath: string): boolean {
  return (
    rawPath.length > 0 &&
    !rawPath.includes('?') &&
    !rawPath.includes(';') &&
    !/[\r\n]/.test(rawPath) &&
    !hasExistingReadSelector(rawPath)
  )
}

function parseOffsetLimitSelector(input: Record<string, unknown>): string | undefined {
  const hasOffset = input.offset !== undefined
  const hasLimit = input.limit !== undefined
  if (!hasOffset && !hasLimit) return undefined

  const offset = hasOffset ? parsePositiveInt(input.offset) : undefined
  if (hasOffset && offset === undefined) return undefined
  const limit = hasLimit ? parsePositiveInt(input.limit) : undefined
  if (hasLimit && limit === undefined) return undefined

  const startLine = offset ?? 1
  return limit !== undefined ? `${startLine}-${startLine + limit - 1}` : `${startLine}-`
}

/**
 * Rewrites legacy `{ path, offset, limit }` arguments on OMP's `read` tool into
 * OMP's native inline `path:<start>-<end>` / `path:<start>-` selector format.
 *
 * OMP's `read` schema only declares `path` (with selectors inline), while ArkType
 * preserves unknown root keys during validation, so `{ path, offset, limit }`
 * silently reads from line 1 unless rewritten before execution.
 */
export function rewriteReadOffsetInput(input: unknown): Record<string, unknown> | undefined {
  if (!isRecord(input) || typeof input.path !== 'string') return undefined
  const rawPath = input.path.trim()
  if (hasExplicitSel(input) || !isPlainSingleReadTarget(rawPath)) return undefined

  const selector = parseOffsetLimitSelector(input)
  if (!selector) return undefined

  const rest: Record<string, unknown> = { ...input }
  delete rest.offset
  delete rest.limit
  return { ...rest, path: `${rawPath}:${selector}` }
}

/**
 * Compatibility extension that translates legacy `read({ path, offset, limit })`
 * calls into OMP's native inline selector syntax before execution.
 */
export function createReadOffsetCompatExtension(): ExtensionFactory {
  return (pi) => {
    pi.on('tool_call', (event) => {
      if (event.toolName !== 'read') return undefined
      const rewritten = rewriteReadOffsetInput(event.input)
      return rewritten ? { input: rewritten } : undefined
    })
  }
}
