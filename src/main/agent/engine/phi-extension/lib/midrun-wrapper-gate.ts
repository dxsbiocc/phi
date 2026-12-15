export interface MidRunWrapperCapabilityHint {
  type: string
  id: string
  title: string
  installed: boolean
  action: string
}

const CONDA_CHANNEL_PREFIX_RE = /^[a-z0-9._-]+::/
const CONDA_VERSION_CONSTRAINT_RE = /[\s=<>!~[].*$/
const TOOL_SCRIPT_SUFFIX_RE = /\.(?:pl|py|sh)$/
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const REDIRECTION_PREFIX_RE = /^(?:\d*>>?|\d*<&?|\d*<>|&>>?)/
const STANDALONE_REDIRECTION_RE = /^(?:\d*>>?|\d*<|&>>?)$/
const PYTHON_OR_PIP_BIN_RE = /^(?:python|pip)\d*(?:\.\d+)*$/

const COMMAND_WRAPPER_TOOLS = new Set([
  'env',
  'sudo',
  'time',
  'nice',
  'nohup',
  'timeout',
  'stdbuf',
  'ionice'
])

const WRAPPER_VALUE_FLAGS = new Set(['-u', '-g', '-C', '-n', '-s', '-k', '-o', '-p'])
const SHELL_FLOW_PREFIXES = new Set(['if', 'elif', 'then', 'else', 'while', 'until', 'do', '!'])
const SHELL_SKIP_SEGMENTS = new Set(['for', 'case', 'function', 'select'])

const COMMON_SHELL_UTILITIES = new Set(
  (
    'cd ls ll dir pwd cat tac head tail less more awk gawk sed grep egrep fgrep rg find fd xargs ' +
    'mkdir rmdir rm cp mv ln touch stat readlink realpath basename dirname echo printf python ' +
    'python2 python3 pip pip3 conda mamba micromamba uv bash sh zsh fish dash perl ruby rscript r ' +
    'node bun npx tar gzip gunzip zcat bzcat xz unzip zip pigz sort uniq wc cut paste join comm ' +
    'tr tee chmod chown chgrp export unset set source . true false test [ [[ ] ]] if for while ' +
    'until do done then fi else elif case esac select exit return break continue local declare ' +
    'readonly shift trap wait kill pkill ps top htop df du free uname whoami id date sleep seq ' +
    'yes diff cmp md5sum sha256sum shasum curl wget aria2c git jq yq mktemp eval exec read ulimit ' +
    'umask which whereis command type hash help man info clear reset tput stty'
  ).split(' ')
)

const SHELL_INTERPRETER_BINS = new Set(['bash', 'sh', 'zsh', 'dash'])
const MAX_BASH_EXTRACT_DEPTH = 4

const NEXTFLOW_GLOBAL_VALUE_FLAGS = new Set(['-c', '-C', '-config', '-log', '-trace'])
const NEXTFLOW_RUN_VALUE_FLAGS = new Set([
  '-r',
  '-revision',
  '-profile',
  '-params-file',
  '-c',
  '-config',
  '-w',
  '-work-dir',
  '-name',
  '-entry',
  '-hub',
  '-user',
  '-lib',
  '-bucket-dir',
  '-output-dir',
  '-plugins',
  '-N',
  '-qs',
  '-queue-size',
  '-poll-interval',
  '-cache'
])
const NEXTFLOW_WRAPPER_TREE_RE =
  /(?:^|\/)(modules|subworkflows|workflows)\/([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._/-]*)$/i
const NEXTFLOW_FLAT_TREE_RE = /(?:^|\/)(modules|subworkflows|workflows)\/([a-z0-9][a-z0-9._-]*)$/i
const NEXTFLOW_HUB_TARGET_RE = /^([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._-]*)$/i
const NEXTFLOW_GENERIC_DIR_NAMES = new Set([
  'wrapper',
  'wrappers',
  'workflow',
  'workflows',
  'module',
  'modules',
  'subworkflow',
  'subworkflows',
  'pipeline',
  'pipelines',
  'scripts',
  'src',
  'bin',
  'tmp',
  'work',
  'tree',
  'custom',
  'nf-core',
  'local'
])
const NEXTFLOW_TREE_KIND_SINGULAR: Record<string, string> = {
  modules: 'module',
  subworkflows: 'subworkflow',
  workflows: 'workflow'
}

function normalizeCommandBasename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? ''
  return base.toLowerCase().replace(TOOL_SCRIPT_SUFFIX_RE, '')
}

function hasBasenameExpansion(unquoted: string): boolean {
  const base = unquoted.split(/[\\/]/).pop() ?? ''
  return base.includes('$') || base.includes('`')
}

function parseHeredocTag(
  line: string,
  hashPos: number
): { delimiter: string; allowTabs: boolean } | undefined {
  let pos = hashPos + 2
  const allowTabs = line[pos] === '-'
  if (allowTabs) pos += 1
  while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos += 1
  const quote = line[pos] === "'" || line[pos] === '"' ? line[pos] : ''
  if (quote) pos += 1
  const start = pos
  while (pos < line.length) {
    const cur = line[pos]
    const atEnd = quote ? cur === quote : !/[A-Za-z0-9_.-]/.test(cur)
    if (atEnd) break
    pos += 1
  }
  const delimiter = line.slice(start, pos)
  return delimiter ? { delimiter, allowTabs } : undefined
}

function nextShellQuoteState(
  line: string,
  index: number,
  quote: "'" | '"' | null
): { quote: "'" | '"' | null; nextIndex: number; consumed: boolean } {
  const ch = line[index]
  if (quote !== "'" && ch === '\\') {
    return { quote, nextIndex: index + 1, consumed: true }
  }
  if (ch === "'" && quote !== '"') {
    return { quote: quote === "'" ? null : "'", nextIndex: index, consumed: true }
  }
  if (ch === '"' && quote !== "'") {
    return { quote: quote === '"' ? null : '"', nextIndex: index, consumed: true }
  }
  return { quote, nextIndex: index, consumed: false }
}

function findHeredocStart(line: string): { delimiter: string; allowTabs: boolean } | undefined {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < line.length; i += 1) {
    const state = nextShellQuoteState(line, i, quote)
    quote = state.quote
    i = state.nextIndex
    if (state.consumed || quote !== null) continue
    if (line[i] === '#') break
    if (line[i] !== '<' || line[i + 1] !== '<') continue
    if (line[i + 2] === '<') {
      i += 2
      continue
    }
    const found = parseHeredocTag(line, i)
    if (found) return found
  }
  return undefined
}

function stripHeredocs(command: string): string {
  const lines = command.split(/\r?\n/)
  const kept: string[] = []
  let active: { delimiter: string; allowTabs: boolean } | undefined
  for (const line of lines) {
    if (active) {
      const candidate = active.allowTabs ? line.replace(/^\t+/, '') : line
      if (candidate === active.delimiter) active = undefined
      continue
    }
    kept.push(line)
    active = findHeredocStart(line)
  }
  return kept.join('\n')
}

function segmentDelimiterAdvance(script: string, index: number): number {
  const ch = script[index]
  if (ch === '\n' || ch === ';') return 1
  if (ch === '|') return script[index + 1] === '|' ? 2 : 1
  if (ch === '&' && script[index + 1] === '&') return 2
  return 0
}

function splitCommandSegments(script: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let inComment = false

  const flush = (): void => {
    const trimmed = current.trim()
    if (trimmed) segments.push(trimmed)
    current = ''
  }

  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]
    if (inComment) {
      if (ch === '\n') {
        inComment = false
        flush()
      }
      continue
    }
    if (quote === null) {
      if (ch === '#' && (current.length === 0 || /\s/.test(current[current.length - 1]))) {
        inComment = true
        continue
      }
      const delim = segmentDelimiterAdvance(script, i)
      if (delim > 0) {
        flush()
        i += delim - 1
        continue
      }
    }
    const state = nextShellQuoteState(script, i, quote)
    quote = state.quote
    current += state.nextIndex > i ? script.slice(i, state.nextIndex + 1) : ch
    i = state.nextIndex
  }
  flush()
  return segments
}

interface ParsedBashToken {
  raw: string
  unquoted: string
  hasExpansion: boolean
}

function tokenizeCommandSegment(segment: string): ParsedBashToken[] {
  const tokens: ParsedBashToken[] = []
  let raw = ''
  let unquoted = ''
  let inSingle = false
  let inDouble = false
  let escaped = false
  let hasToken = false

  const pushToken = (): void => {
    if (!hasToken) return
    const hasExpansion =
      hasBasenameExpansion(unquoted) || unquoted.includes('$(') || unquoted.includes('`')
    tokens.push({ raw, unquoted, hasExpansion })
    raw = ''
    unquoted = ''
    hasToken = false
  }

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (escaped) {
      raw += ch
      unquoted += ch
      hasToken = true
      escaped = false
      continue
    }
    if (!inSingle && ch === '\\') {
      raw += ch
      hasToken = true
      escaped = true
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      raw += ch
      hasToken = true
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      raw += ch
      hasToken = true
      continue
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      pushToken()
      continue
    }
    raw += ch
    unquoted += ch
    hasToken = true
  }
  pushToken()
  return tokens
}

function isUsableExecutableTerm(name: string): boolean {
  if (!name || name.startsWith('-') || /^\d+$/.test(name)) return false
  if (COMMON_SHELL_UTILITIES.has(name)) return false
  if (PYTHON_OR_PIP_BIN_RE.test(name)) return false
  return true
}

/** Extract normalized conda package names from `env_request` tool parameters. */
export function extractEnvRequestPackageNames(input: unknown): string[] {
  if (!input || typeof input !== 'object') return []
  const packages = (input as { packages?: unknown }).packages
  if (!Array.isArray(packages)) return []
  const seen = new Set<string>()
  const names: string[] = []
  for (const raw of packages) {
    if (typeof raw !== 'string') continue
    const normalized = raw
      .trim()
      .toLowerCase()
      .replace(CONDA_CHANNEL_PREFIX_RE, '')
      .replace(CONDA_VERSION_CONSTRAINT_RE, '')
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    names.push(normalized)
  }
  return names
}

function collectInspectTargets(
  tokens: readonly ParsedBashToken[],
  startIdx: number,
  pushTerm: (rawToken: string) => void
): void {
  for (let i = startIdx; i < tokens.length; i += 1) {
    const arg = tokens[i]
    if (REDIRECTION_PREFIX_RE.test(arg.raw)) {
      if (STANDALONE_REDIRECTION_RE.test(arg.raw)) i += 1
      continue
    }
    if (!arg.hasExpansion && !arg.unquoted.startsWith('-')) {
      pushTerm(arg.unquoted)
    }
  }
}

function advancePastWrapper(
  tokens: readonly ParsedBashToken[],
  wrapper: string,
  startIdx: number
): number {
  let idx = startIdx + 1
  while (idx < tokens.length) {
    const next = tokens[idx]
    if (next.unquoted === '--') {
      idx += 1
      break
    }
    if (next.unquoted.startsWith('-')) {
      idx += WRAPPER_VALUE_FLAGS.has(next.unquoted) ? 2 : 1
      continue
    }
    if (wrapper === 'env' && ENV_ASSIGNMENT_RE.test(next.raw)) {
      idx += 1
      continue
    }
    break
  }
  if (
    wrapper === 'timeout' &&
    idx < tokens.length &&
    /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[idx].unquoted)
  ) {
    idx += 1
  }
  return idx
}

function findInlineShellScript(
  tokens: readonly ParsedBashToken[],
  startIdx: number
): string | undefined {
  let sawC = false
  for (let i = startIdx + 1; i < tokens.length; i += 1) {
    const arg = tokens[i].unquoted
    if (arg === '--') return sawC ? tokens[i + 1]?.unquoted : undefined
    if (arg === '-o' || arg === '+o') {
      i += 1
      continue
    }
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
      sawC = true
      continue
    }
    if (arg.startsWith('-')) continue
    return sawC ? arg : undefined
  }
  return undefined
}

function advancePastCommandBuiltin(
  tokens: readonly ParsedBashToken[],
  startIdx: number
): { nextIdx: number; inspectMode: boolean } {
  let idx = startIdx + 1
  let inspectMode = false
  while (idx < tokens.length && tokens[idx].unquoted.startsWith('-')) {
    const flag = tokens[idx].unquoted
    if (flag.includes('v') || flag.includes('V')) inspectMode = true
    idx += 1
  }
  return { nextIdx: idx, inspectMode }
}

function skipPrefixTokens(tokens: readonly ParsedBashToken[], startIdx: number): number {
  let idx = startIdx
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (REDIRECTION_PREFIX_RE.test(tok.raw)) {
      idx += STANDALONE_REDIRECTION_RE.test(tok.raw) ? 2 : 1
    } else if (ENV_ASSIGNMENT_RE.test(tok.raw)) {
      idx += 1
    } else if (SHELL_FLOW_PREFIXES.has(normalizeCommandBasename(tok.unquoted))) {
      idx += 1
    } else {
      break
    }
  }
  return idx
}

function findNextflowRunTarget(
  tokens: readonly ParsedBashToken[],
  startIdx: number
): ParsedBashToken | undefined {
  let idx = startIdx + 1
  while (idx < tokens.length) {
    const arg = tokens[idx]
    if (REDIRECTION_PREFIX_RE.test(arg.raw)) {
      idx += STANDALONE_REDIRECTION_RE.test(arg.raw) ? 2 : 1
      continue
    }
    if (arg.unquoted.startsWith('-')) {
      idx += NEXTFLOW_GLOBAL_VALUE_FLAGS.has(arg.unquoted) ? 2 : 1
      continue
    }
    break
  }
  if (idx >= tokens.length || tokens[idx].unquoted !== 'run') return undefined
  idx += 1
  while (idx < tokens.length) {
    const arg = tokens[idx]
    if (REDIRECTION_PREFIX_RE.test(arg.raw)) {
      idx += STANDALONE_REDIRECTION_RE.test(arg.raw) ? 2 : 1
      continue
    }
    if (arg.unquoted === '--') {
      return tokens[idx + 1]
    }
    if (arg.unquoted.startsWith('-')) {
      idx += NEXTFLOW_RUN_VALUE_FLAGS.has(arg.unquoted) ? 2 : 1
      continue
    }
    return arg
  }
  return undefined
}

function slugifyNextflowComponent(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[/_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

function resolveNextflowTargetPath(rawTarget: string, currentDir: string): string {
  if (!currentDir || rawTarget.startsWith('/') || rawTarget.startsWith('~')) return rawTarget
  const isLocalPath =
    rawTarget === '.' ||
    rawTarget.startsWith('./') ||
    rawTarget.startsWith('../') ||
    rawTarget.endsWith('.nf') ||
    rawTarget === 'wrapper' ||
    rawTarget.startsWith('wrapper/')
  if (!isLocalPath) return rawTarget
  const base = currentDir.replace(/\/+$/, '')
  if (rawTarget === '.') return base
  return `${base}/${rawTarget.replace(/^\.\//, '')}`
}

function tryExtractWrapperTreeTerms(
  componentBase: string,
  pushExactTerm: (term: string) => void
): boolean {
  const treeMatch = NEXTFLOW_WRAPPER_TREE_RE.exec(componentBase)
  if (treeMatch) {
    const treeKind = treeMatch[1].toLowerCase()
    const provider = treeMatch[2].toLowerCase()
    const rest = treeMatch[3].replace(/\.nf$/i, '').toLowerCase()
    const slug = !rest.includes('$') && !rest.includes('`') ? slugifyNextflowComponent(rest) : ''
    const singular = NEXTFLOW_TREE_KIND_SINGULAR[treeKind]
    if (!slug || !singular) return false
    pushExactTerm(`${provider}/${treeKind}/${slug}`)
    pushExactTerm(`${singular}-${provider}-${slug}`)
    pushExactTerm(slug)
    const family = rest.includes('/') ? slugifyNextflowComponent(rest.split('/')[0] ?? '') : ''
    if (family) pushExactTerm(family)
    return true
  }
  const flatTreeMatch = NEXTFLOW_FLAT_TREE_RE.exec(componentBase)
  if (!flatTreeMatch) return false
  const slug = slugifyNextflowComponent(flatTreeMatch[2].replace(/\.nf$/i, ''))
  if (!slug) return false
  pushExactTerm(slug)
  return true
}

function tryExtractHubTargetTerms(
  normalizedTarget: string,
  componentBase: string,
  endedWithNf: boolean,
  pushExactTerm: (term: string) => void
): boolean {
  if (endedWithNf || /^[/~.]/.test(normalizedTarget)) return false
  const hubMatch = NEXTFLOW_HUB_TARGET_RE.exec(componentBase)
  if (!hubMatch) return false
  const provider = hubMatch[1].toLowerCase()
  const slug = slugifyNextflowComponent(hubMatch[2])
  if (!slug) return false
  pushExactTerm(`${provider}/workflows/${slug}`)
  pushExactTerm(`workflow-${provider}-${slug}`)
  pushExactTerm(slug)
  return true
}

function extractNextflowRunTargetTerms(
  rawTarget: string,
  currentDir: string,
  pushExactTerm: (term: string) => void
): void {
  const normalizedTarget = rawTarget
    .trim()
    .replace(/\\/g, '/')
    .replace(/^https?:\/\/(?:github\.com|gitlab\.com)\//i, '')
    .replace(/\.git$/i, '')
  if (!normalizedTarget || normalizedTarget.startsWith('-')) return

  const resolved = resolveNextflowTargetPath(normalizedTarget, currentDir).replace(/\/+$/, '')
  const endedWithNf = /\.nf$/i.test(resolved)
  const fileStem = endedWithNf
    ? (resolved.split('/').pop() ?? '').replace(/\.nf$/i, '').toLowerCase()
    : ''
  const componentBase = resolved
    .replace(/\/wrapper\/main\.nf$/i, '')
    .replace(/\/main\.nf$/i, '')
    .replace(/\/wrapper$/i, '')

  if (tryExtractWrapperTreeTerms(componentBase, pushExactTerm)) return
  if (tryExtractHubTargetTerms(normalizedTarget, componentBase, endedWithNf, pushExactTerm)) return

  if (endedWithNf && fileStem && fileStem !== 'main') {
    const slug = slugifyNextflowComponent(fileStem)
    if (slug) pushExactTerm(slug)
    return
  }

  const fallback = slugifyNextflowComponent((componentBase.split('/').pop() ?? '').toLowerCase())
  if (fallback && !NEXTFLOW_GENERIC_DIR_NAMES.has(fallback)) {
    pushExactTerm(fallback)
  }
}

function updateCurrentDirFromCd(
  tokens: readonly ParsedBashToken[],
  startIdx: number,
  state: { currentDir: string }
): void {
  const dir = findCdTarget(tokens, startIdx)
  if (!dir) return
  const cleaned = dir.replace(/\\/g, '/')
  state.currentDir =
    cleaned.startsWith('/') || cleaned.startsWith('~') || !state.currentDir
      ? cleaned
      : `${state.currentDir.replace(/\/+$/, '')}/${cleaned.replace(/^\.\//, '')}`
}

function handleNextflowSegment(
  tokens: readonly ParsedBashToken[],
  startIdx: number,
  state: { currentDir: string },
  pushExactTerm: (term: string) => void
): boolean {
  const target = findNextflowRunTarget(tokens, startIdx)
  if (!target) return false
  if (!target.hasExpansion) {
    extractNextflowRunTargetTerms(target.unquoted, state.currentDir, pushExactTerm)
  }
  return true
}

function findCdTarget(tokens: readonly ParsedBashToken[], startIdx: number): string | undefined {
  for (let i = startIdx + 1; i < tokens.length; i += 1) {
    const arg = tokens[i]
    if (REDIRECTION_PREFIX_RE.test(arg.raw)) {
      if (STANDALONE_REDIRECTION_RE.test(arg.raw)) i += 1
      continue
    }
    if (arg.unquoted === '--') return tokens[i + 1]?.unquoted
    if (arg.unquoted.startsWith('-')) continue
    return arg.unquoted
  }
  return undefined
}

function extractSegmentCommandTerms(
  tokens: readonly ParsedBashToken[],
  pushTerm: (rawToken: string) => void,
  pushExactTerm: (term: string) => void,
  depth: number,
  state: { currentDir: string }
): void {
  let idx = 0
  while (idx < tokens.length) {
    idx = skipPrefixTokens(tokens, idx)
    if (idx >= tokens.length) return
    const tok = tokens[idx]
    const lower = normalizeCommandBasename(tok.unquoted)
    if (SHELL_SKIP_SEGMENTS.has(lower)) return
    if (COMMAND_WRAPPER_TOOLS.has(lower)) {
      idx = advancePastWrapper(tokens, lower, idx)
      continue
    }
    if (SHELL_INTERPRETER_BINS.has(lower)) {
      const nested = depth < MAX_BASH_EXTRACT_DEPTH ? findInlineShellScript(tokens, idx) : undefined
      if (nested) {
        extractBashTermsRecursive(nested, pushTerm, pushExactTerm, depth + 1, {
          currentDir: state.currentDir
        })
      }
      return
    }
    if (lower === 'cd') {
      updateCurrentDirFromCd(tokens, idx, state)
      return
    }
    if (lower === 'nextflow' && handleNextflowSegment(tokens, idx, state, pushExactTerm)) {
      return
    }
    if (lower === 'which' || lower === 'type') {
      collectInspectTargets(tokens, idx + 1, pushTerm)
      return
    }
    if (lower === 'command') {
      const parsed = advancePastCommandBuiltin(tokens, idx)
      if (parsed.inspectMode) {
        collectInspectTargets(tokens, parsed.nextIdx, pushTerm)
        return
      }
      idx = parsed.nextIdx
      continue
    }
    if (!tok.hasExpansion) pushTerm(tok.unquoted)
    return
  }
}

function extractBashTermsRecursive(
  command: string,
  pushTerm: (rawToken: string) => void,
  pushExactTerm: (term: string) => void,
  depth: number,
  state: { currentDir: string } = { currentDir: '' }
): void {
  for (const segment of splitCommandSegments(stripHeredocs(command))) {
    extractSegmentCommandTerms(
      tokenizeCommandSegment(segment),
      pushTerm,
      pushExactTerm,
      depth,
      state
    )
  }
}

/**
 * Extract normalized candidate bioinformatics command/tool basenames from a `bash` command string.
 * Strips heredocs, skips shell builtins/utilities and dynamic basenames, inspects nested `sh -c`,
 * inspects `which`/`command -v`/`type` targets, and extracts wrapper identities from `nextflow run`.
 */
export function extractBashCommandTerms(command: string): string[] {
  if (typeof command !== 'string' || !command.trim()) return []
  const seen = new Set<string>()
  const terms: string[] = []

  const pushExactTerm = (rawTerm: string): void => {
    const normalized = rawTerm.trim().toLowerCase()
    if (!isUsableExecutableTerm(normalized) || seen.has(normalized)) return
    seen.add(normalized)
    terms.push(normalized)
  }

  const pushTerm = (rawToken: string): void => {
    pushExactTerm(normalizeCommandBasename(rawToken))
  }

  extractBashTermsRecursive(command, pushTerm, pushExactTerm, 0)
  return terms
}

const SHELL_SCRIPT_PATH_RE = /\.(?:sh|bash|zsh|ksh)$/i
const SHELL_SCRIPT_SHEBANG_RE =
  /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?(?:ba|z|da|k)?sh\b|\/\S*\/(?:ba|z|da|k)?sh\b)/i

/**
 * Extract candidate bioinformatics/Nextflow wrapper terms from a `write` tool call when writing
 * a shell script (`.sh`/`.bash`/`.zsh`/`.ksh` or POSIX/bash shebang). Ignores Python, R, Markdown,
 * JSON, and data files so analysis code and documentation are never falsely gated.
 */
export function extractWriteScriptCommandTerms(input: unknown): string[] {
  if (!input || typeof input !== 'object') return []
  const record = input as Record<string, unknown>
  const content = typeof record.content === 'string' ? record.content : ''
  if (!content.trim()) return []
  const rawPath =
    typeof record.path === 'string'
      ? record.path
      : typeof record.file_path === 'string'
        ? record.file_path
        : typeof record.filePath === 'string'
          ? record.filePath
          : ''
  const trimmedPath = rawPath.trim()
  const isShellScript =
    (trimmedPath.length > 0 && SHELL_SCRIPT_PATH_RE.test(trimmedPath)) ||
    SHELL_SCRIPT_SHEBANG_RE.test(content.trimStart())
  if (!isShellScript) return []
  return extractBashCommandTerms(content)
}

const CMD_NOT_FOUND_BEFORE_RE = /([^\s:'"`]+):\s*command not found\b/giu
const CMD_NOT_FOUND_AFTER_RE = /\bcommand not found:\s*([^\s:'"`]+)/giu
const SH_NOT_FOUND_RE = /\/bin\/(?:ba|da|z)?sh:\s*(?:\d+:\s*)?([^\s:'"`]+):\s*not found\b/giu
const WIN_NOT_FOUND_RE = /'([^'\n]+)'\s+is not recognized as an internal or external command/giu
const PYTHON_NO_MODULE_RE = /\bNo module named\s+['"]?([A-Za-z0-9_.-]+)['"]?/giu
const R_NO_PACKAGE_RE = /\bthere is no package called\s+['"‘“]?([A-Za-z0-9_.-]+)['"’”]?/giu

/** Extract missing CLI command, Python module, or R package names from tool error text. */
export function extractMissingDependencyTerms(resultText: string): string[] {
  if (typeof resultText !== 'string' || !resultText.trim()) return []
  const seen = new Set<string>()
  const terms: string[] = []

  const addTerm = (raw: string, isCommand: boolean): void => {
    const cleaned = isCommand ? normalizeCommandBasename(raw) : raw.trim().toLowerCase()
    if (!cleaned || /^\d+$/.test(cleaned)) return
    if (isCommand && COMMON_SHELL_UTILITIES.has(cleaned)) return
    if (!seen.has(cleaned)) {
      seen.add(cleaned)
      terms.push(cleaned)
    }
  }

  for (const re of [
    CMD_NOT_FOUND_BEFORE_RE,
    CMD_NOT_FOUND_AFTER_RE,
    SH_NOT_FOUND_RE,
    WIN_NOT_FOUND_RE
  ]) {
    for (const match of resultText.matchAll(re)) {
      if (match[1]) addTerm(match[1], true)
    }
  }
  for (const match of resultText.matchAll(PYTHON_NO_MODULE_RE)) {
    const mod = match[1]
    if (!mod) continue
    addTerm(mod, false)
    if (mod.includes('.')) addTerm(mod.split('.')[0], false)
  }
  for (const match of resultText.matchAll(R_NO_PACKAGE_RE)) {
    if (match[1]) addTerm(match[1], false)
  }

  return terms
}

/**
 * One-shot mid-run soft gate reason when `env_request` or `bash` targets tools with matching
 * official Phi Wrappers that have not yet been checked in the current run.
 */
export function midRunWrapperBlockReason(input: {
  source: 'env_request' | 'bash' | 'write'
  matchedCapabilities: readonly MidRunWrapperCapabilityHint[]
  activeTools: ReadonlySet<string>
}): string | undefined {
  const canDirectRunWrapper =
    input.activeTools.has('wrapper_inspect') && input.activeTools.has('wrapper_run')
  const canDirectInstall = input.activeTools.has('capability_install')
  const actionable = input.matchedCapabilities.filter((cap) =>
    cap.installed
      ? input.activeTools.has('Wrapper') || canDirectRunWrapper
      : canDirectInstall || input.activeTools.has('capability_search')
  )
  if (actionable.length === 0) return undefined

  const listed = actionable
    .slice(0, 3)
    .map((cap) => {
      const status = cap.installed ? 'installed' : 'available'
      const action = cap.action.trim()
      const suffix = action
        ? ` -> ${action}`
        : cap.installed
          ? input.activeTools.has('Wrapper')
            ? ` -> delegate to Wrapper (wrapper id: ${cap.id})`
            : ` -> call wrapper_inspect(id="${cap.id}") then wrapper_run`
          : canDirectInstall
            ? ` -> call capability_install(candidateId="official:${cap.type}:${cap.id}", reason="...") or capability_search(query="${cap.id}")`
            : ` -> call capability_search(query="${cap.id}") then capability_install`
      return `- [${status}] ${cap.type}: ${cap.title} (${cap.id})${suffix}`
    })
    .join('\n')

  const sourceLabel =
    input.source === 'env_request'
      ? 'requesting standalone packages via `env_request`'
      : input.source === 'write'
        ? 'writing a shell script via `write`'
        : 'running a standalone tool via `bash`'

  const preferredGuidance = canDirectInstall
    ? 'Prefer delegating to an installed Wrapper (`Wrapper` or `wrapper_inspect`/`wrapper_run`) or installing it directly (`capability_install` with `official:<type>:<id>`, or `capability_search` for details). '
    : 'Prefer delegating to an installed Wrapper (`Wrapper` or `wrapper_inspect`/`wrapper_run`) or searching/installing it first (`capability_search` then `capability_install`). '

  return (
    `Phi paused ${sourceLabel} once because matching official Phi Wrapper(s) exist:\n` +
    `${listed}\n` +
    preferredGuidance +
    'If the user declines installation or the wrapper genuinely does not support the required flags or workflow, retry this tool call to proceed.'
  )
}
