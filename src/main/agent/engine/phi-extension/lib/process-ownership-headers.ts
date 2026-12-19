export const PHI_OWNER_SESSION_ENV = 'PHI_OWNER_SESSION_ID'
export const PHI_OWNER_AGENT_RUN_ENV = 'PHI_OWNER_AGENT_RUN_ID'
export const PHI_OWNER_TOOL_CALL_ENV = 'PHI_OWNER_TOOL_CALL_ID'

const OS_SANDBOX_BODY_RE =
  /^__phi_sb_run\(\) \{[\s\S]*?unset __phi_sb_tmp __phi_sb_cache\n([\s\S]*?)\n__phi_sb_rc=\$\?/
const OS_SANDBOX_BG_BODY_RE =
  /^'?(?:\/usr\/bin\/sandbox-exec|\/usr\/bin\/bwrap|bwrap)'?(?:\s|$)[\s\S]*?\/bin\/bash -c '([\s\S]*?unset __phi_sb_tmp __phi_sb_cache\n([\s\S]*?))'\s*&?$/

export function unwrapOsSandboxBashCommand(command: string): string {
  const match = OS_SANDBOX_BODY_RE.exec(command)
  if (match?.[1]) return match[1].replaceAll("'\\''", "'")
  const bgMatch = OS_SANDBOX_BG_BODY_RE.exec(command.trim())
  if (bgMatch?.[2]) return bgMatch[2].replaceAll("'\\''", "'")
  return command
}

const BASH_TOOL_CALL_ID_RE = /(?:^|\n)export PHI_OWNER_TOOL_CALL_ID='([A-Za-z0-9._:-]{1,128})'/

export function extractBashOwnerToolCallId(command: string): string | undefined {
  const unwrapped = unwrapOsSandboxBashCommand(command)
  const match = BASH_TOOL_CALL_ID_RE.exec(unwrapped)
  return match?.[1]
}

const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const BOUND_BASH_FN_OPEN = /^(__phi_bound_bash_[0-9a-f]{32})\(\) \{ /
const BASH_UNQUOTED_STOP = /[\s;&|<>()`$]/

export function posixShellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

export function powershellQuote(value: string): string {
  return "'" + value.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&') + "'"
}

function scanPosixSingleQuoted(text: string, start: number): number | undefined {
  if (text[start] !== "'") return undefined
  let pos = start + 1
  while (pos < text.length) {
    if (text[pos] === "'") {
      if (text.startsWith("'\\''", pos)) {
        pos += 4
        continue
      }
      return pos + 1
    }
    pos += 1
  }
  return undefined
}

function unquotePosixSingleQuoted(literal: string): string {
  return literal.slice(1, -1).replaceAll("'\\''", "'")
}

function scanDoubleQuotedSingleLine(text: string, start: number): number | undefined {
  if (text[start] !== '"') return undefined
  let pos = start + 1
  while (pos < text.length) {
    const ch = text[pos]
    if (ch === '\r' || ch === '\n') return undefined
    // Never treat double-quoted values containing shell expansion/substitution as inert headers.
    if (ch === '$' || ch === '`') return undefined
    if (ch === '\\') {
      pos += 2
      continue
    }
    if (ch === '"') return pos + 1
    pos += 1
  }
  return undefined
}

function scanPowershellDoubleQuotedSingleLine(text: string, start: number): number | undefined {
  if (text[start] !== '"') return undefined
  let pos = start + 1
  while (pos < text.length) {
    const ch = text[pos]
    if (ch === '\r' || ch === '\n') return undefined
    // PowerShell expands `$...` / `$(...)` inside double quotes and escapes with backtick, not `\`.
    if (ch === '$') return undefined
    if (ch === '`') {
      if (pos + 1 >= text.length) return undefined
      const escaped = text[pos + 1]
      if (escaped === '\r' || escaped === '\n') return undefined
      pos += 2
      continue
    }
    if (ch === '"') {
      if (text[pos + 1] === '"') {
        pos += 2
        continue
      }
      return pos + 1
    }
    pos += 1
  }
  return undefined
}

function scanLineEnd(text: string, start: number, requireNewline = false): number | undefined {
  let pos = start
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos += 1
  if (pos === text.length) return requireNewline ? undefined : pos
  if (text[pos] === '\n') return pos + 1
  if (text[pos] === '\r' && text[pos + 1] === '\n') return pos + 2
  return undefined
}

function scanBashValueToLineEnd(text: string, start: number): number | undefined {
  if (start >= text.length) return undefined
  const ch = text[start]
  if (ch === "'") {
    const end = scanPosixSingleQuoted(text, start)
    return end !== undefined ? scanLineEnd(text, end) : undefined
  }
  if (ch === '"') {
    const end = scanDoubleQuotedSingleLine(text, start)
    return end !== undefined ? scanLineEnd(text, end) : undefined
  }
  let pos = start
  while (pos < text.length && !BASH_UNQUOTED_STOP.test(text[pos]!)) pos += 1
  if (pos === start) return undefined
  return scanLineEnd(text, pos)
}

function matchBashExtraExportLine(
  text: string,
  start: number,
  extraEnvKeys: ReadonlySet<string>
): number | undefined {
  if (!text.startsWith('export ', start)) return undefined
  const eq = text.indexOf('=', start + 7)
  if (eq === -1) return undefined
  const key = text.slice(start + 7, eq)
  if (!SAFE_ENV_KEY.test(key) || !extraEnvKeys.has(key)) return undefined
  const quotedEnd = scanPosixSingleQuoted(text, eq + 1)
  if (quotedEnd === undefined) return undefined
  return scanLineEnd(text, quotedEnd, true)
}

const BASH_OWNER_ASSIGN_PREFIXES = [
  `export ${PHI_OWNER_SESSION_ENV}=`,
  `export ${PHI_OWNER_AGENT_RUN_ENV}=`,
  `export ${PHI_OWNER_TOOL_CALL_ENV}=`,
  `${PHI_OWNER_SESSION_ENV}=`,
  `${PHI_OWNER_AGENT_RUN_ENV}=`,
  `${PHI_OWNER_TOOL_CALL_ENV}=`
] as const

const BASH_OWNER_UNSET_PREFIXES = [
  `unset ${PHI_OWNER_AGENT_RUN_ENV}`,
  `unset ${PHI_OWNER_SESSION_ENV}`,
  `unset ${PHI_OWNER_TOOL_CALL_ENV}`,
  `unset -v ${PHI_OWNER_AGENT_RUN_ENV}`,
  `unset -v ${PHI_OWNER_SESSION_ENV}`,
  `unset -v ${PHI_OWNER_TOOL_CALL_ENV}`
] as const

function matchBashOwnerLine(text: string, start: number): number | undefined {
  for (const prefix of BASH_OWNER_ASSIGN_PREFIXES) {
    if (text.startsWith(prefix, start)) {
      return scanBashValueToLineEnd(text, start + prefix.length)
    }
  }
  for (const prefix of BASH_OWNER_UNSET_PREFIXES) {
    if (text.startsWith(prefix, start)) {
      return scanLineEnd(text, start + prefix.length)
    }
  }
  return undefined
}

function consumeRepeated(
  text: string,
  start: number,
  matcher: (value: string, pos: number) => number | undefined
): number {
  let pos = start
  while (pos < text.length) {
    const next = matcher(text, pos)
    if (next === undefined) break
    pos = next
  }
  return pos
}

const BASH_MANAGED_SHIM_HEADER_RE =
  /^(?:\[ "\$\{PHI_BYPASS_MANAGED_SHIMS:-0\}" = "1" \] \|\| )?case ":\$PATH:" in \*:'(?:[^']|'\\'')*':\*\) ;; \*\) export PATH='(?:[^']|'\\'')*':"\$PATH" ;; esac/
const BASH_CONTAINER_ABSPATH_WRAP_RE =
  /^(?:if \[ -n "\$\{BASH_VERSION:-}" \](?: && \[ -z "\$\{POSIXLY_CORRECT:-}" \])?; then )?for __phi_b in \/usr\/bin\/docker \/usr\/local\/bin\/docker \/opt\/homebrew\/bin\/docker \/usr\/bin\/podman \/usr\/local\/bin\/podman \/opt\/homebrew\/bin\/podman(?: \/usr\/bin\/sbatch \/usr\/local\/bin\/sbatch \/usr\/bin\/qsub \/usr\/local\/bin\/qsub \/usr\/bin\/bsub \/usr\/local\/bin\/bsub)?; do eval "\$__phi_b\(\) \{ \$\{__phi_b##\*\/\} \\"\\\$@\\"; \}"; done; unset __phi_b(?:; fi)?/
const BASH_UNSET_BYPASS_HEADER_RE = /^unset PHI_BYPASS_MANAGED_SHIMS\b/

function matchBashManagedShimLine(text: string, start: number): number | undefined {
  const slice = text.slice(start)
  const unsetMatch = BASH_UNSET_BYPASS_HEADER_RE.exec(slice)
  if (unsetMatch) {
    return scanLineEnd(text, start + unsetMatch[0].length, true)
  }
  const absWrapMatch = BASH_CONTAINER_ABSPATH_WRAP_RE.exec(slice)
  if (absWrapMatch) {
    return scanLineEnd(text, start + absWrapMatch[0].length, true)
  }
  const match = BASH_MANAGED_SHIM_HEADER_RE.exec(slice)
  if (!match) return undefined
  return scanLineEnd(text, start + match[0].length, true)
}

/**
 * Statelessly strips one or more leading Bash Phi ownership header blocks
 * (including any leading managed-shim PATH line and `extraEnvKeys` exports immediately
 * preceding a `PHI_OWNER_*` header). Never strips standalone user exports when no
 * `PHI_OWNER_*` header follows them.
 */
export function stripLeadingBashOwnershipHeaders(
  command: string,
  extraEnvKeys?: ReadonlySet<string>
): string {
  let pos = 0
  while (pos < command.length) {
    const afterShim = consumeRepeated(command, pos, matchBashManagedShimLine)
    const candidate =
      extraEnvKeys && extraEnvKeys.size > 0
        ? consumeRepeated(command, afterShim, (value, offset) =>
            matchBashExtraExportLine(value, offset, extraEnvKeys)
          )
        : afterShim
    const ownerEnd = consumeRepeated(command, candidate, matchBashOwnerLine)
    if (ownerEnd === candidate) break
    pos = ownerEnd
  }
  return pos === 0 ? command : command.slice(pos)
}

function isValidBoundBashPreamble(preamble: string): boolean {
  let pos = 0
  if (preamble.startsWith('local -x ', pos)) {
    pos += 9
    while (pos < preamble.length) {
      const eq = preamble.indexOf('=', pos)
      if (eq === -1) return false
      const name = preamble.slice(pos, eq)
      if (!SAFE_ENV_KEY.test(name)) return false
      const quotedEnd = scanPosixSingleQuoted(preamble, eq + 1)
      if (quotedEnd === undefined) return false
      pos = quotedEnd
      if (preamble.startsWith('; ', pos)) {
        pos += 2
        break
      }
      if (preamble[pos] === ' ') {
        pos += 1
        continue
      }
      return false
    }
  }
  if (preamble.startsWith('local ', pos)) {
    pos += 6
    const semi = preamble.indexOf('; ', pos)
    if (semi === -1) return false
    const names = preamble.slice(pos, semi).split(' ')
    if (names.length === 0 || !names.every((n) => SAFE_ENV_KEY.test(n))) return false
    const expectedUnset = `unset -v ${names.join(' ')}; `
    pos = semi + 2
    if (!preamble.startsWith(expectedUnset, pos)) return false
    pos += expectedUnset.length
  }
  return pos === preamble.length
}

/**
 * Unwraps a Phi-generated `__phi_bound_bash_<32hex>` function wrapper produced by
 * `rewriteBoundBashInput` back to its inner command string. Returns `undefined`
 * unless the entire string matches the exact full wrapper grammar.
 */
export function unwrapBoundBashCommand(command: string): string | undefined {
  const open = BOUND_BASH_FN_OPEN.exec(command)
  if (!open) return undefined
  const fnName = open[1]!
  const bodyStart = open[0].length
  const marker = `unset -f ${fnName}; eval -- `
  const markerIdx = command.indexOf(marker, bodyStart)
  if (markerIdx === -1) return undefined
  if (!isValidBoundBashPreamble(command.slice(bodyStart, markerIdx))) return undefined
  const evalArgStart = markerIdx + marker.length
  const evalArgEnd = scanPosixSingleQuoted(command, evalArgStart)
  if (evalArgEnd === undefined) return undefined
  if (command.slice(evalArgEnd) !== `\n}; ${fnName}`) return undefined
  return unquotePosixSingleQuoted(command.slice(evalArgStart, evalArgEnd))
}

function isPowershellSingleQuote(ch: string | undefined): boolean {
  return ch === "'" || ch === '\u2018' || ch === '\u2019' || ch === '\u201a' || ch === '\u201b'
}

function scanPowershellSingleQuoted(text: string, start: number): number | undefined {
  if (!isPowershellSingleQuote(text[start])) return undefined
  let pos = start + 1
  while (pos < text.length) {
    if (isPowershellSingleQuote(text[pos])) {
      if (isPowershellSingleQuote(text[pos + 1])) {
        pos += 2
        continue
      }
      return pos + 1
    }
    pos += 1
  }
  return undefined
}

function scanPowershellValueToLineEnd(text: string, start: number): number | undefined {
  if (start >= text.length) return undefined
  const ch = text[start]
  if (isPowershellSingleQuote(ch)) {
    const end = scanPowershellSingleQuoted(text, start)
    return end !== undefined ? scanLineEnd(text, end) : undefined
  }
  if (ch === '"') {
    const end = scanPowershellDoubleQuotedSingleLine(text, start)
    return end !== undefined ? scanLineEnd(text, end) : undefined
  }
  let pos = start
  while (pos < text.length && !/[\s;|`<>()&]/.test(text[pos]!)) pos += 1
  if (pos === start) return undefined
  return scanLineEnd(text, pos)
}

function matchPowershellExtraLine(
  text: string,
  start: number,
  lowerExtraKeys: ReadonlySet<string>
): number | undefined {
  if (text.slice(start, start + 5).toLowerCase() !== '$env:') return undefined
  const match = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*/.exec(text.slice(start + 5))
  if (!match) return undefined
  if (!lowerExtraKeys.has(match[1]!.toLowerCase())) return undefined
  const valueStart = start + 5 + match[0].length
  const quotedEnd = scanPowershellSingleQuoted(text, valueStart)
  if (quotedEnd === undefined) return undefined
  return scanLineEnd(text, quotedEnd, true)
}

const PS_OWNER_ASSIGN_RE = /^\$env:(?:PHI_OWNER_SESSION_ID|PHI_OWNER_AGENT_RUN_ID)[ \t]*=[ \t]*/i
const PS_OWNER_REMOVE_RE =
  /^Remove-Item[ \t]+Env:(?:PHI_OWNER_AGENT_RUN_ID|PHI_OWNER_SESSION_ID)(?:[ \t]+-ErrorAction[ \t]+SilentlyContinue)?/i

function matchPowershellOwnerLine(text: string, start: number): number | undefined {
  const slice = text.slice(start)
  const assign = PS_OWNER_ASSIGN_RE.exec(slice)
  if (assign) {
    return scanPowershellValueToLineEnd(text, start + assign[0].length)
  }
  const remove = PS_OWNER_REMOVE_RE.exec(slice)
  if (remove) {
    return scanLineEnd(text, start + remove[0].length)
  }
  return undefined
}

const PS_MANAGED_SHIM_HEADER_RE =
  /^if \((?:\$env:PHI_BYPASS_MANAGED_SHIMS -ne '1' -and )?-not \(\(\$env:PATH -split ';'\) -contains '(?:[^']|'')*'\)\) \{ \$env:PATH = '(?:[^']|'')*' \+ \$env:PATH \}/i
const PS_REMOVE_BYPASS_HEADER_RE =
  /^Remove-Item[ \t]+Env:PHI_BYPASS_MANAGED_SHIMS(?:[ \t]+-ErrorAction[ \t]+SilentlyContinue)?/i

function matchPowershellManagedShimLine(text: string, start: number): number | undefined {
  const slice = text.slice(start)
  const removeMatch = PS_REMOVE_BYPASS_HEADER_RE.exec(slice)
  if (removeMatch) {
    return scanLineEnd(text, start + removeMatch[0].length, true)
  }
  const match = PS_MANAGED_SHIM_HEADER_RE.exec(slice)
  if (!match) return undefined
  return scanLineEnd(text, start + match[0].length, true)
}

/**
 * Statelessly strips one or more leading PowerShell Phi ownership header blocks
 * (case-insensitive for PowerShell variable/cmdlet names).
 */
export function stripLeadingPowershellOwnershipHeaders(
  command: string,
  extraEnvKeys?: ReadonlySet<string>
): string {
  const lowerExtraKeys =
    extraEnvKeys && extraEnvKeys.size > 0
      ? new Set([...extraEnvKeys].map((key) => key.toLowerCase()))
      : undefined
  let pos = 0
  while (pos < command.length) {
    const afterShim = consumeRepeated(command, pos, matchPowershellManagedShimLine)
    const candidate = lowerExtraKeys
      ? consumeRepeated(command, afterShim, (value, offset) =>
          matchPowershellExtraLine(value, offset, lowerExtraKeys)
        )
      : afterShim
    const ownerEnd = consumeRepeated(command, candidate, matchPowershellOwnerLine)
    if (ownerEnd === candidate) break
    pos = ownerEnd
  }
  return pos === 0 ? command : command.slice(pos)
}

const PY_OWNER_IMPORT_LINE = /^import[ \t]+os[ \t]+as[ \t]+__phi_owner_os[ \t]*(?:\r?\n)/
const PY_OWNER_SET_LINE =
  /^__phi_owner_os\.environ\[(?:"(?:PHI_OWNER_SESSION_ID|PHI_OWNER_AGENT_RUN_ID)"|'(?:PHI_OWNER_SESSION_ID|PHI_OWNER_AGENT_RUN_ID)')\][ \t]*=[ \t]*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')[ \t]*(?:\r?\n|$)/
const PY_OWNER_POP_LINE =
  /^__phi_owner_os\.environ\.pop\((?:"(?:PHI_OWNER_SESSION_ID|PHI_OWNER_AGENT_RUN_ID)"|'(?:PHI_OWNER_SESSION_ID|PHI_OWNER_AGENT_RUN_ID)'),[ \t]*None\)[ \t]*(?:\r?\n|$)/

/**
 * Statelessly strips one or more Phi Python ownership header blocks starting at `offset`.
 */
export function stripPythonOwnershipHeadersAt(code: string, offset: number): string {
  let pos = offset
  while (pos < code.length) {
    const imp = PY_OWNER_IMPORT_LINE.exec(code.slice(pos))
    if (!imp) break
    let next = pos + imp[0].length
    let matchedStmt = false
    while (next < code.length) {
      const rest = code.slice(next)
      const stmt = PY_OWNER_SET_LINE.exec(rest) ?? PY_OWNER_POP_LINE.exec(rest)
      if (!stmt) break
      next += stmt[0].length
      matchedStmt = true
    }
    if (!matchedStmt) break
    pos = next
  }
  return pos === offset ? code : code.slice(0, offset) + code.slice(pos)
}

const JS_OWNER_STMT_RE =
  /^(?:process\.env\.(?:PHI_OWNER_SESSION_ID|PHI_OWNER_AGENT_RUN_ID)[ \t]*=[ \t]*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')|delete[ \t]+process\.env\.(?:PHI_OWNER_SESSION_ID|PHI_OWNER_AGENT_RUN_ID))[ \t]*;[ \t]*/
const JS_OWNER_LINE_OPEN =
  /^if[ \t]*\([ \t]*typeof[ \t]+process[ \t]*!==[ \t]*(?:'undefined'|"undefined")[ \t]*&&[ \t]*process\.env[ \t]*\)[ \t]*\{[ \t]*/

function matchJsOwnerHeaderLine(code: string, start: number): number | undefined {
  const open = JS_OWNER_LINE_OPEN.exec(code.slice(start))
  if (!open) return undefined
  let pos = start + open[0].length
  let matchedStmt = false
  while (pos < code.length) {
    const stmt = JS_OWNER_STMT_RE.exec(code.slice(pos))
    if (!stmt) break
    pos += stmt[0].length
    matchedStmt = true
  }
  if (!matchedStmt || code[pos] !== '}') return undefined
  return scanLineEnd(code, pos + 1)
}

/**
 * Statelessly strips one or more Phi JS/TS ownership header lines starting at `offset`.
 */
export function stripJsOwnershipHeadersAt(code: string, offset: number): string {
  let pos = offset
  while (pos < code.length) {
    const next = matchJsOwnerHeaderLine(code, pos)
    if (next === undefined) break
    pos = next
  }
  return pos === offset ? code : code.slice(0, offset) + code.slice(pos)
}
