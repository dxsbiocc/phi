import { isRecord } from './common'

export type ToolPreflightKind =
  | 'ssh_display_uri'
  | 'xdev_edit_disallowed'
  | 'xdev_invalid_json'
  | 'empty_execution_payload'
  | 'noop_edit'

export interface ToolPreflightResult {
  kind: ToolPreflightKind
  reason: string
}

const FILE_PATH_TOOLS = new Set(['read', 'write', 'edit', 'multi_edit', 'glob', 'grep'])
const EDIT_TOOLS = new Set(['edit', 'multi_edit'])
const SHELL_TOOLS = new Set(['bash', 'powershell'])

const FILE_PATH_KEYS = ['path', 'file_path', 'filePath', 'directory', 'cwd'] as const
const TARGET_PATH_KEYS = ['path', 'file_path', 'filePath'] as const

/**
 * Built-in OMP `xd://` devices that accept plain text rather than a JSON args object
 * (verified against `@oh-my-pi/pi-coding-agent` `XdProtocolHandler` / `resolve.d.ts` /
 * `report-tool-issue.d.ts`).
 */
const PLAIN_TEXT_XDEV_DEVICES = new Set(['propose', 'resolve', 'reject', 'report_issue'])

const SSH_URI_PREFIX_RE = /^ssh:\/\//iu
const XD_URI_PREFIX_RE = /^\[?xd:\/\//iu
const XD_CANONICAL_DEVICE_RE = /^xd:\/\/([a-zA-Z0-9_.-]+)$/iu
const XD_HELP_CONTENT_RE = /^\s*(?:\?|help)?\s*$/iu

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function firstStringField(
  record: Record<string, unknown>,
  keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return undefined
}

function collectStringValues(
  record: Record<string, unknown>,
  keys: readonly string[],
  out: string[]
): void {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') out.push(value)
  }
}

function collectEditEntryPaths(input: Record<string, unknown>, out: string[]): void {
  if (!Array.isArray(input.edits)) return
  for (const entry of input.edits) {
    if (isRecord(entry)) collectStringValues(entry, TARGET_PATH_KEYS, out)
  }
}

function collectFileToolPaths(toolName: string, input: Record<string, unknown>): string[] {
  const paths: string[] = []
  collectStringValues(input, FILE_PATH_KEYS, paths)
  if (Array.isArray(input.paths)) {
    for (const item of input.paths) {
      if (typeof item === 'string') paths.push(item)
    }
  }
  if (EDIT_TOOLS.has(toolName)) collectEditEntryPaths(input, paths)
  return paths
}

function checkSshDisplayUri(
  toolName: string,
  input: Record<string, unknown>
): ToolPreflightResult | undefined {
  if (!FILE_PATH_TOOLS.has(toolName)) return undefined
  const paths = collectFileToolPaths(toolName, input)
  if (!paths.some((value) => SSH_URI_PREFIX_RE.test(value.trim()))) return undefined
  return {
    kind: 'ssh_display_uri',
    reason:
      `Preflight blocked \`${toolName}\`: \`ssh://\` labels are display-only metadata, not tool paths. ` +
      'Pass a project-relative or workspace file path instead.'
  }
}

function checkXdevEditDisallowed(
  toolName: string,
  input: Record<string, unknown>
): ToolPreflightResult | undefined {
  if (!EDIT_TOOLS.has(toolName)) return undefined
  const paths: string[] = []
  collectStringValues(input, TARGET_PATH_KEYS, paths)
  collectEditEntryPaths(input, paths)
  if (!paths.some((value) => XD_URI_PREFIX_RE.test(value.trim()))) return undefined
  return {
    kind: 'xdev_edit_disallowed',
    reason:
      `Preflight blocked \`${toolName}\`: \`${toolName}\` cannot invoke \`xd://\` virtual devices. ` +
      'Use `read` on `xd://<name>` for docs or `write` to `xd://<name>` with JSON arguments in `content`.'
  }
}

function isValidJsonObjectString(text: string): boolean {
  try {
    return isRecord(JSON.parse(text))
  } catch {
    return false
  }
}

function checkXdevWriteJson(
  toolName: string,
  input: Record<string, unknown>
): ToolPreflightResult | undefined {
  if (toolName !== 'write') return undefined
  const rawPath = firstStringField(input, TARGET_PATH_KEYS)
  if (!rawPath) return undefined
  const match = XD_CANONICAL_DEVICE_RE.exec(rawPath.trim())
  if (!match) return undefined
  const device = match[1]
  if (PLAIN_TEXT_XDEV_DEVICES.has(device.toLowerCase())) return undefined

  const content = input.content
  if (content === undefined) return undefined
  if (typeof content !== 'string') {
    return {
      kind: 'xdev_invalid_json',
      reason:
        `Preflight blocked \`write\` to \`xd://${device}\`: \`content\` must be a JSON-encoded object string ` +
        '(e.g. `{"key":"value"}`), or `?` for docs.'
    }
  }
  if (XD_HELP_CONTENT_RE.test(content)) return undefined
  if (isValidJsonObjectString(content)) return undefined
  return {
    kind: 'xdev_invalid_json',
    reason:
      `Preflight blocked \`write\` to \`xd://${device}\`: \`content\` must be a valid raw JSON object string ` +
      '(no Markdown code fences), or `?` for docs.'
  }
}

function checkEmptyExecutionPayload(
  toolName: string,
  input: unknown
): ToolPreflightResult | undefined {
  if (SHELL_TOOLS.has(toolName)) {
    const command = isRecord(input) ? nonEmptyString(input.command) : undefined
    if (command) return undefined
    return {
      kind: 'empty_execution_payload',
      reason:
        `Preflight blocked \`${toolName}\`: \`command\` is missing or empty. ` +
        'Provide a non-empty shell command string.'
    }
  }
  if (toolName === 'eval') {
    if (isRecord(input) && input.reset === true) return undefined
    const payload = isRecord(input)
      ? (nonEmptyString(input.code) ?? nonEmptyString(input.source))
      : undefined
    if (payload) return undefined
    return {
      kind: 'empty_execution_payload',
      reason:
        'Preflight blocked `eval`: `code` is missing or empty. Provide non-empty code in `code`.'
    }
  }
  return undefined
}

function isIdenticalEditPair(record: Record<string, unknown>): boolean {
  if (
    typeof record.oldText === 'string' &&
    typeof record.newText === 'string' &&
    record.oldText === record.newText
  ) {
    return true
  }
  return (
    typeof record.old_string === 'string' &&
    typeof record.new_string === 'string' &&
    record.old_string === record.new_string
  )
}

function checkNoOpEdit(
  toolName: string,
  input: Record<string, unknown>
): ToolPreflightResult | undefined {
  if (!EDIT_TOOLS.has(toolName)) return undefined
  const hasTopLevelNoOp = isIdenticalEditPair(input)
  const hasBatchNoOp =
    Array.isArray(input.edits) &&
    input.edits.some((entry) => isRecord(entry) && isIdenticalEditPair(entry))
  if (!hasTopLevelNoOp && !hasBatchNoOp) return undefined
  return {
    kind: 'noop_edit',
    reason:
      `Preflight blocked \`${toolName}\`: replacement text is identical to the existing text (no-op edit). ` +
      'Provide a distinct replacement or skip the edit.'
  }
}

/**
 * Deterministic, zero-false-positive pre-tool argument hygiene check.
 * Returns a structured block decision before wasted tool execution/retries.
 */
export function inspectToolPreflight(
  toolName: string,
  input: unknown
): ToolPreflightResult | undefined {
  const emptyPayload = checkEmptyExecutionPayload(toolName, input)
  if (emptyPayload) return emptyPayload
  if (!isRecord(input)) return undefined
  return (
    checkSshDisplayUri(toolName, input) ??
    checkXdevEditDisallowed(toolName, input) ??
    checkXdevWriteJson(toolName, input) ??
    checkNoOpEdit(toolName, input)
  )
}

export function toolPreflightReason(toolName: string, input: unknown): string | undefined {
  return inspectToolPreflight(toolName, input)?.reason
}
