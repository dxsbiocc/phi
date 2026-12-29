import { isRecord } from './common'

export type ToolPreflightKind =
  | 'ssh_display_uri'
  | 'cap_detail_ref_uri'
  | 'xdev_edit_disallowed'
  | 'xdev_invalid_json'
  | 'empty_execution_payload'
  | 'noop_edit'
  | 'invalid_file_path'
  | 'empty_edits_batch'
  | 'interactive_shell_command'

export interface ToolPreflightResult {
  kind: ToolPreflightKind
  reason: string
}

type Dict = Record<string, unknown>
type CheckResult = ToolPreflightResult | undefined

const wordSet = (words: string): ReadonlySet<string> => new Set(words.split(' '))
const FILE_PATH_TOOLS = wordSet('read write edit multi_edit glob grep')
const TARGET_FILE_TOOLS = wordSet('read write edit multi_edit')
const EDIT_TOOLS = wordSet('edit multi_edit')
const SHELL_TOOLS = wordSet('bash powershell')
const FILE_PATH_KEYS = ['path', 'file_path', 'filePath', 'directory', 'cwd'] as const
const TARGET_PATH_KEYS = ['path', 'file_path', 'filePath'] as const
/** Built-in OMP `xd://` devices accepting plain text rather than a JSON args object. */
const PLAIN_TEXT_XDEV_DEVICES = wordSet('propose resolve reject report_issue')

const SSH_URI_PREFIX_RE = /^ssh:\/\//iu
const CAP_DETAIL_REF_URI_RE = /^cap:[A-Za-z0-9._-]+:(?:wrapper|plugin|skill|mcp):/iu
const XD_URI_PREFIX_RE = /^\[?xd:\/\//iu
const XD_CANONICAL_DEVICE_RE = /^xd:\/\/([a-zA-Z0-9_.-]+)$/iu
const XD_HELP_CONTENT_RE = /^\s*(?:\?|help)?\s*$/iu
const ENV_ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su
const SHELL_OP_RE = /&&|\|\||;;|\|&|\||;|&>>|&>|&|<<<|<<-|<<|<&|<>|<|>>|>\||>&|>/uy
const POSIX_PLAIN_RE = /[^ \t\r\n'"\\`$|&;<>#]+/uy
const PS_PLAIN_RE = /[^ \t\r\n'"`$|&;<>#@]+/uy
const POSIX_SQ_RE = /'[^']*(?:'|$)/uy
const PS_SQ_RE = /'(?:''|[^'])*(?:'|$)/uy
const POSIX_DQ_RE = /"(?:\\[\s\S]|[^"\\])*(?:"|$)/uy
const PS_DQ_RE = /"(?:`[\s\S]|""|[^"`])*(?:"|$)/uy
const POSIX_ESC_RE = /\\(?:\r?\n|[\s\S])?/uy
const PS_ESC_RE = /`(?:\r?\n|[\s\S])?/uy
const PS_HERESTRING_RE = /@(['"])\r?\n[\s\S]*?(?:\r?\n\1@(?=\r?\n|$)|$)/uy
const BACKTICK_RE = /`(?:\\[\s\S]|[^`\\])*(?:`|$)/uy
const TOP_NON_INTERACTIVE_RE = /^-(?:v|h|V|-version|-help|l\d*|[a-zA-Z]*b[a-zA-Z0-9]*)$/u
const MAN_INLINE_PAGER_RE = /^(?:-P(.+)|--pager=(.+))$/u

const CONTROL_SEP_OPS = wordSet('&& || ;; ; &')
const INTERACTIVE_EDITORS = wordSet('vim vi nvim nano pico joe micro')
const INTERACTIVE_MONITORS = wordSet('htop btop cfdisk watch')
const INTERACTIVE_PAGERS = wordSet('less more')
const INTERACTIVE_REPLS = wordSet('python python3 node irb R sqlite3 psql mysql')
const INTERACTIVE_PAGER_BINS = wordSet('less more most pg')
const SHELL_PREFIX_KEYWORDS = wordSet('then do else ! nohup')
const COMMON_INFO_FLAGS = wordSet('--version --help -h -V')
const VIM_BATCH_FLAGS = wordSet('--headless -e -es -E -Es')
const EMACS_BATCH_FLAGS = wordSet('--version --help -h -V --batch -batch --script')
const FDISK_BATCH_FLAGS = wordSet('--version --help -h -V -l --list -s --getsz -v -x -F')
const MAN_NON_PAGING_FLAGS = wordSet(
  '--version --help -h -V -f --whatis -k --apropos -w -W --where --path --location --location-cat -t --troff --catman'
)
const WRAPPER_FLAGS: Record<string, { arg: ReadonlySet<string>; info: ReadonlySet<string> }> = {
  exec: { arg: wordSet('-a'), info: new Set() },
  env: {
    arg: wordSet('-u -C -S --unset --chdir --split-string'),
    info: wordSet('--version --help')
  },
  sudo: {
    arg: wordSet(
      '-u -g -C -D -p -r -t -T -h -U --user --group --chdir --prompt --role --type --command-timeout --host --other-user'
    ),
    info: wordSet('-l -v -V -h --list --validate --version --help')
  }
}

interface Seg {
  tokens: string[]
  inPipe: boolean
  outPipe: boolean
  inRedir: boolean
  outRedir: boolean
}

interface ParseState {
  ps: boolean
  segments: Seg[]
  cur: Seg
  heredocs: Array<{ delim: string; stripTabs: boolean }>
  buf: string
  inToken: boolean
  redir: 'none' | 'target' | 'heredoc' | 'heredoc_strip'
}

interface InteractiveCtx {
  cmd: string
  args: readonly string[]
  env: ReadonlyMap<string, string>
  seg: Seg
  shellInRedir: boolean
}

const block = (kind: ToolPreflightKind, tool: string, detail: string): ToolPreflightResult => ({
  kind,
  reason: `Preflight blocked \`${tool}\`: ${detail}`
})
const nonEmpty = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v : undefined
const eqStr = (a: unknown, b: unknown): boolean => typeof a === 'string' && a === b
const optionArgs = (args: readonly string[]): readonly string[] =>
  args.includes('--') ? args.slice(0, args.indexOf('--')) : args
const hasAnyFlag = (args: readonly string[], flags: ReadonlySet<string>): boolean =>
  optionArgs(args).some((arg) => flags.has(arg))

function collectPaths(toolName: string, input: Dict, includeSearch: boolean): string[] {
  const paths: string[] = []
  const pushKeys = (rec: Dict, keys: readonly string[]): void => {
    for (const key of keys) if (typeof rec[key] === 'string') paths.push(rec[key])
  }
  pushKeys(input, includeSearch ? FILE_PATH_KEYS : TARGET_PATH_KEYS)
  if (includeSearch && Array.isArray(input.paths)) {
    for (const item of input.paths) if (typeof item === 'string') paths.push(item)
  }
  if (EDIT_TOOLS.has(toolName) && Array.isArray(input.edits)) {
    for (const entry of input.edits) if (isRecord(entry)) pushKeys(entry, TARGET_PATH_KEYS)
  }
  return paths
}

function checkPathAndUriRules(toolName: string, input: Dict): CheckResult {
  const targetPaths = TARGET_FILE_TOOLS.has(toolName) ? collectPaths(toolName, input, false) : []
  for (const value of targetPaths) {
    if (value.includes('\0') || value.trim().length === 0) {
      const msg = value.includes('\0')
        ? 'target file path contains an invalid NUL byte. Provide a valid workspace file path.'
        : 'target file path is empty or whitespace-only. Provide a non-empty file path.'
      return block('invalid_file_path', toolName, msg)
    }
  }
  const allPaths = FILE_PATH_TOOLS.has(toolName) ? collectPaths(toolName, input, true) : []
  const capRefPath = allPaths.map((v) => v.trim()).find((v) => CAP_DETAIL_REF_URI_RE.test(v))
  if (capRefPath) {
    const msg = `\`${capRefPath}\` is a \`capability_search\` detail reference, not a filesystem path. Call \`capability_search({ detail: "${capRefPath}" })\` to view its contract, or delegate installed wrappers directly to \`Wrapper\`.`
    return block('cap_detail_ref_uri', toolName, msg)
  }
  if (allPaths.some((v) => SSH_URI_PREFIX_RE.test(v.trim()))) {
    const msg =
      '`ssh://` labels are display-only metadata, not tool paths. Pass a project-relative or workspace file path instead.'
    return block('ssh_display_uri', toolName, msg)
  }
  if (EDIT_TOOLS.has(toolName) && targetPaths.some((v) => XD_URI_PREFIX_RE.test(v.trim()))) {
    const msg = `\`${toolName}\` cannot invoke \`xd://\` virtual devices. Use \`read\` on \`xd://<name>\` for docs or \`write\` to \`xd://<name>\` with JSON arguments in \`content\`.`
    return block('xdev_edit_disallowed', toolName, msg)
  }
  return undefined
}

function isValidJsonObject(text: string): boolean {
  try {
    return isRecord(JSON.parse(text))
  } catch {
    return false
  }
}

function checkXdevWriteJson(toolName: string, input: Dict): CheckResult {
  if (toolName !== 'write' || input.content === undefined) return undefined
  const rawPath = collectPaths(toolName, input, false)[0]
  const match = rawPath ? XD_CANONICAL_DEVICE_RE.exec(rawPath.trim()) : null
  if (!match || PLAIN_TEXT_XDEV_DEVICES.has(match[1].toLowerCase())) return undefined
  const { content } = input
  if (
    typeof content === 'string' &&
    (XD_HELP_CONTENT_RE.test(content) || isValidJsonObject(content))
  ) {
    return undefined
  }
  const expected =
    typeof content !== 'string'
      ? 'JSON-encoded object string (e.g. `{"key":"value"}`)'
      : 'valid raw JSON object string (no Markdown code fences)'
  return {
    kind: 'xdev_invalid_json',
    reason: `Preflight blocked \`write\` to \`xd://${match[1]}\`: \`content\` must be a ${expected}, or \`?\` for docs.`
  }
}

function checkEmptyExecutionPayload(toolName: string, input: unknown): CheckResult {
  if (SHELL_TOOLS.has(toolName)) {
    if (isRecord(input) && nonEmpty(input.command)) return undefined
    const msg = '`command` is missing or empty. Provide a non-empty shell command string.'
    return block('empty_execution_payload', toolName, msg)
  }
  if (toolName !== 'eval' || (isRecord(input) && input.reset === true)) return undefined
  if (isRecord(input) && (nonEmpty(input.code) ?? nonEmpty(input.source))) return undefined
  const msg = '`code` is missing or empty. Provide non-empty code in `code`.'
  return block('empty_execution_payload', 'eval', msg)
}

const isIdenticalEditPair = (rec: Dict): boolean =>
  eqStr(rec.oldText, rec.newText) || eqStr(rec.old_string, rec.new_string)

function checkEditBatchAndNoOp(toolName: string, input: Dict): CheckResult {
  if (!EDIT_TOOLS.has(toolName)) return undefined
  if (Array.isArray(input.edits) && input.edits.length === 0) {
    const msg =
      '`edits` array is empty. Provide at least one concrete edit operation or skip the edit.'
    return block('empty_edits_batch', toolName, msg)
  }
  const hasNoOp =
    isIdenticalEditPair(input) ||
    (Array.isArray(input.edits) && input.edits.some((e) => isRecord(e) && isIdenticalEditPair(e)))
  if (!hasNoOp) return undefined
  const msg =
    'replacement text is identical to the existing text (no-op edit). Provide a distinct replacement or skip the edit.'
  return block('noop_edit', toolName, msg)
}

function execAt(re: RegExp, src: string, index: number): string | undefined {
  re.lastIndex = index
  return re.exec(src)?.[0]
}

function matchQuoted(
  src: string,
  i: number,
  ps: boolean
): { len: number; text: string } | undefined {
  const ch = src[i]
  if (ch !== "'" && ch !== '"') return undefined
  const raw = execAt(
    ch === "'" ? (ps ? PS_SQ_RE : POSIX_SQ_RE) : ps ? PS_DQ_RE : POSIX_DQ_RE,
    src,
    i
  )
  if (!raw) return undefined
  const body = raw.length > 1 && raw.endsWith(ch) ? raw.slice(1, -1) : raw.slice(1)
  if (ch === "'") return { len: raw.length, text: ps ? body.replace(/''/gu, "'") : body }
  const text = ps
    ? body.replace(/""/gu, '"').replace(/`([\s\S])/gu, '$1')
    : body.replace(/\\([\n"\\$`])/gu, (_m, c: string) => (c === '\n' ? '' : c))
  return { len: raw.length, text }
}

function skipBalancedParens(src: string, start: number, ps: boolean): number {
  let i = start
  for (let depth = 1; i < src.length && depth > 0;) {
    const quoted = matchQuoted(src, i, ps)
    if (quoted) {
      i += quoted.len
      continue
    }
    const ch = src[i]
    if ((!ps && ch === '\\') || (ps && ch === '`')) i += Math.min(2, src.length - i)
    else {
      depth += ch === '(' ? 1 : ch === ')' ? -1 : 0
      i += 1
    }
  }
  return i
}

function consumeHeredocs(src: string, start: number, st: ParseState): number {
  let idx = start
  if (st.ps) return idx
  for (const { delim, stripTabs } of st.heredocs.splice(0)) {
    while (idx < src.length) {
      const nl = src.indexOf('\n', idx)
      const raw = nl === -1 ? src.slice(idx) : src.slice(idx, nl)
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      idx = nl === -1 ? src.length : nl + 1
      if ((stripTabs ? line.replace(/^\t+/, '') : line) === delim) break
    }
  }
  return idx
}

const newSeg = (inPipe: boolean): Seg => ({
  tokens: [],
  inPipe,
  outPipe: false,
  inRedir: false,
  outRedir: false
})

function appendBuf(st: ParseState, text: string): void {
  st.inToken = true
  st.buf += text
}

function flushToken(st: ParseState): void {
  if (!st.inToken) return
  const tok = st.buf
  st.buf = ''
  st.inToken = false
  if (st.redir !== 'none') {
    if (st.redir !== 'target')
      st.heredocs.push({ delim: tok, stripTabs: st.redir === 'heredoc_strip' })
    st.redir = 'none'
    return
  }
  st.cur.tokens.push(tok)
}

function flushSegment(st: ParseState, nextInPipe: boolean, outPipe: boolean): void {
  flushToken(st)
  st.redir = 'none'
  if (outPipe) st.cur.outPipe = true
  if (st.cur.tokens.length > 0 || st.cur.inRedir || st.cur.outRedir) st.segments.push(st.cur)
  st.cur = newSeg(nextInPipe)
}

const HEREDOC_REDIR: Record<string, ParseState['redir']> = {
  '<<': 'heredoc',
  '<<-': 'heredoc_strip'
}

function applyOperator(st: ParseState, op: string): void {
  if (op === '|' || op === '|&') return flushSegment(st, true, true)
  if (CONTROL_SEP_OPS.has(op)) return flushSegment(st, false, false)
  const fd =
    !op.startsWith('&>') && st.inToken && /^\d+$/u.test(st.buf) ? Number(st.buf) : undefined
  if (fd !== undefined) {
    st.buf = ''
    st.inToken = false
  } else flushToken(st)
  if (op.startsWith('<')) {
    st.cur.inRedir = true
    st.redir = !st.ps && Object.hasOwn(HEREDOC_REDIR, op) ? HEREDOC_REDIR[op] : 'target'
    return
  }
  if (op.startsWith('&>') || fd === undefined || fd === 1) st.cur.outRedir = true
  st.redir = 'target'
}

const isParenSubst = (ch: string, next: string, ps: boolean): boolean =>
  next === '(' && (ch === '$' || (!ps && (ch === '<' || ch === '>')))

function scanCompoundAtom(cmd: string, i: number, st: ParseState): number | undefined {
  const ch = cmd[i]
  if (st.ps && ch === '@') {
    const hs = execAt(PS_HERESTRING_RE, cmd, i)
    if (hs) {
      st.inToken = true
      return i + hs.length
    }
  }
  const quoted = matchQuoted(cmd, i, st.ps)
  if (quoted) {
    appendBuf(st, quoted.text)
    return i + quoted.len
  }
  const esc = execAt(st.ps ? PS_ESC_RE : POSIX_ESC_RE, cmd, i)
  if (esc) {
    if (esc.length === 2 && esc[1] !== '\n') appendBuf(st, esc[1])
    return i + esc.length
  }
  if (isParenSubst(ch, cmd[i + 1], st.ps)) {
    const end = skipBalancedParens(cmd, i + 2, st.ps)
    appendBuf(st, cmd.slice(i, end))
    return end
  }
  const bt = !st.ps && ch === '`' ? execAt(BACKTICK_RE, cmd, i) : undefined
  if (!bt) return undefined
  appendBuf(st, bt)
  return i + bt.length
}

function parseShellSegments(command: string, ps: boolean): Seg[] {
  const st: ParseState = {
    ps,
    segments: [],
    cur: newSeg(false),
    heredocs: [],
    buf: '',
    inToken: false,
    redir: 'none'
  }
  const plainRe = ps ? PS_PLAIN_RE : POSIX_PLAIN_RE
  for (let i = 0; i < command.length;) {
    const plain = execAt(plainRe, command, i)
    if (plain) {
      appendBuf(st, plain)
      i += plain.length
      continue
    }
    const atomNext = scanCompoundAtom(command, i, st)
    if (atomNext !== undefined) {
      i = atomNext
      continue
    }
    const ch = command[i]
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushToken(st)
      i += 1
    } else if (ch === '#' && !st.inToken) {
      const nl = command.indexOf('\n', i)
      i = nl === -1 ? command.length : nl
    } else if (ch === '\n') {
      flushSegment(st, false, false)
      i = consumeHeredocs(command, i + 1, st)
    } else {
      const op = execAt(SHELL_OP_RE, command, i)
      if (op) applyOperator(st, op)
      else appendBuf(st, ch)
      i += op ? op.length : 1
    }
  }
  flushSegment(st, false, false)
  return st.segments
}

function isNonInteractivePager(value: string | undefined): boolean {
  const base = (value?.trim().split(/\s+/u)[0] ?? '').replace(/^.*[/\\]/, '').toLowerCase()
  return base.length > 0 && !INTERACTIVE_PAGER_BINS.has(base)
}

function isNonInteractiveMan(
  args: readonly string[],
  env: ReadonlyMap<string, string>,
  seg: Seg
): boolean {
  const envPager =
    isNonInteractivePager(env.get('MANPAGER')) || isNonInteractivePager(env.get('PAGER'))
  if (seg.outPipe || seg.outRedir || envPager) return true
  let hasPositional = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--') return !(i + 1 < args.length)
    if (MAN_NON_PAGING_FLAGS.has(arg)) return true
    const inline = MAN_INLINE_PAGER_RE.exec(arg)
    if (inline) {
      if (isNonInteractivePager(inline[1] ?? inline[2])) return true
    } else if (arg === '-P') {
      if (isNonInteractivePager(args[i + 1])) return true
      i += 1
    } else if (!arg.startsWith('-')) hasPositional = true
  }
  return !hasPositional
}

function skipWrapperPrefix(tokens: readonly string[], idx: number): number | undefined {
  const spec = WRAPPER_FLAGS[tokens[idx]]
  let cur = idx + 1
  while (cur < tokens.length) {
    const flag = tokens[cur]
    if (flag === '--') return cur + 1
    if (spec.info.has(flag)) return undefined
    cur += spec.arg.has(flag) ? 2 : flag.startsWith('-') ? 1 : 0
    if (!flag.startsWith('-')) break
  }
  return cur
}

type ResolvedCmd = { cmd: string; args: readonly string[]; env: Map<string, string> }

function resolveSegmentCommand(
  tokens: readonly string[],
  sessionEnv: ReadonlyMap<string, string>,
  ps: boolean
): ResolvedCmd | undefined {
  const env = new Map(sessionEnv)
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    const assign = ENV_ASSIGNMENT_RE.exec(tok)
    if (assign) {
      env.set(assign[1], assign[2])
      idx += 1
    } else if (SHELL_PREFIX_KEYWORDS.has(tok)) idx += 1
    else if (tok === 'time') idx += tokens[idx + 1] === '-p' ? 2 : 1
    else if (Object.hasOwn(WRAPPER_FLAGS, tok)) {
      const next = skipWrapperPrefix(tokens, idx)
      if (next === undefined) return undefined
      idx = next
    } else break
  }
  if (idx >= tokens.length) return undefined
  const base = tokens[idx].replace(ps ? /^.*[/\\]/ : /^.*\//, '')
  const cmd = !ps
    ? base
    : /^R(?:\.exe)?$/u.test(base)
      ? 'R'
      : base.toLowerCase().replace(/\.exe$/u, '')
  return { cmd, args: tokens.slice(idx + 1), env }
}

function checkInteractiveEditor(ctx: InteractiveCtx): string | undefined {
  const { cmd, args } = ctx
  if (INTERACTIVE_EDITORS.has(cmd)) {
    const opts = optionArgs(args)
    const allowed =
      hasAnyFlag(args, COMMON_INFO_FLAGS) ||
      ((cmd === 'vim' || cmd === 'vi' || cmd === 'nvim') && hasAnyFlag(args, VIM_BATCH_FLAGS)) ||
      (cmd === 'nvim' && opts.includes('-v')) ||
      (cmd === 'micro' && (opts.includes('-version') || opts.includes('-help')))
    return allowed
      ? undefined
      : `\`${cmd}\` is an interactive terminal editor that hangs waiting for TTY input. Use \`read\`, \`edit\`, or \`write\` to inspect or modify files instead.`
  }
  return cmd === 'emacs' && !hasAnyFlag(args, EMACS_BATCH_FLAGS)
    ? 'interactive `emacs` hangs waiting for TTY input. Use `read`/`edit`/`write`, or pass `--batch` for non-interactive Emacs execution.'
    : undefined
}

function checkInteractiveMonitor(ctx: InteractiveCtx): string | undefined {
  const { cmd, args, seg } = ctx
  const opts = optionArgs(args)
  const monAllowed =
    hasAnyFlag(args, COMMON_INFO_FLAGS) ||
    ((cmd === 'btop' || cmd === 'watch') && opts.includes('-v'))
  if (INTERACTIVE_MONITORS.has(cmd) && !monAllowed) {
    return `\`${cmd}\` is an interactive terminal program that runs until manual exit. Run a non-interactive snapshot command instead.`
  }
  if (cmd === 'fdisk' && !seg.inPipe && !seg.inRedir && !hasAnyFlag(args, FDISK_BATCH_FLAGS)) {
    return 'interactive `fdisk` prompts for TTY input. Pass `-l` to list partitions non-interactively.'
  }
  return cmd === 'top' && !opts.some((arg) => TOP_NON_INTERACTIVE_RE.test(arg))
    ? 'interactive `top` runs indefinitely waiting for TTY input. Use `top -l 1` (macOS) or `top -b -n 1` (Linux) for a single non-interactive snapshot.'
    : undefined
}

function checkInteractivePagerOrRepl(ctx: InteractiveCtx): string | undefined {
  const { cmd, args, env, seg, shellInRedir } = ctx
  const standalone = !seg.inPipe && !seg.outPipe && !seg.outRedir
  if (INTERACTIVE_PAGERS.has(cmd) && standalone && !hasAnyFlag(args, COMMON_INFO_FLAGS)) {
    return `standalone \`${cmd}\` is an interactive pager that waits for TTY input. Use \`read\`, \`cat\`, \`head\`, or \`tail\` instead.`
  }
  if (cmd === 'man' && !isNonInteractiveMan(args, env, seg)) {
    return 'bare `man` invokes an interactive pager. Pipe output (e.g. `man <topic> | col -b`) or set `PAGER=cat` (e.g. `PAGER=cat man <topic>`).'
  }
  const bareRepl = INTERACTIVE_REPLS.has(cmd) && args.length === 0
  if (bareRepl && !seg.inPipe && !seg.inRedir && !shellInRedir) {
    return `bare \`${cmd}\` with no arguments or piped/redirected input opens an interactive REPL. Pass a script file, inline flag (e.g. \`-c\` / \`-e\`), or stdin redirection to run \`${cmd}\` non-interactively.`
  }
  return undefined
}

function applySessionEnvBuiltin(tokens: readonly string[], env: Map<string, string>): boolean {
  const [cmd, ...rest] = tokens
  if (cmd !== 'export' && cmd !== 'unset') return false
  for (const arg of rest) {
    if (cmd === 'export') {
      const assign = ENV_ASSIGNMENT_RE.exec(arg)
      if (assign) env.set(assign[1], assign[2])
    } else if (!arg.startsWith('-')) env.delete(arg)
  }
  return true
}

function checkInteractiveShellCommand(toolName: string, input: Dict): CheckResult {
  const command = SHELL_TOOLS.has(toolName) ? nonEmpty(input.command) : undefined
  if (!command) return undefined
  const ps = toolName === 'powershell'
  const sessionEnv = new Map<string, string>()
  let shellInRedir = false
  for (const seg of parseShellSegments(command, ps)) {
    if (!ps && applySessionEnvBuiltin(seg.tokens, sessionEnv)) continue
    const resolved = resolveSegmentCommand(seg.tokens, sessionEnv, ps)
    if (!resolved) {
      if (!ps && seg.tokens[0] === 'exec' && seg.inRedir) shellInRedir = true
      continue
    }
    const ctx: InteractiveCtx = { ...resolved, seg, shellInRedir }
    const detail =
      checkInteractiveEditor(ctx) ??
      checkInteractiveMonitor(ctx) ??
      checkInteractivePagerOrRepl(ctx)
    if (detail) return block('interactive_shell_command', toolName, detail)
  }
  return undefined
}

/** Deterministic, zero-false-positive pre-tool argument hygiene check. */
export function inspectToolPreflight(toolName: string, input: unknown): CheckResult {
  const emptyPayload = checkEmptyExecutionPayload(toolName, input)
  if (emptyPayload) return emptyPayload
  if (!isRecord(input)) return undefined
  return (
    checkPathAndUriRules(toolName, input) ??
    checkXdevWriteJson(toolName, input) ??
    checkEditBatchAndNoOp(toolName, input) ??
    checkInteractiveShellCommand(toolName, input)
  )
}

export function toolPreflightReason(toolName: string, input: unknown): string | undefined {
  return inspectToolPreflight(toolName, input)?.reason
}
