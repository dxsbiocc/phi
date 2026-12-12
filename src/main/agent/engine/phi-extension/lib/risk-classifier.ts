import { existsSync, lstatSync } from 'node:fs'
import { basename, isAbsolute, relative, sep } from 'node:path'

import {
  mergeRiskAssessments,
  type RiskAssessment,
  type RiskReasonCode
} from '../../../../../shared/tool-policy'
import { isRecord } from './common'
import { extractShellCommandPaths, stripHeredocBodiesQuoteAware } from './shell-command-parse'
import {
  protectedShellWrite,
  shellCommandChangesDirToMatchingPath,
  shellCommandWritesMatchingPath
} from './shell-protected-paths'
import {
  classifyPathTrustZone,
  collectEphemeralRoots,
  isBenignShellDevicePath,
  isEphemeralTrustPath,
  resolveCanonicalPath,
  type TrustZoneContext
} from './trust-zones'

export interface RiskClassifierOptions extends TrustZoneContext {
  readonly outsideProject?: string
  /** True when an OS-level sandbox actively enforces the filesystem boundary for this session. */
  readonly osSandboxActive?: boolean
}

const READ_ONLY_FILE_TOOLS = new Set([
  'read',
  'glob',
  'grep',
  'find',
  'ls',
  'search',
  'ast_grep',
  'inspect_dataset'
])
const WRITE_FILE_TOOLS = new Set(['write', 'edit', 'ast_edit'])
const SHELL_TOOLS = new Set(['bash', 'powershell'])

const RAW_DATA_DIR_SEGMENTS = new Set([
  'raw',
  'raw_data',
  'rawdata',
  'raw-data',
  'fastq',
  'sequencing_raw',
  '00_raw',
  '01_raw'
])

const RAW_DATA_EXTENSIONS = [
  '.fastq.gz',
  '.fq.gz',
  '.vcf.gz',
  '.ome.tif',
  '.ome.tiff',
  '.fastq',
  '.fq',
  '.bam',
  '.cram',
  '.sam',
  '.bcf',
  '.h5ad',
  '.hdf5',
  '.h5',
  '.rds',
  '.rda',
  '.rdata',
  '.loom',
  '.mzml',
  '.mzxml',
  '.nd2',
  '.czi',
  '.lif',
  '.idat',
  '.cel',
  '.ab1'
]

const PIPE_FETCHERS = new Set(['curl', 'wget', 'fetch'])
const PIPE_INTERPRETERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'python',
  'python3',
  'perl',
  'ruby',
  'node',
  'rscript'
])

const PRIVILEGE_COMMANDS = new Set(['sudo', 'su', 'doas', 'pkexec', 'systemctl', 'launchctl'])
const DESTRUCTIVE_RAW_COMMANDS = new Set(['rm', 'unlink', 'truncate', 'shred', 'mv'])
const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])

function makeRisk(
  level: RiskAssessment['level'],
  reason?: RiskReasonCode,
  summary?: string,
  targetPath?: string
): RiskAssessment {
  return {
    level,
    reasons: reason ? [reason] : [],
    ...(summary ? { summary } : {}),
    ...(targetPath ? { targetPath } : {})
  }
}

function unquoteToken(token: string): string {
  if (token.length >= 2) {
    if (
      (token.startsWith("'") && token.endsWith("'")) ||
      (token.startsWith('"') && token.endsWith('"'))
    ) {
      return token.slice(1, -1)
    }
  }
  return token
}

function chainSeparatorLength(command: string, index: number): number {
  const ch = command[index]
  const next = command[index + 1]
  if (ch === '\n' || ch === ';') return 1
  if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) return 2
  if (ch === '&' && command[index - 1] !== '>' && next !== '>') return 1
  return 0
}

/** Quote-aware split of a shell command into pipeline chains (separated by `;`, `&&`, `||`, `\n`, `&`). */
function splitCommandChains(command: string): string[] {
  const chains: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && !inSingle) {
      current += ch
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      current += ch
      continue
    }
    const sepLen = !inSingle && !inDouble ? chainSeparatorLength(command, i) : 0
    if (sepLen > 0) {
      if (current.trim()) chains.push(current.trim())
      current = ''
      i += sepLen - 1
      continue
    }
    current += ch
  }
  if (current.trim()) chains.push(current.trim())
  return chains
}

function isPipeSeparator(chain: string, index: number): boolean {
  return chain[index] === '|' && chain[index - 1] !== '>' && chain[index + 1] !== '|'
}

/** Quote-aware split of a single chain into pipe stages (`|`, not `||` or `>|`). */
function splitPipeStages(chain: string): string[] {
  const stages: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (let i = 0; i < chain.length; i += 1) {
    const ch = chain[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && !inSingle) {
      current += ch
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      current += ch
      continue
    }
    if (!inSingle && !inDouble && isPipeSeparator(chain, i)) {
      if (current.trim()) stages.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) stages.push(current.trim())
  return stages
}

/** Quote-aware tokenization of a simple shell command. */
function tokenizeSimpleCommand(stage: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && !inSingle) {
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      current += ch
      continue
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

function stripLeadingEnvAssignments(tokens: string[]): string[] {
  let idx = 0
  while (idx < tokens.length) {
    const t = tokens[idx]
    if (t === 'env' || t === 'command' || t === 'nohup' || t === 'time') {
      idx += 1
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx += 1
      continue
    }
    break
  }
  return tokens.slice(idx)
}

function commandBasename(token: string): string {
  return basename(unquoteToken(token)).toLowerCase()
}

function hasRawDataExtension(pathValue: string): boolean {
  const lower = pathValue.toLowerCase()
  return RAW_DATA_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

function hasRawDataDirectorySegment(pathValue: string): boolean {
  const segments = pathValue.split(/[\\/]/).filter(Boolean)
  // Check parent segments (and leaf segment if it is a raw data directory itself).
  return segments.some((seg) => RAW_DATA_DIR_SEGMENTS.has(seg.toLowerCase()))
}

/**
 * Determines whether a destructive/overwrite operation on `requested` targets irreplaceable
 * scientific raw data (read-only file, raw data directory, or existing raw omics/data file).
 */
export function isProtectedRawDataPath(
  requested: string,
  ctx: TrustZoneContext,
  options?: { readonly requireExistingForExtension?: boolean }
): boolean {
  if (!requested || requested.startsWith('-')) return false
  const zone = classifyPathTrustZone(requested, ctx, 'read')
  if (zone === 'ephemeral') return false

  const canonical = resolveCanonicalPath(ctx.cwd, requested, ctx.homeDir)
  // 1. Existing POSIX read-only file (`mode & 0o222 === 0`).
  try {
    if (existsSync(canonical)) {
      const stat = lstatSync(canonical)
      if (stat.isFile() && process.platform !== 'win32' && (stat.mode & 0o222) === 0) {
        return true
      }
    }
  } catch {
    // Ignore stat failures.
  }

  // 2. Located inside a raw data directory (e.g. `raw/`, `data/raw/`, `raw_data/`).
  if (hasRawDataDirectorySegment(requested)) {
    return true
  }

  // 3. Known raw scientific data file extension (only when deleting or overwriting existing file).
  if (hasRawDataExtension(requested)) {
    if (options?.requireExistingForExtension) {
      try {
        return existsSync(canonical)
      } catch {
        return false
      }
    }
    return true
  }

  return false
}

const DANGEROUS_RM_LITERALS = new Set([
  '/',
  '/*',
  '.',
  './',
  '..',
  '../',
  '~',
  '~/',
  '$HOME',
  '${HOME}',
  '*',
  './*'
])

function isDangerousRmTarget(target: string, ctx: TrustZoneContext): boolean {
  const cleaned = unquoteToken(target).trim()
  if (!cleaned) return false
  if (DANGEROUS_RM_LITERALS.has(cleaned)) return true
  // Deleting the project root or any ephemeral root directory itself (`/tmp`, `$TMPDIR`, etc.).
  const canonical = resolveCanonicalPath(ctx.cwd, cleaned, ctx.homeDir)
  const canonicalCwd = resolveCanonicalPath(ctx.cwd, '.', ctx.homeDir)
  if (canonical === canonicalCwd || canonical === sep) return true
  const ephemeralRoots = collectEphemeralRoots(ctx.extraAllowedWriteRoots)
  if (ephemeralRoots.some((root) => canonical === root)) return true

  // Recursive delete outside project/ephemeral (external_user or protected).
  const zone = classifyPathTrustZone(cleaned, ctx, 'write')
  return zone === 'external_user' || zone === 'protected'
}

function assessSimpleStageRisk(
  stage: string,
  ctx: TrustZoneContext,
  depth: number,
  osSandboxActive = false
): RiskAssessment | undefined {
  let result: RiskAssessment | undefined
  const rawTokens = tokenizeSimpleCommand(stage)
  const tokens = stripLeadingEnvAssignments(rawTokens)
  if (tokens.length === 0) return undefined

  const cmd = commandBasename(tokens[0])
  const args = tokens.slice(1)
  const unquotedArgs = args.map(unquoteToken)

  // 1. Privilege escalation & system service modification.
  if (PRIVILEGE_COMMANDS.has(cmd)) {
    result = mergeRiskAssessments(
      result,
      makeRisk('high', 'privilege_escalation', `Privilege or system command: ${cmd}`)
    )
  }
  if (
    (cmd === 'chmod' || cmd === 'chown' || cmd === 'chgrp') &&
    unquotedArgs.some((arg) => arg === '-R' || arg === '--recursive')
  ) {
    const operands = unquotedArgs.filter((arg) => !arg.startsWith('-'))
    const nonLocalTarget = operands.find((op) => {
      const zone = classifyPathTrustZone(op, ctx, 'write')
      return zone === 'protected' || zone === 'external_user'
    })
    if (nonLocalTarget) {
      result = mergeRiskAssessments(
        result,
        makeRisk(
          'high',
          'privilege_escalation',
          `Recursive permission/ownership change on ${nonLocalTarget}`,
          nonLocalTarget
        )
      )
    }
  }

  // 2. Destructive delete & disk operations.
  if (cmd === 'rm') {
    const flags = unquotedArgs.filter((a) => a.startsWith('-'))
    const operands = unquotedArgs.filter((a) => !a.startsWith('-'))
    const recursive = flags.some((f) => /^-[a-zA-Z]*[rR]/.test(f) || f === '--recursive')
    const force = flags.some((f) => /^-[a-zA-Z]*f/.test(f) || f === '--force')
    for (const op of operands) {
      if (recursive && (force || isDangerousRmTarget(op, ctx)) && isDangerousRmTarget(op, ctx)) {
        result = mergeRiskAssessments(
          result,
          makeRisk('high', 'destructive_delete', `Destructive rm on ${op}`, op)
        )
      }
      if (isProtectedRawDataPath(op, ctx)) {
        result = mergeRiskAssessments(
          result,
          makeRisk('high', 'raw_data_destructive_op', `Deleting raw/read-only data: ${op}`, op)
        )
      }
    }
  } else if (
    cmd === 'mkfs' ||
    cmd.startsWith('mkfs.') ||
    cmd === 'fdisk' ||
    cmd === 'wipefs' ||
    cmd === 'shred' ||
    (cmd === 'diskutil' && unquotedArgs[0]?.toLowerCase().startsWith('erase'))
  ) {
    result = mergeRiskAssessments(
      result,
      makeRisk('high', 'destructive_delete', `Destructive disk/file command: ${cmd}`)
    )
  } else if (cmd === 'dd') {
    const ofArg = unquotedArgs.find((a) => a.startsWith('of='))
    const ofTarget = ofArg?.slice(3)
    if (ofTarget && ofTarget !== '/dev/null') {
      const zone = classifyPathTrustZone(ofTarget, ctx, 'write')
      if (zone !== 'ephemeral') {
        result = mergeRiskAssessments(
          result,
          makeRisk('high', 'destructive_delete', `dd write target: ${ofTarget}`, ofTarget)
        )
      }
    }
  }

  // 3. Raw data destructive operations (mv, truncate, unlink, sed -i, perl -i).
  if (DESTRUCTIVE_RAW_COMMANDS.has(cmd) && cmd !== 'rm') {
    const operands = unquotedArgs.filter((a) => !a.startsWith('-'))
    for (const op of operands) {
      if (isProtectedRawDataPath(op, ctx)) {
        result = mergeRiskAssessments(
          result,
          makeRisk(
            'high',
            'raw_data_destructive_op',
            `Destructive operation (${cmd}) on raw/read-only data: ${op}`,
            op
          )
        )
      }
    }
  }
  if (
    (cmd === 'sed' || cmd === 'perl') &&
    unquotedArgs.some((a) => /^-[a-zA-Z]*i/.test(a) || a === '--in-place')
  ) {
    const operands = unquotedArgs.filter((a) => !a.startsWith('-'))
    for (const op of operands) {
      if (isProtectedRawDataPath(op, ctx, { requireExistingForExtension: true })) {
        result = mergeRiskAssessments(
          result,
          makeRisk(
            'high',
            'raw_data_destructive_op',
            `In-place edit (${cmd} -i) on raw/read-only data: ${op}`,
            op
          )
        )
      }
    }
  }

  // Check output redirections (`>`, `>|`, `1>`) targeting raw/read-only data.
  for (const match of stage.matchAll(/(?:^|[\s])(?:1|2)?>>?\|?\s*([^\s;&|<>]+)/g)) {
    const target = unquoteToken(match[1])
    if (target && !target.startsWith('/dev/')) {
      if (isProtectedRawDataPath(target, ctx, { requireExistingForExtension: true })) {
        result = mergeRiskAssessments(
          result,
          makeRisk(
            'high',
            'raw_data_destructive_op',
            `Redirection overwriting raw/read-only data: ${target}`,
            target
          )
        )
      }
    }
  }

  // 4. Shared GPU / HPC host process kill protection.
  if (cmd === 'killall' || cmd === 'pkill') {
    result = mergeRiskAssessments(
      result,
      makeRisk('high', 'shared_host_process_kill', `Broad process termination command: ${cmd}`)
    )
  } else if (cmd === 'kill') {
    const hasSigkill = unquotedArgs.some(
      (a) => a === '-9' || a === '-KILL' || a === '-SIGKILL' || a === 'KILL' || a === 'SIGKILL'
    )
    const hasBroadcastPid = unquotedArgs.some((a) => a === '-1' || a === '0')
    const targetsOnlyLastBg = unquotedArgs
      .filter((a) => !a.startsWith('-'))
      .every((a) => a === '$!' || a === '${!}')
    if (hasBroadcastPid || (hasSigkill && !targetsOnlyLastBg)) {
      result = mergeRiskAssessments(
        result,
        makeRisk('high', 'shared_host_process_kill', `Forceful process kill: ${stage.slice(0, 80)}`)
      )
    }
  }

  // 5. Unmanaged host package installations.
  const isPipInstall =
    ((cmd === 'pip' || cmd === 'pip3') && unquotedArgs[0] === 'install') ||
    ((cmd === 'python' || cmd === 'python3') &&
      unquotedArgs[0] === '-m' &&
      unquotedArgs[1] === 'pip' &&
      unquotedArgs[2] === 'install')
  if (
    isPipInstall &&
    !unquotedArgs.includes('--dry-run') &&
    !unquotedArgs.includes('--help') &&
    !unquotedArgs.includes('-h')
  ) {
    result = mergeRiskAssessments(
      result,
      makeRisk(
        'high',
        'unmanaged_host_pkg_install',
        'Unmanaged pip install (prefer Phi env_request / env_build)'
      )
    )
  } else if (
    (cmd === 'conda' || cmd === 'mamba' || cmd === 'micromamba') &&
    unquotedArgs[0] === 'install'
  ) {
    result = mergeRiskAssessments(
      result,
      makeRisk(
        'high',
        'unmanaged_host_pkg_install',
        `Unmanaged ${cmd} install (prefer Phi env_request / env_build)`
      )
    )
  } else if (
    (cmd === 'brew' && (unquotedArgs[0] === 'install' || unquotedArgs[0] === 'upgrade')) ||
    ((cmd === 'apt' || cmd === 'apt-get' || cmd === 'yum' || cmd === 'dnf') &&
      (unquotedArgs[0] === 'install' || unquotedArgs[0] === 'upgrade')) ||
    (cmd === 'pacman' && unquotedArgs.some((a) => a.startsWith('-S'))) ||
    (cmd === 'npm' &&
      (unquotedArgs[0] === 'install' || unquotedArgs[0] === 'i') &&
      (unquotedArgs.includes('-g') || unquotedArgs.includes('--global')))
  ) {
    result = mergeRiskAssessments(
      result,
      makeRisk('high', 'unmanaged_host_pkg_install', `Host package manager install: ${cmd}`)
    )
  } else if (
    (cmd === 'rscript' || cmd === 'r') &&
    /\b(?:install\.packages|BiocManager::install|remotes::install_|devtools::install_)\s*\(/.test(
      stage
    )
  ) {
    result = mergeRiskAssessments(
      result,
      makeRisk(
        'high',
        'unmanaged_host_pkg_install',
        'Unmanaged R package install (prefer Phi env_request / env_build)'
      )
    )
  }

  // 6. Irreversible remote / git actions.
  if (cmd === 'git') {
    const sub = unquotedArgs[0]
    if (
      sub === 'push' &&
      unquotedArgs.some(
        (a) =>
          a === '-f' ||
          a === '--force' ||
          a === '--force-with-lease' ||
          a.startsWith('--force-with-lease=') ||
          /^\+[^\s]/.test(a)
      )
    ) {
      result = mergeRiskAssessments(
        result,
        makeRisk('high', 'irreversible_remote_action', 'Force git push')
      )
    } else if (sub === 'reset' && unquotedArgs.includes('--hard')) {
      result = mergeRiskAssessments(
        result,
        makeRisk('high', 'irreversible_remote_action', 'Destructive git reset --hard')
      )
    } else if (
      sub === 'clean' &&
      unquotedArgs.some((a) => /^-[a-zA-Z]*f/.test(a) || a === '--force')
    ) {
      result = mergeRiskAssessments(
        result,
        makeRisk('high', 'destructive_delete', 'Destructive git clean -f')
      )
    }
  }

  // 7. Nested shell wrapper (`bash -c "..."`, `sh -c "..."`).
  if (depth < 3 && SHELL_WRAPPERS.has(cmd)) {
    const cIndex = unquotedArgs.findIndex((a) => a === '-c' || a === '-lc')
    if (cIndex >= 0 && unquotedArgs[cIndex + 1]) {
      result = mergeRiskAssessments(
        result,
        assessShellCommandRisk(unquotedArgs[cIndex + 1], ctx, depth + 1, osSandboxActive)
      )
    }
  }

  return result
}

function assessShellCommandRisk(
  command: string,
  ctx: TrustZoneContext,
  depth = 0,
  osSandboxActive = false
): RiskAssessment {
  const stripped = stripHeredocBodiesQuoteAware(command)
  let risk: RiskAssessment | undefined

  // Hard-deny protected home writes.
  const protectedWriteTarget = protectedShellWrite(stripped)
  if (protectedWriteTarget) {
    risk = mergeRiskAssessments(
      risk,
      makeRisk(
        'hard_deny',
        'protected_write',
        `Protected path write: ${protectedWriteTarget}`,
        protectedWriteTarget
      )
    )
  }

  // Detect command-substitution / process-substitution remote pipe-to-shell patterns.
  if (
    /\b(?:sh|bash|zsh|dash|python3?|perl|ruby|node)\b[^;\n]*(?:<\(\s*(?:curl|wget)\b|\$\(\s*(?:curl|wget)\b)/.test(
      stripped
    )
  ) {
    risk = mergeRiskAssessments(
      risk,
      makeRisk('high', 'pipe_to_shell', 'Remote script execution via command/process substitution')
    )
  }

  for (const chain of splitCommandChains(stripped)) {
    const stages = splitPipeStages(chain)
    if (isPipeFetchToInterpreter(stages)) {
      risk = mergeRiskAssessments(
        risk,
        makeRisk('high', 'pipe_to_shell', 'Piping remote download directly into interpreter')
      )
    }

    for (const stage of stages) {
      risk = mergeRiskAssessments(risk, assessSimpleStageRisk(stage, ctx, depth, osSandboxActive))
    }
  }

  risk = mergeRiskAssessments(risk, assessShellTrustZoneRisk(stripped, ctx, osSandboxActive))

  return risk ?? makeRisk('moderate')
}

function isPipeFetchToInterpreter(stages: readonly string[]): boolean {
  if (stages.length < 2) return false
  const firstTokens = stripLeadingEnvAssignments(tokenizeSimpleCommand(stages[0]))
  const firstCmd = firstTokens[0] ? commandBasename(firstTokens[0]) : ''
  if (!PIPE_FETCHERS.has(firstCmd)) return false
  return stages.slice(1).some((stage) => {
    const t = stripLeadingEnvAssignments(tokenizeSimpleCommand(stage))
    const c = t[0] ? commandBasename(t[0]) : ''
    return PIPE_INTERPRETERS.has(c)
  })
}

const NON_RELATIVE_ENV_PREFIX_RE = /^\$\{?(?:HOME|TMPDIR|TMP|TEMP)\}?(?:\/|\\|$)/

function isRelativeShellWriteTarget(word: string): boolean {
  if (!word || word === '-') return false
  if (isAbsolute(word) || word.startsWith('~')) return false
  if (NON_RELATIVE_ENV_PREFIX_RE.test(word) || /^[A-Za-z]:[\\/]/.test(word)) return false
  return !isBenignShellDevicePath(word, 'write')
}

function hasRelativeShellWrite(stripped: string): boolean {
  return Boolean(shellCommandWritesMatchingPath(stripped, isRelativeShellWriteTarget))
}

function findZoneWriteOrCdTarget(
  stripped: string,
  matcher: (word: string) => boolean,
  relativeWrite: boolean
): string | undefined {
  return (
    shellCommandWritesMatchingPath(stripped, matcher) ??
    (relativeWrite ? shellCommandChangesDirToMatchingPath(stripped, matcher) : undefined)
  )
}

function assessShellTrustZoneRisk(
  stripped: string,
  ctx: TrustZoneContext,
  osSandboxActive = false
): RiskAssessment | undefined {
  let risk: RiskAssessment | undefined
  const isZone =
    (target: ReturnType<typeof classifyPathTrustZone>) =>
    (word: string): boolean =>
      classifyPathTrustZone(word, ctx, 'write') === target

  const sharedWrite =
    shellCommandWritesMatchingPath(stripped, isZone('shared_reference')) ??
    shellCommandChangesDirToMatchingPath(stripped, isZone('shared_reference'))
  if (sharedWrite) {
    risk = mergeRiskAssessments(
      risk,
      makeRisk(
        'hard_deny',
        'shared_reference_mutation',
        `Shared reference write: ${sharedWrite}`,
        sharedWrite
      )
    )
  }
  const relativeWrite = hasRelativeShellWrite(stripped)
  const managedWrite = findZoneWriteOrCdTarget(stripped, isZone('managed_runtime'), relativeWrite)
  if (managedWrite) {
    risk = mergeRiskAssessments(
      risk,
      makeRisk(
        'hard_deny',
        'managed_runtime_mutation',
        `Managed runtime write: ${managedWrite}`,
        managedWrite
      )
    )
  }
  const protWrite = findZoneWriteOrCdTarget(stripped, isZone('protected'), relativeWrite)
  if (protWrite) {
    risk = mergeRiskAssessments(
      risk,
      makeRisk('hard_deny', 'protected_write', `Protected path write: ${protWrite}`, protWrite)
    )
  }
  const externalWrite = shellCommandWritesMatchingPath(stripped, isZone('external_user'))
  if (externalWrite) {
    risk = mergeRiskAssessments(
      risk,
      makeRisk(
        'high',
        'external_user_write',
        `Writing outside project: ${externalWrite}`,
        externalWrite
      )
    )
  }
  // When an OS-level sandbox actively enforces the filesystem boundary, skip the
  // low-confidence `cd external && <any write>` heuristic (which false-positives on
  // multi-step commands that inspect an external dir and write back inside the project)
  // and let the kernel enforce writes after cd; explicit external writes above still prompt.
  const externalCd = osSandboxActive
    ? undefined
    : shellCommandChangesDirToMatchingPath(stripped, isZone('external_user'))
  if (
    externalCd &&
    shellCommandWritesMatchingPath(
      stripped,
      (word) =>
        !isBenignShellDevicePath(word, 'write') &&
        !(
          isAbsolute(word) &&
          isEphemeralTrustPath(ctx.cwd, word, ctx.extraAllowedWriteRoots, ctx.homeDir)
        )
    )
  ) {
    risk = mergeRiskAssessments(
      risk,
      makeRisk(
        'high',
        'external_user_write',
        `Modifying files after cd into external directory: ${externalCd}`,
        externalCd
      )
    )
  }
  for (const extractedPath of extractShellCommandPaths(stripped)) {
    if (classifyPathTrustZone(extractedPath, ctx, 'read') === 'protected') {
      risk = mergeRiskAssessments(
        risk,
        makeRisk(
          'high',
          'protected_read',
          `Reading protected path: ${extractedPath}`,
          extractedPath
        )
      )
    }
  }
  return risk
}

function assessFileWritePathRisk(p: string, ctx: TrustZoneContext): RiskAssessment | undefined {
  const zone = classifyPathTrustZone(p, ctx, 'write')
  if (zone === 'protected')
    return makeRisk('hard_deny', 'protected_write', `Protected path write: ${p}`, p)
  if (zone === 'shared_reference') {
    return makeRisk('hard_deny', 'shared_reference_mutation', `Shared reference write: ${p}`, p)
  }
  if (zone === 'managed_runtime') {
    return makeRisk('hard_deny', 'managed_runtime_mutation', `Managed runtime write: ${p}`, p)
  }
  if (zone === 'external_user') {
    return makeRisk('high', 'external_user_write', `Writing outside project: ${p}`, p)
  }
  if (zone === 'project' && isProtectedRawDataPath(p, ctx, { requireExistingForExtension: true })) {
    return makeRisk('high', 'raw_data_destructive_op', `Overwriting raw/read-only data: ${p}`, p)
  }
  return undefined
}

function collectFileToolPaths(input: unknown, outsideProject?: string): string[] {
  const paths: string[] = []
  if (isRecord(input)) {
    for (const key of ['path', 'file_path']) {
      const value = input[key]
      if (typeof value === 'string' && value.length > 0 && !value.startsWith('xd://')) {
        paths.push(value)
      }
    }
    const extraPaths = Array.isArray(input.paths) ? input.paths : []
    for (const item of extraPaths) {
      if (typeof item === 'string' && item.length > 0) paths.push(item)
    }
  }
  if (outsideProject && !paths.includes(outsideProject)) {
    paths.push(outsideProject)
  }
  return paths
}

function assessShellCwdRisk(
  cwd: string,
  command: unknown,
  ctx: TrustZoneContext
): RiskAssessment | undefined {
  const cwdZone = classifyPathTrustZone(cwd, ctx, 'write')
  const hasRelWrite =
    typeof command === 'string' && hasRelativeShellWrite(stripHeredocBodiesQuoteAware(command))
  if (cwdZone === 'shared_reference') {
    return makeRisk(
      'hard_deny',
      'shared_reference_mutation',
      `Shell cwd in shared reference: ${cwd}`,
      cwd
    )
  }
  if (cwdZone === 'managed_runtime' && hasRelWrite) {
    return makeRisk(
      'hard_deny',
      'managed_runtime_mutation',
      `Writing inside managed runtime cwd: ${cwd}`,
      cwd
    )
  }
  if (cwdZone === 'protected') {
    return hasRelWrite
      ? makeRisk('hard_deny', 'protected_write', `Writing inside protected cwd: ${cwd}`, cwd)
      : makeRisk('high', 'protected_read', `Shell cwd in protected path: ${cwd}`, cwd)
  }
  if (cwdZone === 'external_user' && hasRelWrite) {
    return makeRisk('high', 'external_user_write', `Writing inside external cwd: ${cwd}`, cwd)
  }
  if (cwdZone === 'project' && hasRelWrite) {
    const projectRelCwd = relative(
      resolveCanonicalPath(ctx.cwd, '.', ctx.homeDir),
      resolveCanonicalPath(ctx.cwd, cwd, ctx.homeDir)
    )
    if (projectRelCwd && hasRawDataDirectorySegment(projectRelCwd)) {
      return makeRisk(
        'high',
        'raw_data_destructive_op',
        `Modifying files inside raw data cwd: ${cwd}`,
        cwd
      )
    }
  }
  return undefined
}

function assessShellToolRisk(
  input: unknown,
  ctx: TrustZoneContext,
  outsideProject?: string,
  osSandboxActive = false
): RiskAssessment {
  let risk: RiskAssessment | undefined
  if (isRecord(input) && typeof input.cwd === 'string' && input.cwd.length > 0) {
    risk = mergeRiskAssessments(risk, assessShellCwdRisk(input.cwd, input.command, ctx))
  }
  if (isRecord(input) && typeof input.command === 'string') {
    risk = mergeRiskAssessments(
      risk,
      assessShellCommandRisk(input.command, ctx, 0, osSandboxActive)
    )
  }
  if (outsideProject && classifyPathTrustZone(outsideProject, ctx, 'read') === 'protected') {
    risk = mergeRiskAssessments(
      risk,
      makeRisk(
        'high',
        'protected_read',
        `Accessing protected path: ${outsideProject}`,
        outsideProject
      )
    )
  }
  return risk ?? makeRisk('moderate')
}

/**
 * Classifies a tool call into a structured `RiskAssessment` (`safe` | `moderate` | `high` | `hard_deny`)
 * using trust zones, scientific raw-data protection, and deterministic shell/file risk rules.
 */
export function assessToolCallRisk(
  toolName: string,
  input: unknown,
  options: RiskClassifierOptions
): RiskAssessment {
  const ctx: TrustZoneContext = {
    cwd: options.cwd,
    agentDir: options.agentDir,
    sharedRoots: options.sharedRoots,
    extraAllowedWriteRoots: options.extraAllowedWriteRoots,
    homeDir: options.homeDir
  }

  // 1. Read-only file tools.
  if (READ_ONLY_FILE_TOOLS.has(toolName)) {
    let risk: RiskAssessment | undefined
    for (const p of collectFileToolPaths(input, options.outsideProject)) {
      const zone = classifyPathTrustZone(p, ctx, 'read')
      if (zone === 'protected') {
        risk = mergeRiskAssessments(
          risk,
          makeRisk('high', 'protected_read', `Reading protected path: ${p}`, p)
        )
      }
    }
    return risk ?? makeRisk('safe')
  }

  // 2. File write/edit tools.
  if (WRITE_FILE_TOOLS.has(toolName)) {
    let risk: RiskAssessment | undefined
    for (const p of collectFileToolPaths(input, options.outsideProject)) {
      risk = mergeRiskAssessments(risk, assessFileWritePathRisk(p, ctx))
    }
    return risk ?? makeRisk('moderate')
  }

  // 3. Shell tools (`bash` / `powershell`).
  // Only `bash` is filesystem-sandboxed by Seatbelt/bwrap; keep `powershell` strictly checked.
  if (SHELL_TOOLS.has(toolName)) {
    return assessShellToolRisk(
      input,
      ctx,
      options.outsideProject,
      options.osSandboxActive === true && toolName === 'bash'
    )
  }

  // 4. Other tools with an outsideProject path (e.g. `eval` or custom tools).
  if (options.outsideProject) {
    const readZone = classifyPathTrustZone(options.outsideProject, ctx, 'read')
    if (readZone === 'protected') {
      return makeRisk(
        'high',
        'protected_read',
        `Accessing protected path: ${options.outsideProject}`,
        options.outsideProject
      )
    }
  }

  return makeRisk('moderate')
}
