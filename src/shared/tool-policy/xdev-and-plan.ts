const XD_MENTION = /xd:\/\//iu
const XD_DEVICE_PATH = /^xd:\/\/([a-zA-Z0-9_.-]{1,128})?$/u
const PATH_FIELDS = ['path', 'file_path'] as const
const PATH_TOOLS = new Set(['read', 'write', 'edit', 'glob', 'grep', 'ast_edit', 'ast_grep'])

// OMP handles these plain-text xd:// devices directly in XdProtocolHandler.write without
// invoking ExtensionToolWrapper (so no nested tool_call is ever emitted for them).
// `xd://propose` is allowed only when plan mode is active; the rest stay gated.
export const XDEV_DIRECT_DEVICES: ReadonlySet<string> = new Set([
  'propose',
  'resolve',
  'reject',
  'report_issue'
])

export type XdevCallClassification =
  /** `read xd://` or `read xd://<tool>`: listing or documentation, never executes a tool. */
  | { readonly kind: 'discovery' }
  /** `write xd://<tool>`: transport for the nested call of `<tool>`. */
  | { readonly kind: 'dispatch'; readonly name: string }
  /** Any other use of the scheme; must be blocked. */
  | { readonly kind: 'refused' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mentionsXdev(input: Record<string, unknown>): boolean {
  const values: unknown[] = [...PATH_FIELDS.map((key) => input[key]), input.cwd]
  if (Array.isArray(input.paths)) values.push(...input.paths)
  return values.some((value) => typeof value === 'string' && XD_MENTION.test(value))
}

/**
 * Classify a tool call that touches the `xd://` scheme. Returns undefined when the call has
 * nothing to do with it, so ordinary filesystem calls keep their existing handling untouched.
 */
export function classifyXdevCall(
  toolName: string,
  input: unknown
): XdevCallClassification | undefined {
  if (!isRecord(input) || !PATH_TOOLS.has(toolName) || !mentionsXdev(input)) return undefined
  const path = input.path
  const match = typeof path === 'string' ? XD_DEVICE_PATH.exec(path) : null
  const keys = Object.keys(input)
  if (toolName === 'read' && match && keys.length === 1) return { kind: 'discovery' }
  if (
    toolName === 'write' &&
    match?.[1] &&
    typeof input.content === 'string' &&
    keys.every((key) => key === 'path' || key === 'content')
  ) {
    return { kind: 'dispatch', name: match[1] }
  }
  return { kind: 'refused' }
}

/** True when a path argument is a canonical `xd://` device URL (never a filesystem location). */
export function isXdevDevicePath(path: string): boolean {
  return XD_DEVICE_PATH.test(path)
}

export function isXdevToolTransportCall(toolName: string, input: unknown): boolean {
  if (toolName !== 'write') return false
  const xdev = classifyXdevCall(toolName, input)
  return xdev?.kind === 'dispatch' && !XDEV_DIRECT_DEVICES.has(xdev.name.toLowerCase())
}

function extractPlanTargetPath(input: unknown): string {
  const path =
    input && typeof input === 'object' && typeof (input as { path?: unknown }).path === 'string'
      ? (input as { path: string }).path
      : ''
  return /^\[([^\]#]+)(?:#[A-Fa-f0-9]{4})?\]$/.exec(path)?.[1] ?? path
}

/** True when a `write` or `edit` targets OMP's virtual plan draft (`local://`) or `xd://propose`. */
export function isPlanDraftWriteAllowed(toolName: string, input: unknown): boolean {
  const targetPath = extractPlanTargetPath(input)
  if (toolName === 'write') {
    return targetPath.startsWith('local://') || targetPath === 'xd://propose'
  }
  return toolName === 'edit' && targetPath.startsWith('local://')
}
