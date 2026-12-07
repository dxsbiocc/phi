import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'

import {
  LOCAL_RESOURCE_HOST_ID,
  type HostStorageProbeResult,
  type ReadOnlyReferenceRootProbe,
  type StorageProbeCandidate,
  type StorageWriteCapacityStatus
} from '../../../shared/sharedReferenceTypes'
import { shellQuote, type RemoteSshSession } from '../wrappers/remote-ssh-session'

export const STORAGE_PROBE_START_SENTINEL = '__PHI_STORAGE_PROBE_V1_BEGIN__'
export const STORAGE_PROBE_END_SENTINEL = '__PHI_STORAGE_PROBE_V1_END__'

/** Warn when `$HOME` has less than 50 GiB free, since genomes/indexes can exhaust home quota. */
export const HOME_LOW_SPACE_WARNING_BYTES = 50 * 1024 * 1024 * 1024

const SHARED_FS_PATTERN =
  /^(?:fuse\.)?(?:lustre|gpfs|nfs4?|beegfs|ceph(?:fs)?|panfs|glusterfs|wekafs)$/i
const VOLATILE_PATH_OR_SOURCE_PATTERN = /scratch|\/tmp\b/i
const VALID_CAPACITY_STATUSES = new Set<StorageWriteCapacityStatus>([
  'ok',
  'quota-exceeded',
  'no-space',
  'read-only',
  'unknown'
])

const WELL_KNOWN_READ_ONLY_ROOTS = [
  '/shared/igenomes',
  '/data/igenomes',
  '/cvmfs/data.galaxyproject.org',
  '/refdata'
] as const

const READ_ONLY_ENV_VARS = ['IGENOMES_BASE', 'REFDATA', 'GENOMES'] as const

const REMOTE_STORAGE_PROBE_SCRIPT_TEMPLATE = [
  '#!/bin/sh',
  'LC_ALL=C',
  'export LC_ALL',
  '',
  'phi_probe_dir=',
  'phi_probe_file=',
  'phi_probe_seq=0',
  'phi_seen_candidates="',
  '"',
  'phi_seen_readonly="',
  '"',
  '',
  'phi_cleanup() {',
  '  if test -n "$phi_probe_file"; then rm -f "$phi_probe_file" 2>/dev/null; fi',
  '  if test -n "$phi_probe_dir"; then rmdir "$phi_probe_dir" 2>/dev/null; fi',
  '}',
  'trap phi_cleanup 0',
  "trap 'phi_cleanup; exit 1' 1 2 3 15",
  '',
  'phi_classify_error() {',
  "  phi_err_lower=$(printf '%s' \"$1\" | tr '[:upper:]' '[:lower:]')",
  '  case "$phi_err_lower" in',
  '    *"disk quota exceeded"*|*edquot*|*quota*exceeded*) printf \'%s\' quota-exceeded ;;',
  '    *"no space left on device"*|*enospc*) printf \'%s\' no-space ;;',
  '    *"read-only file system"*|*erofs*) printf \'%s\' read-only ;;',
  "    *) printf '%s' unknown ;;",
  '  esac',
  '}',
  '',
  'phi_normalize_path() {',
  '  phi_raw=$1',
  '  case "$phi_raw" in',
  '    "") return 1 ;;',
  '    "~")',
  '      case "$HOME" in /*) phi_raw=$HOME ;; *) return 1 ;; esac',
  '      ;;',
  '    "~/"*)',
  '      case "$HOME" in /*) phi_raw=$HOME/${phi_raw#~/} ;; *) return 1 ;; esac',
  '      ;;',
  '    /*) ;;',
  '    *) return 1 ;;',
  '  esac',
  '  while test "$phi_raw" != / && test "${phi_raw%/}" != "$phi_raw"; do',
  '    phi_raw=${phi_raw%/}',
  '  done',
  '  phi_norm=$phi_raw',
  '  return 0',
  '}',
  '',
  'phi_probe_candidate() {',
  '  phi_source=$1',
  '  phi_input=$2',
  '  phi_normalize_path "$phi_input" || return 0',
  '  phi_target=$phi_norm',
  '',
  '  if test -e "$phi_target" && ! test -d "$phi_target"; then',
  '    return 0',
  '  fi',
  '',
  '  phi_ancestor=$phi_target',
  '  phi_suffix=',
  '  while ! test -d "$phi_ancestor"; do',
  '    phi_comp=${phi_ancestor##*/}',
  '    if test -n "$phi_comp" && test "$phi_comp" != .; then',
  '      phi_suffix=/$phi_comp$phi_suffix',
  '    fi',
  '    phi_parent=${phi_ancestor%/*}',
  '    test -n "$phi_parent" || phi_parent=/',
  '    if test "$phi_parent" = "$phi_ancestor"; then return 0; fi',
  '    phi_ancestor=$phi_parent',
  '  done',
  '',
  '  phi_canon=$(CDPATH= cd -P "$phi_ancestor" 2>/dev/null && pwd -P)',
  '  test -n "$phi_canon" || return 0',
  '  if test "$phi_canon" = / && test -n "$phi_suffix"; then',
  '    phi_expanded=$phi_suffix',
  '  else',
  '    phi_expanded=$phi_canon$phi_suffix',
  '  fi',
  '  while test "$phi_expanded" != / && test "${phi_expanded%/}" != "$phi_expanded"; do',
  '    phi_expanded=${phi_expanded%/}',
  '  done',
  '',
  '  case "$phi_seen_candidates" in',
  '    *"',
  '$phi_expanded',
  '"*) return 0 ;;',
  '  esac',
  '  phi_seen_candidates="${phi_seen_candidates}${phi_expanded}',
  '"',
  '',
  '  phi_fs_type=unknown',
  '  phi_avail_kib=unknown',
  '  phi_df_ptk=$(LC_ALL=C df -PTk "$phi_canon" 2>/dev/null | awk \'NR > 1 { fs=$2; avail=$5 } END { if (avail ~ /^[0-9]+$/) printf "%s\\t%s", fs, avail }\')',
  '  if test -n "$phi_df_ptk"; then',
  '    phi_fs_type=${phi_df_ptk%%	*}',
  '    phi_avail_kib=${phi_df_ptk#*	}',
  '  else',
  '    phi_avail_kib=$(LC_ALL=C df -Pk "$phi_canon" 2>/dev/null | awk \'NR > 1 { avail=$4 } END { if (avail ~ /^[0-9]+$/) print avail }\')',
  '    test -n "$phi_avail_kib" || phi_avail_kib=unknown',
  '    phi_stat_fs=$(stat -f -c %T "$phi_canon" 2>/dev/null)',
  '    if test -n "$phi_stat_fs"; then phi_fs_type=$phi_stat_fs; fi',
  '  fi',
  '  test -n "$phi_fs_type" || phi_fs_type=unknown',
  '',
  '  phi_probe_seq=$((phi_probe_seq + 1))',
  '  phi_probe_dir="$phi_canon/.phi-storage-probe-$$-$phi_probe_seq"',
  '  phi_probe_file="$phi_probe_dir/probe"',
  '  phi_writable=0',
  '  phi_capacity=unknown',
  '  phi_mkdir_err=$(mkdir "$phi_probe_dir" 2>&1)',
  '  if test $? -eq 0; then',
  '    phi_write_err=$( (printf \'%s\\n\' x >"$phi_probe_file") 2>&1 )',
  '    if test $? -eq 0 && test -s "$phi_probe_file"; then',
  '      phi_writable=1',
  '      phi_capacity=ok',
  '    else',
  '      phi_capacity=$(phi_classify_error "$phi_write_err")',
  '    fi',
  '    rm -f "$phi_probe_file" 2>/dev/null',
  '    rmdir "$phi_probe_dir" 2>/dev/null',
  '  else',
  '    phi_capacity=$(phi_classify_error "$phi_mkdir_err")',
  '  fi',
  '  phi_probe_file=',
  '  phi_probe_dir=',
  '',
  '  phi_group_hint=0',
  '  if test -g "$phi_canon"; then',
  '    phi_group_hint=1',
  '  else',
  '    phi_mode=$(stat -c %a "$phi_canon" 2>/dev/null || stat -f %Lp "$phi_canon" 2>/dev/null)',
  '    case "$phi_mode" in',
  '      ""|*[!0-9]*) ;;',
  '      *)',
  '        phi_without_other=${phi_mode%?}',
  '        phi_group_digit=${phi_without_other#${phi_without_other%?}}',
  '        case "$phi_group_digit" in',
  '          2|3|6|7) phi_group_hint=1 ;;',
  '        esac',
  '        ;;',
  '    esac',
  '  fi',
  '',
  '  printf \'CANDIDATE\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n\' "$phi_source" "$phi_expanded" "$phi_fs_type" "$phi_avail_kib" "$phi_writable" "$phi_capacity" "$phi_group_hint"',
  '}',
  '',
  'phi_probe_readonly() {',
  '  phi_ro_source=$1',
  '  phi_ro_input=$2',
  '  phi_normalize_path "$phi_ro_input" || return 0',
  '  phi_ro_target=$phi_norm',
  '  test -d "$phi_ro_target" || return 0',
  '  phi_ro_canon=$(CDPATH= cd -P "$phi_ro_target" 2>/dev/null && pwd -P)',
  '  if test -n "$phi_ro_canon"; then phi_ro_target=$phi_ro_canon; fi',
  '  case "$phi_seen_readonly" in',
  '    *"',
  '$phi_ro_target',
  '"*) return 0 ;;',
  '  esac',
  '  phi_seen_readonly="${phi_seen_readonly}${phi_ro_target}',
  '"',
  '  if test -r "$phi_ro_target"; then phi_ro_readable=1; else phi_ro_readable=0; fi',
  '  printf \'READONLY\\t%s\\t%s\\t%s\\n\' "$phi_ro_source" "$phi_ro_target" "$phi_ro_readable"',
  '}',
  '',
  `printf '%s\\n' '${STORAGE_PROBE_START_SENTINEL}'`,
  '__PHI_ANCHOR_CALLS__',
  'phi_probe_candidate \'$WORK\' "$WORK"',
  'phi_probe_candidate \'$DATA\' "$DATA"',
  'phi_probe_candidate \'$PROJECT\' "$PROJECT"',
  'phi_probe_candidate \'$PROJECTS\' "$PROJECTS"',
  'phi_probe_candidate \'$GROUP_HOME\' "$GROUP_HOME"',
  'phi_probe_candidate \'$STORAGE\' "$STORAGE"',
  'phi_probe_candidate \'$SCRATCH\' "$SCRATCH"',
  'phi_probe_candidate \'$HOME\' "$HOME"',
  'phi_probe_readonly \'$IGENOMES_BASE\' "$IGENOMES_BASE"',
  'phi_probe_readonly \'$REFDATA\' "$REFDATA"',
  'phi_probe_readonly \'$GENOMES\' "$GENOMES"',
  ...WELL_KNOWN_READ_ONLY_ROOTS.map(
    (root) => `phi_probe_readonly 'well-known' ${shellQuote(root)}`
  ),
  `printf '%s\\n' '${STORAGE_PROBE_END_SENTINEL}'`,
  ''
].join('\n')

export interface StorageProbeAnchor {
  source: string
  path: string
}

export interface RemoteStorageProbeOptions {
  anchors?: readonly StorageProbeAnchor[]
  now?: () => Date
}

export type StorageProbeSession = Pick<RemoteSshSession, 'exec'>

function sanitizeAnchorField(value: string): string | undefined {
  const trimmed = value.trim()
  if (!trimmed || /[\0\r\n\t]/.test(trimmed)) return undefined
  return trimmed
}

function isSharedFilesystem(fsType: string | undefined): boolean {
  return Boolean(fsType && SHARED_FS_PATTERN.test(fsType.trim()))
}

function hasVolatileRisk(source: string, path: string): boolean {
  return VOLATILE_PATH_OR_SOURCE_PATTERN.test(source) || VOLATILE_PATH_OR_SOURCE_PATTERN.test(path)
}

function candidateWarning(candidate: {
  source: string
  writable: boolean
  capacityStatus: StorageWriteCapacityStatus
  volatileRisk: boolean
  availableBytes?: number
}): string | undefined {
  if (candidate.capacityStatus === 'quota-exceeded') {
    return 'Disk or file count quota is exceeded at this location.'
  }
  if (candidate.capacityStatus === 'no-space') {
    return 'No free disk space is available at this location.'
  }
  if (candidate.capacityStatus === 'read-only') {
    return 'Filesystem is mounted read-only.'
  }
  if (!candidate.writable) {
    return 'Directory is not writable by the current user.'
  }
  if (candidate.volatileRisk) {
    return 'Scratch or temporary storage may be automatically purged and is not recommended for long-term shared references.'
  }
  if (
    candidate.source === '$HOME' &&
    candidate.availableBytes !== undefined &&
    candidate.availableBytes < HOME_LOW_SPACE_WARNING_BYTES
  ) {
    return 'Home directory has less than 50 GiB available; storing large genomes or indexes here may exhaust home quota.'
  }
  return undefined
}

function isUsableSafeCandidate(candidate: StorageProbeCandidate): boolean {
  return candidate.writable && candidate.capacityStatus === 'ok' && !candidate.volatileRisk
}

function compareCandidates(a: StorageProbeCandidate, b: StorageProbeCandidate): number {
  const aUsable = a.writable && a.capacityStatus === 'ok' ? 1 : 0
  const bUsable = b.writable && b.capacityStatus === 'ok' ? 1 : 0
  if (aUsable !== bUsable) return bUsable - aUsable

  const aNonVolatile = a.volatileRisk ? 0 : 1
  const bNonVolatile = b.volatileRisk ? 0 : 1
  if (aNonVolatile !== bNonVolatile) return bNonVolatile - aNonVolatile

  const aShared = a.sharedFs ? 1 : 0
  const bShared = b.sharedFs ? 1 : 0
  if (aShared !== bShared) return bShared - aShared

  const aBytes = a.availableBytes ?? -1
  const bBytes = b.availableBytes ?? -1
  if (aBytes !== bBytes) return bBytes - aBytes

  return a.path.localeCompare(b.path)
}

function rankAndAnnotateCandidates(candidates: StorageProbeCandidate[]): StorageProbeCandidate[] {
  const deduplicated: StorageProbeCandidate[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate.path)) continue
    seen.add(candidate.path)
    const warning = candidate.warning ?? candidateWarning(candidate)
    deduplicated.push({
      ...candidate,
      ...(warning ? { warning } : {})
    })
  }

  deduplicated.sort(compareCandidates)
  if (deduplicated.length > 0 && isUsableSafeCandidate(deduplicated[0])) {
    deduplicated[0] = { ...deduplicated[0], recommended: true }
  }
  return deduplicated
}

/**
 * Builds a strictly O(1), pure POSIX `/bin/sh` probe script that inspects candidate
 * storage roots and well-known read-only reference directories without ever traversing
 * directory trees.
 */
export function buildRemoteStorageProbeScript(
  options: { anchors?: readonly StorageProbeAnchor[] } = {}
): string {
  const anchorCalls: string[] = []
  for (const anchor of options.anchors ?? []) {
    const source = sanitizeAnchorField(anchor.source)
    const path = sanitizeAnchorField(anchor.path)
    if (!source || !path) continue
    anchorCalls.push(`phi_probe_candidate ${shellQuote(source)} ${shellQuote(path)}`)
  }
  return REMOTE_STORAGE_PROBE_SCRIPT_TEMPLATE.replace(
    '__PHI_ANCHOR_CALLS__\n',
    anchorCalls.length > 0 ? `${anchorCalls.join('\n')}\n` : ''
  )
}

function extractSentinelBlock(stdout: string): string | undefined {
  const start = stdout.lastIndexOf(STORAGE_PROBE_START_SENTINEL)
  if (start < 0) return undefined
  const bodyStart = start + STORAGE_PROBE_START_SENTINEL.length
  const end = stdout.indexOf(STORAGE_PROBE_END_SENTINEL, bodyStart)
  if (end < 0) return undefined
  return stdout.slice(bodyStart, end)
}

function parseCapacityStatus(value: string | undefined): StorageWriteCapacityStatus {
  if (value && VALID_CAPACITY_STATUSES.has(value as StorageWriteCapacityStatus)) {
    return value as StorageWriteCapacityStatus
  }
  return 'unknown'
}

function parseCandidateRow(parts: string[]): StorageProbeCandidate | undefined {
  if (parts.length < 8) return undefined
  const [, source, path, rawFsType, rawAvailKiB, rawWritable, rawCapacity, rawGroupHint] = parts
  if (!source || !path) return undefined
  const fsType = rawFsType && rawFsType !== 'unknown' ? rawFsType.trim() : undefined
  const parsedKiB = /^\d+$/.test(rawAvailKiB) ? Number(rawAvailKiB) : undefined
  const availableBytes =
    parsedKiB !== undefined && Number.isFinite(parsedKiB * 1024) ? parsedKiB * 1024 : undefined
  return {
    path,
    source,
    ...(availableBytes !== undefined ? { availableBytes } : {}),
    ...(fsType ? { fsType } : {}),
    sharedFs: isSharedFilesystem(fsType),
    volatileRisk: hasVolatileRisk(source, path),
    writable: rawWritable === '1',
    capacityStatus: parseCapacityStatus(rawCapacity),
    groupSharedHint: rawGroupHint === '1'
  }
}

function parseReadOnlyRow(parts: string[]): ReadOnlyReferenceRootProbe | undefined {
  if (parts.length < 4) return undefined
  const [, source, path, rawReadable] = parts
  if (!source || !path) return undefined
  return { path, source, readable: rawReadable === '1' }
}

/**
 * Parses sentinel-delimited output from `buildRemoteStorageProbeScript`, classifies
 * shared filesystems and volatile scratch risks, ranks candidates, and marks the top
 * safe candidate as `recommended: true`.
 */
export function parseRemoteStorageProbeOutput(
  stdout: string,
  hostProfileId: string,
  now: () => Date = () => new Date()
): HostStorageProbeResult {
  const probedAt = now().toISOString()
  const block = extractSentinelBlock(stdout)
  if (block === undefined) {
    return { hostProfileId, candidates: [], readOnlyRoots: [], probedAt }
  }

  const rawCandidates: StorageProbeCandidate[] = []
  const readOnlyRoots: ReadOnlyReferenceRootProbe[] = []
  const seenReadOnly = new Set<string>()

  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split('\t')
    if (parts[0] === 'CANDIDATE') {
      const candidate = parseCandidateRow(parts)
      if (candidate) rawCandidates.push(candidate)
    } else if (parts[0] === 'READONLY') {
      const roRoot = parseReadOnlyRow(parts)
      if (roRoot && !seenReadOnly.has(roRoot.path)) {
        seenReadOnly.add(roRoot.path)
        readOnlyRoots.push(roRoot)
      }
    }
  }

  return {
    hostProfileId,
    candidates: rankAndAnnotateCandidates(rawCandidates),
    readOnlyRoots,
    probedAt
  }
}

/** Runs the O(1) storage probe script over an existing SSH session and parses the result. */
export async function probeRemoteStorage(
  session: StorageProbeSession,
  hostProfileId: string,
  options: RemoteStorageProbeOptions = {}
): Promise<HostStorageProbeResult> {
  const script = buildRemoteStorageProbeScript({ anchors: options.anchors })
  const result = await session.exec(`/bin/sh -c ${shellQuote(script)}`)
  return parseRemoteStorageProbeOutput(result.stdout, hostProfileId, options.now)
}

function expandLocalHome(requested: string): string {
  if (requested === '~') return homedir()
  return requested.startsWith('~/') ? join(homedir(), requested.slice(2)) : requested
}

function nearestExistingLocalDir(target: string): string | undefined {
  let current = target
  while (true) {
    try {
      const stats = statSync(current)
      if (stats.isDirectory()) return current
      return undefined
    } catch {
      const parent = dirname(current)
      if (parent === current) return undefined
      current = parent
    }
  }
}

function classifyLocalErrorCode(error: unknown): StorageWriteCapacityStatus {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : ''
  if (code === 'EDQUOT') return 'quota-exceeded'
  if (code === 'ENOSPC') return 'no-space'
  if (code === 'EROFS') return 'read-only'
  return 'unknown'
}

function readLocalAvailableBytes(dir: string): number | undefined {
  try {
    const fsStats = statfsSync(dir)
    const bytes = Number(fsStats.bavail) * Number(fsStats.bsize)
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined
  } catch {
    return undefined
  }
}

function probeLocalWriteAccess(dir: string): {
  writable: boolean
  capacityStatus: StorageWriteCapacityStatus
} {
  const probeDir = join(
    dir,
    `.phi-storage-probe-${process.pid}-${Math.random().toString(36).slice(2, 10)}`
  )
  try {
    mkdirSync(probeDir)
    writeFileSync(join(probeDir, 'probe'), 'x\n')
    return { writable: true, capacityStatus: 'ok' }
  } catch (error) {
    return { writable: false, capacityStatus: classifyLocalErrorCode(error) }
  } finally {
    try {
      rmSync(probeDir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup errors when mkdir never succeeded.
    }
  }
}

function hasLocalGroupSharedHint(dir: string): boolean {
  try {
    const mode = statSync(dir).mode
    return (mode & 0o2000) !== 0 || (mode & 0o0020) !== 0
  } catch {
    return false
  }
}

function probeLocalCandidate(source: string, rawPath: string): StorageProbeCandidate | undefined {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0')) return undefined
  const resolvedTarget = resolve(expandLocalHome(trimmed))
  if (existsSync(resolvedTarget)) {
    try {
      if (!statSync(resolvedTarget).isDirectory()) return undefined
    } catch {
      return undefined
    }
  }

  const ancestor = nearestExistingLocalDir(resolvedTarget)
  if (!ancestor) return undefined

  let canonicalAncestor = ancestor
  try {
    canonicalAncestor = realpathSync(ancestor)
  } catch {
    // Keep resolved ancestor if realpath fails.
  }
  const relSuffix = relative(ancestor, resolvedTarget)
  const canonicalTarget = relSuffix ? join(canonicalAncestor, relSuffix) : canonicalAncestor
  const availableBytes = readLocalAvailableBytes(canonicalAncestor)
  const { writable, capacityStatus } = probeLocalWriteAccess(canonicalAncestor)

  return {
    path: canonicalTarget,
    source,
    ...(availableBytes !== undefined ? { availableBytes } : {}),
    sharedFs: false,
    volatileRisk: hasVolatileRisk(source, canonicalTarget),
    writable,
    capacityStatus,
    groupSharedHint: hasLocalGroupSharedHint(canonicalAncestor)
  }
}

function probeLocalReadOnlyRoots(): ReadOnlyReferenceRootProbe[] {
  const roots: ReadOnlyReferenceRootProbe[] = []
  const seen = new Set<string>()
  const entries: Array<{ source: string; path: string | undefined }> = [
    ...READ_ONLY_ENV_VARS.map((name) => ({ source: `$${name}`, path: process.env[name] })),
    ...WELL_KNOWN_READ_ONLY_ROOTS.map((path) => ({ source: 'well-known', path }))
  ]

  for (const entry of entries) {
    const raw = entry.path?.trim()
    if (!raw || raw.includes('\0')) continue
    const expanded = resolve(expandLocalHome(raw))
    try {
      if (!statSync(expanded).isDirectory()) continue
      let canonical = expanded
      try {
        canonical = realpathSync(expanded)
      } catch {
        // Keep expanded path.
      }
      if (seen.has(canonical)) continue
      seen.add(canonical)
      let readable = false
      try {
        accessSync(canonical, fsConstants.R_OK)
        readable = true
      } catch {
        readable = false
      }
      roots.push({ path: canonical, source: entry.source, readable })
    } catch {
      // Directory does not exist or is inaccessible.
    }
  }
  return roots
}

/**
 * Fast O(1) Node-side storage probe for the local machine using `statfsSync` and a
 * non-destructive write check on `<agentDir>/resources` plus any extra anchors.
 */
export function probeLocalStorage(
  agentDir: string,
  extraAnchors: readonly StorageProbeAnchor[] = [],
  now: () => Date = () => new Date()
): HostStorageProbeResult {
  const anchors: StorageProbeAnchor[] = [
    { source: 'default', path: join(resolve(agentDir), 'resources') },
    ...extraAnchors
  ]
  const rawCandidates: StorageProbeCandidate[] = []
  for (const anchor of anchors) {
    const candidate = probeLocalCandidate(anchor.source, anchor.path)
    if (candidate) rawCandidates.push(candidate)
  }

  return {
    hostProfileId: LOCAL_RESOURCE_HOST_ID,
    candidates: rankAndAnnotateCandidates(rawCandidates),
    readOnlyRoots: probeLocalReadOnlyRoots(),
    probedAt: now().toISOString()
  }
}
