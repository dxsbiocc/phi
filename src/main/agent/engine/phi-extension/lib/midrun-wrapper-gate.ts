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

function lastPathBasename(raw: string): string {
  const slash = raw.lastIndexOf('/')
  const backslash = raw.lastIndexOf('\\')
  const cut = slash > backslash ? slash : backslash
  return cut >= 0 ? raw.slice(cut + 1) : raw
}

function normalizeCommandBasename(raw: string): string {
  const base = lastPathBasename(raw).toLowerCase()
  return base.includes('.') ? base.replace(TOOL_SCRIPT_SUFFIX_RE, '') : base
}

function hasBasenameExpansion(unquoted: string): boolean {
  if (!unquoted.includes('$') && !unquoted.includes('`')) return false
  const base = lastPathBasename(unquoted)
  return base.includes('$') || base.includes('`')
}

function isAsciiWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || (code >= 10 && code <= 13)
}

function isShellWhitespaceAt(text: string, idx: number): boolean {
  const code = text.charCodeAt(idx)
  return code <= 127 ? isAsciiWhitespaceCode(code) : /\s/.test(text[idx]!)
}

function isHeredocIdentCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 /* _ */ ||
    code === 46 /* . */ ||
    code === 45 /* - */
  )
}

function parseHeredocTag(
  line: string,
  hashPos: number
): { delimiter: string; allowTabs: boolean } | undefined {
  let pos = hashPos + 2
  const allowTabs = line.charCodeAt(pos) === 45 /* - */
  if (allowTabs) pos += 1
  while (pos < line.length && (line.charCodeAt(pos) === 32 || line.charCodeAt(pos) === 9)) {
    pos += 1
  }
  const qCode = line.charCodeAt(pos)
  const quote = qCode === 39 || qCode === 34 ? qCode : 0
  if (quote !== 0) pos += 1
  const start = pos
  while (pos < line.length) {
    const cur = line.charCodeAt(pos)
    const atEnd = quote !== 0 ? cur === quote : !isHeredocIdentCode(cur)
    if (atEnd) break
    pos += 1
  }
  const delimiter = line.slice(start, pos)
  return delimiter ? { delimiter, allowTabs } : undefined
}

function findHeredocStart(line: string): { delimiter: string; allowTabs: boolean } | undefined {
  if (!line.includes('<<')) return undefined
  let quote = 0 // 0 = none, 39 = ', 34 = "
  for (let i = 0; i < line.length; i += 1) {
    const code = line.charCodeAt(i)
    if (quote !== 39 && code === 92 /* \ */) {
      i += 1
      continue
    }
    if (code === 39 && quote !== 34) {
      quote = quote === 39 ? 0 : 39
      continue
    }
    if (code === 34 && quote !== 39) {
      quote = quote === 34 ? 0 : 34
      continue
    }
    if (quote !== 0) continue
    if (code === 35 /* # */) break
    if (code !== 60 /* < */ || line.charCodeAt(i + 1) !== 60) continue
    if (line.charCodeAt(i + 2) === 60) {
      i += 2
      continue
    }
    const found = parseHeredocTag(line, i)
    if (found) return found
  }
  return undefined
}

function stripHeredocs(command: string): string {
  if (!command.includes('<<')) return command
  const lines = command.split(/\r?\n/)
  const kept: string[] = []
  let active: { delimiter: string; allowTabs: boolean } | undefined
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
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

function segmentDelimiterAdvanceCode(script: string, index: number, code: number): number {
  if (code === 10 /* \n */ || code === 59 /* ; */) return 1
  if (code === 124 /* | */) return script.charCodeAt(index + 1) === 124 ? 2 : 1
  if (code === 38 /* & */ && script.charCodeAt(index + 1) === 38) return 2
  return 0
}

/**
 * Zero-concat slice scanner for shell command segments.
 * Because inline `#` comments always run to `\n` (which terminates the segment),
 * every segment is a contiguous slice `[segStart, segEnd)` of `script`.
 */
function splitCommandSegments(script: string): string[] {
  const segments: string[] = []
  const len = script.length
  let segStart = 0
  let quote = 0 // 0 = none, 39 = ', 34 = "
  let inComment = false

  const flushSlice = (endExclusive: number): void => {
    let s = segStart
    let e = endExclusive
    while (s < e && isShellWhitespaceAt(script, s)) s += 1
    while (e > s && isShellWhitespaceAt(script, e - 1)) e -= 1
    if (e > s) segments.push(script.slice(s, e))
  }

  for (let i = 0; i < len; i += 1) {
    const code = script.charCodeAt(i)
    if (inComment) {
      if (code === 10 /* \n */) {
        inComment = false
        segStart = i + 1
      }
      continue
    }
    if (quote === 0) {
      if (code === 35 /* # */ && (i === segStart || isShellWhitespaceAt(script, i - 1))) {
        flushSlice(i)
        inComment = true
        continue
      }
      const delim = segmentDelimiterAdvanceCode(script, i, code)
      if (delim > 0) {
        flushSlice(i)
        i += delim - 1
        segStart = i + 1
        continue
      }
    }
    if (quote !== 39 && code === 92 /* \ */) {
      i += 1
      continue
    }
    if (code === 39 && quote !== 34) {
      quote = quote === 39 ? 0 : 39
    } else if (code === 34 && quote !== 39) {
      quote = quote === 34 ? 0 : 34
    }
  }
  if (!inComment && segStart < len) {
    flushSlice(len)
  }
  return segments
}

interface ParsedBashToken {
  raw: string
  unquoted: string
  hasExpansion: boolean
}

/**
 * Fast slice-first bash segment tokenizer.
 * Uses direct `segment.slice(tokStart, i)` with zero per-character string concatenation
 * whenever a token has no quotes or backslash escapes (95%+ of shell tokens).
 */
function tokenizeCommandSegment(segment: string): ParsedBashToken[] {
  const tokens: ParsedBashToken[] = []
  const len = segment.length
  let i = 0

  while (i < len) {
    while (i < len && isShellWhitespaceAt(segment, i)) i += 1
    if (i >= len) break

    const tokStart = i
    let fastEnd = i
    let complex = false
    while (fastEnd < len) {
      const code = segment.charCodeAt(fastEnd)
      if (code <= 127 ? isAsciiWhitespaceCode(code) : /\s/.test(segment[fastEnd]!)) {
        break
      }
      if (code === 92 /* \ */ || code === 39 /* ' */ || code === 34 /* " */) {
        complex = true
        break
      }
      fastEnd += 1
    }

    if (!complex) {
      const slice = segment.slice(tokStart, fastEnd)
      const hasExpansion =
        (slice.includes('$') || slice.includes('`')) &&
        (hasBasenameExpansion(slice) || slice.includes('$(') || slice.includes('`'))
      tokens.push({ raw: slice, unquoted: slice, hasExpansion })
      i = fastEnd
      continue
    }

    let unquoted = segment.slice(tokStart, fastEnd)
    let inSingle = false
    let inDouble = false
    let escaped = false
    let j = fastEnd
    while (j < len) {
      const code = segment.charCodeAt(j)
      if (escaped) {
        unquoted += segment[j]!
        escaped = false
        j += 1
        continue
      }
      if (!inSingle && code === 92 /* \ */) {
        escaped = true
        j += 1
        continue
      }
      if (!inDouble && code === 39 /* ' */) {
        inSingle = !inSingle
        j += 1
        continue
      }
      if (!inSingle && code === 34 /* " */) {
        inDouble = !inDouble
        j += 1
        continue
      }
      if (!inSingle && !inDouble && isShellWhitespaceAt(segment, j)) {
        break
      }
      unquoted += segment[j]!
      j += 1
    }
    const raw = segment.slice(tokStart, j)
    const hasExpansion =
      (unquoted.includes('$') || unquoted.includes('`')) &&
      (hasBasenameExpansion(unquoted) || unquoted.includes('$(') || unquoted.includes('`'))
    tokens.push({ raw, unquoted, hasExpansion })
    i = j
  }

  return tokens
}

function isAllAsciiDigits(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i)
    if (c < 48 || c > 57) return false
  }
  return value.length > 0
}

function isUsableExecutableTerm(name: string): boolean {
  if (!name || name.charCodeAt(0) === 45 /* - */ || isAllAsciiDigits(name)) return false
  if (COMMON_SHELL_UTILITIES.has(name)) return false
  if (
    name.charCodeAt(0) === 112 /* p */ &&
    (name.startsWith('python') || name.startsWith('pip')) &&
    PYTHON_OR_PIP_BIN_RE.test(name)
  ) {
    return false
  }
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
    const arg = tokens[i]!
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
    const next = tokens[idx]!
    if (next.unquoted === '--') {
      idx += 1
      break
    }
    if (next.unquoted.startsWith('-')) {
      idx += WRAPPER_VALUE_FLAGS.has(next.unquoted) ? 2 : 1
      continue
    }
    if (wrapper === 'env' && next.raw.includes('=') && ENV_ASSIGNMENT_RE.test(next.raw)) {
      idx += 1
      continue
    }
    break
  }
  if (
    wrapper === 'timeout' &&
    idx < tokens.length &&
    /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[idx]!.unquoted)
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
    const arg = tokens[i]!.unquoted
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
  while (idx < tokens.length && tokens[idx]!.unquoted.startsWith('-')) {
    const flag = tokens[idx]!.unquoted
    if (flag.includes('v') || flag.includes('V')) inspectMode = true
    idx += 1
  }
  return { nextIdx: idx, inspectMode }
}

function looksLikeRedirectionStart(raw: string): boolean {
  const c0 = raw.charCodeAt(0)
  return c0 === 62 /* > */ || c0 === 60 /* < */ || c0 === 38 /* & */ || (c0 >= 48 && c0 <= 57)
}

function skipPrefixTokens(tokens: readonly ParsedBashToken[], startIdx: number): number {
  let idx = startIdx
  while (idx < tokens.length) {
    const tok = tokens[idx]!
    if (looksLikeRedirectionStart(tok.raw) && REDIRECTION_PREFIX_RE.test(tok.raw)) {
      idx += STANDALONE_REDIRECTION_RE.test(tok.raw) ? 2 : 1
    } else if (tok.raw.includes('=') && ENV_ASSIGNMENT_RE.test(tok.raw)) {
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
    const arg = tokens[idx]!
    if (looksLikeRedirectionStart(arg.raw) && REDIRECTION_PREFIX_RE.test(arg.raw)) {
      idx += STANDALONE_REDIRECTION_RE.test(arg.raw) ? 2 : 1
      continue
    }
    if (arg.unquoted.startsWith('-')) {
      idx += NEXTFLOW_GLOBAL_VALUE_FLAGS.has(arg.unquoted) ? 2 : 1
      continue
    }
    break
  }
  if (idx >= tokens.length || tokens[idx]!.unquoted !== 'run') return undefined
  idx += 1
  while (idx < tokens.length) {
    const arg = tokens[idx]!
    if (looksLikeRedirectionStart(arg.raw) && REDIRECTION_PREFIX_RE.test(arg.raw)) {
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
    const treeKind = treeMatch[1]!.toLowerCase()
    const provider = treeMatch[2]!.toLowerCase()
    const rest = treeMatch[3]!.replace(/\.nf$/i, '').toLowerCase()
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
  const slug = slugifyNextflowComponent(flatTreeMatch[2]!.replace(/\.nf$/i, ''))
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
  const provider = hubMatch[1]!.toLowerCase()
  const slug = slugifyNextflowComponent(hubMatch[2]!)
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
  const fileStem = endedWithNf ? lastPathBasename(resolved).replace(/\.nf$/i, '').toLowerCase() : ''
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

  const fallback = slugifyNextflowComponent(lastPathBasename(componentBase).toLowerCase())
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
  const cleaned = dir.includes('\\') ? dir.replace(/\\/g, '/') : dir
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
    const arg = tokens[i]!
    if (looksLikeRedirectionStart(arg.raw) && REDIRECTION_PREFIX_RE.test(arg.raw)) {
      if (STANDALONE_REDIRECTION_RE.test(arg.raw)) i += 1
      continue
    }
    if (arg.unquoted === '--') return tokens[i + 1]?.unquoted
    if (arg.unquoted.startsWith('-')) continue
    return arg.unquoted
  }
  return undefined
}

const CONTAINER_RUN_BINS = new Set(['docker', 'podman'])
const APPTAINER_BINS = new Set(['apptainer', 'singularity'])
const CONDA_RUN_BINS = new Set(['micromamba', 'conda', 'mamba'])
const EMPTY_FLAG_SET: ReadonlySet<string> = new Set()

const CONTAINER_GLOBAL_VALUE_FLAGS = new Set(['-H', '--host', '--context', '--config'])
const CONTAINER_RUN_VALUE_FLAGS = new Set(
  '-v --volume -w --workdir -e --env --env-file -u --user --name --entrypoint -p --publish --cpus -m --memory --memory-swap --network --net --platform --mount --gpus --ipc --shm-size --add-host --ulimit -l --label -h --hostname --security-opt --cap-add --cap-drop --device --tmpfs --log-driver --log-opt --restart --pull'.split(
    ' '
  )
)
const APPTAINER_VALUE_FLAGS = new Set(
  '-B --bind --pwd --env --env-file -H --home -W --workdir --overlay -S --scratch --mount'.split(
    ' '
  )
)
const CONDA_RUN_VALUE_FLAGS = new Set('-p --prefix -n --name -r --root-prefix --cwd'.split(' '))

function skipFlagsUntilPositional(
  tokens: readonly ParsedBashToken[],
  startIdx: number,
  valueFlags: ReadonlySet<string>
): number {
  let idx = startIdx
  while (idx < tokens.length) {
    const arg = tokens[idx]!
    if (looksLikeRedirectionStart(arg.raw) && REDIRECTION_PREFIX_RE.test(arg.raw)) {
      idx += STANDALONE_REDIRECTION_RE.test(arg.raw) ? 2 : 1
      continue
    }
    if (arg.unquoted === '--') return idx + 1
    if (arg.unquoted.startsWith('-')) {
      idx += !arg.unquoted.includes('=') && valueFlags.has(arg.unquoted) ? 2 : 1
      continue
    }
    break
  }
  return idx
}

function advancePastContainerOrEnvRunner(
  tokens: readonly ParsedBashToken[],
  bin: string,
  startIdx: number
): number | undefined {
  const isContainer = CONTAINER_RUN_BINS.has(bin)
  const isApptainer = APPTAINER_BINS.has(bin)
  const isConda = CONDA_RUN_BINS.has(bin)
  if (!isContainer && !isApptainer && !isConda) return undefined

  const globalFlags = isContainer
    ? CONTAINER_GLOBAL_VALUE_FLAGS
    : isConda
      ? CONDA_RUN_VALUE_FLAGS
      : EMPTY_FLAG_SET
  const subIdx = skipFlagsUntilPositional(tokens, startIdx + 1, globalFlags)
  const sub = tokens[subIdx]?.unquoted
  if (isConda ? sub !== 'run' : sub !== 'run' && sub !== 'exec') return undefined

  const subFlags = isContainer
    ? CONTAINER_RUN_VALUE_FLAGS
    : isApptainer
      ? APPTAINER_VALUE_FLAGS
      : CONDA_RUN_VALUE_FLAGS
  const posIdx = skipFlagsUntilPositional(tokens, subIdx + 1, subFlags)
  // Container/apptainer runners take an image/container positional argument before the inner command.
  const innerIdx = isConda ? posIdx : posIdx + 1
  return innerIdx < tokens.length ? innerIdx : undefined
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
    const tok = tokens[idx]!
    const lower = normalizeCommandBasename(tok.unquoted)
    if (SHELL_SKIP_SEGMENTS.has(lower)) return
    if (COMMAND_WRAPPER_TOOLS.has(lower)) {
      idx = advancePastWrapper(tokens, lower, idx)
      continue
    }
    if (CONTAINER_RUN_BINS.has(lower) || APPTAINER_BINS.has(lower) || CONDA_RUN_BINS.has(lower)) {
      const innerIdx = advancePastContainerOrEnvRunner(tokens, lower, idx)
      if (innerIdx !== undefined) {
        idx = innerIdx
        continue
      }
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
  const segments = splitCommandSegments(stripHeredocs(command))
  for (let i = 0; i < segments.length; i += 1) {
    extractSegmentCommandTerms(
      tokenizeCommandSegment(segments[i]!),
      pushTerm,
      pushExactTerm,
      depth,
      state
    )
  }
}

const MAX_CACHEABLE_BASH_COMMAND_LENGTH = 4096
const MAX_BASH_TERM_CACHE_ENTRIES = 256
let hotBashTermsCache = new Map<string, readonly string[]>()
let warmBashTermsCache = new Map<string, readonly string[]>()

/**
 * Extract normalized candidate bioinformatics command/tool basenames from a `bash` command string.
 * Strips heredocs, skips shell builtins/utilities and dynamic basenames, inspects nested `sh -c`,
 * inspects `which`/`command -v`/`type` targets, and extracts wrapper identities from `nextflow run`.
 */
export function extractBashCommandTerms(command: string): string[] {
  if (typeof command !== 'string' || !command) return []
  const cacheable = command.length <= MAX_CACHEABLE_BASH_COMMAND_LENGTH
  if (cacheable) {
    const hot = hotBashTermsCache.get(command)
    if (hot !== undefined) return hot.slice()
    const warm = warmBashTermsCache.get(command)
    if (warm !== undefined) {
      if (hotBashTermsCache.size >= MAX_BASH_TERM_CACHE_ENTRIES) {
        warmBashTermsCache = hotBashTermsCache
        hotBashTermsCache = new Map()
      }
      hotBashTermsCache.set(command, warm)
      return warm.slice()
    }
  }

  if (!command.trim()) {
    if (cacheable) {
      if (hotBashTermsCache.size >= MAX_BASH_TERM_CACHE_ENTRIES) {
        warmBashTermsCache = hotBashTermsCache
        hotBashTermsCache = new Map()
      }
      hotBashTermsCache.set(command, [])
    }
    return []
  }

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

  if (cacheable) {
    if (hotBashTermsCache.size >= MAX_BASH_TERM_CACHE_ENTRIES) {
      warmBashTermsCache = hotBashTermsCache
      hotBashTermsCache = new Map()
    }
    hotBashTermsCache.set(command, terms.slice())
  }
  return terms
}
