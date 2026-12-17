import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CLUSTER_SHIM_BINARIES,
  buildClusterOwnershipShimScript,
  type ClusterShimBinary
} from './cluster-ownership-shims'
import {
  PHI_OWNER_AGENT_RUN_ENV,
  PHI_OWNER_SESSION_ENV,
  PHI_OWNER_TOOL_CALL_ENV
} from './process-ownership-headers'

export const PHI_CONTAINER_SESSION_LABEL = 'phi.owner.session'
export const PHI_CONTAINER_AGENT_RUN_LABEL = 'phi.owner.agent_run'
export const PHI_CONTAINER_TOOL_CALL_LABEL = 'phi.owner.tool_call'
export const CONTAINER_SHIM_BINARIES = ['docker', 'podman'] as const
export const SUDO_SHIM_BINARY = 'sudo' as const

export type ContainerShimBinary = (typeof CONTAINER_SHIM_BINARIES)[number]

/**
 * Generates a POSIX `/bin/sh` shim for `docker` or `podman` that transparently
 * attaches Phi ownership labels (`phi.owner.session`, `phi.owner.agent_run`) to
 * `run` / `create` (and `container run` / `container create`) invocations when
 * `PHI_OWNER_SESSION_ID` is set, while passing all other subcommands untouched.
 */
export function buildContainerOwnershipShimScript(binName: ContainerShimBinary): string {
  return [
    '#!/bin/sh',
    `BIN_NAME=${binName}`,
    'SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    'REAL_BIN=""',
    'OLD_IFS=$IFS',
    'set -f',
    'IFS=:',
    'for dir in $PATH; do',
    '  [ -z "$dir" ] && dir="."',
    '  case "$dir" in',
    '    "$SELF_DIR"|"$SELF_DIR"/) continue ;;',
    '  esac',
    '  if [ -x "$dir/$BIN_NAME" ] && [ ! -d "$dir/$BIN_NAME" ]; then',
    '    REAL_BIN="$dir/$BIN_NAME"',
    '    break',
    '  fi',
    'done',
    'IFS=$OLD_IFS',
    'set +f',
    'if [ -z "$REAL_BIN" ]; then',
    '  printf \'%s: command not found\\n\' "$BIN_NAME" >&2',
    '  exit 127',
    'fi',
    `OWNER_SESSION="\${${PHI_OWNER_SESSION_ENV}:-}"`,
    `OWNER_RUN="\${${PHI_OWNER_AGENT_RUN_ENV}:-}"`,
    `OWNER_CALL="\${${PHI_OWNER_TOOL_CALL_ENV}:-}"`,
    'if [ -z "$OWNER_SESSION" ]; then',
    '  exec "$REAL_BIN" "$@"',
    'fi',
    'IDX=0',
    'SKIP_NEXT=0',
    'SUBCMD=""',
    'INJECT_AFTER=0',
    'for arg in "$@"; do',
    '  IDX=$((IDX + 1))',
    '  if [ "$SKIP_NEXT" -eq 1 ]; then',
    '    SKIP_NEXT=0',
    '    continue',
    '  fi',
    '  if [ -z "$SUBCMD" ]; then',
    '    case "$arg" in',
    '      -H|--host|--context|--config|-l|--log-level|--tlscacert|--tlscert|--tlskey|-c|--connection|--identity|--root|--runroot|--runtime|--storage-driver|--storage-opt|--tmpdir|--url|--volumepath)',
    '        SKIP_NEXT=1',
    '        continue',
    '        ;;',
    '      -*)',
    '        continue',
    '        ;;',
    '      run|create)',
    '        SUBCMD="$arg"',
    '        INJECT_AFTER="$IDX"',
    '        break',
    '        ;;',
    '      container)',
    '        SUBCMD="container"',
    '        continue',
    '        ;;',
    '      *)',
    '        break',
    '        ;;',
    '    esac',
    '  elif [ "$SUBCMD" = "container" ]; then',
    '    case "$arg" in',
    '      -*)',
    '        continue',
    '        ;;',
    '      run|create)',
    '        INJECT_AFTER="$IDX"',
    '        break',
    '        ;;',
    '      *)',
    '        break',
    '        ;;',
    '    esac',
    '  fi',
    'done',
    'if [ "$INJECT_AFTER" -eq 0 ]; then',
    '  exec "$REAL_BIN" "$@"',
    'fi',
    'TOTAL=$#',
    'POS=0',
    'for arg in "$@"; do',
    '  POS=$((POS + 1))',
    '  if [ "$POS" -eq 1 ]; then',
    '    set -- "$arg"',
    '  else',
    '    set -- "$@" "$arg"',
    '  fi',
    '  if [ "$POS" -eq "$INJECT_AFTER" ]; then',
    `    set -- "$@" --label "${PHI_CONTAINER_SESSION_LABEL}=$OWNER_SESSION"`,
    '    if [ -n "$OWNER_RUN" ]; then',
    `      set -- "$@" --label "${PHI_CONTAINER_AGENT_RUN_LABEL}=$OWNER_RUN"`,
    '    fi',
    '    if [ -n "$OWNER_CALL" ]; then',
    `      set -- "$@" --label "${PHI_CONTAINER_TOOL_CALL_LABEL}=$OWNER_CALL"`,
    '    fi',
    '  fi',
    '  if [ "$POS" -ge "$TOTAL" ]; then',
    '    break',
    '  fi',
    'done',
    'exec "$REAL_BIN" "$@"',
    ''
  ].join('\n')
}

export function buildSudoContainerOwnershipShimScript(): string {
  return [
    '#!/bin/sh',
    'SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    'REAL_SUDO=""',
    'OLD_IFS=$IFS',
    'set -f',
    'IFS=:',
    'for dir in $PATH; do',
    '  [ -z "$dir" ] && dir="."',
    '  case "$dir" in',
    '    "$SELF_DIR"|"$SELF_DIR"/) continue ;;',
    '  esac',
    '  if [ -x "$dir/sudo" ] && [ ! -d "$dir/sudo" ]; then',
    '    REAL_SUDO="$dir/sudo"',
    '    break',
    '  fi',
    'done',
    'IFS=$OLD_IFS',
    'set +f',
    'if [ -z "$REAL_SUDO" ]; then',
    "  printf 'sudo: command not found\\n' >&2",
    '  exit 127',
    'fi',
    `OWNER_SESSION="\${${PHI_OWNER_SESSION_ENV}:-}"`,
    `OWNER_RUN="\${${PHI_OWNER_AGENT_RUN_ENV}:-}"`,
    `OWNER_CALL="\${${PHI_OWNER_TOOL_CALL_ENV}:-}"`,
    'if [ -z "$OWNER_SESSION" ]; then',
    '  exec "$REAL_SUDO" "$@"',
    'fi',
    'IDX=0',
    'SKIP_NEXT=0',
    'STAGE="sudo"',
    'INJECT_AFTER=0',
    'for arg in "$@"; do',
    '  IDX=$((IDX + 1))',
    '  if [ "$SKIP_NEXT" -eq 1 ]; then',
    '    SKIP_NEXT=0',
    '    continue',
    '  fi',
    '  if [ "$STAGE" = "sudo" ]; then',
    '    case "$arg" in',
    '      -u|-g|-C|-D|-h|-p|-r|-t|-T|-U|--user|--group|--chdir|--host|--prompt|--role|--type|--command-timeout|--other-user)',
    '        SKIP_NEXT=1',
    '        continue',
    '        ;;',
    '      --)',
    '        STAGE="cmd"',
    '        continue',
    '        ;;',
    '      -*|*=*)',
    '        continue',
    '        ;;',
    '      docker|podman|*/docker|*/podman)',
    '        STAGE="docker"',
    '        continue',
    '        ;;',
    '      *)',
    '        break',
    '        ;;',
    '    esac',
    '  elif [ "$STAGE" = "cmd" ]; then',
    '    case "$arg" in',
    '      docker|podman|*/docker|*/podman)',
    '        STAGE="docker"',
    '        continue',
    '        ;;',
    '      *)',
    '        break',
    '        ;;',
    '    esac',
    '  elif [ "$STAGE" = "docker" ]; then',
    '    case "$arg" in',
    '      -H|--host|--context|--config|-l|--log-level|--tlscacert|--tlscert|--tlskey|-c|--connection|--identity|--root|--runroot|--runtime|--storage-driver|--storage-opt|--tmpdir|--url|--volumepath)',
    '        SKIP_NEXT=1',
    '        continue',
    '        ;;',
    '      -*)',
    '        continue',
    '        ;;',
    '      run|create)',
    '        INJECT_AFTER="$IDX"',
    '        break',
    '        ;;',
    '      container)',
    '        STAGE="container"',
    '        continue',
    '        ;;',
    '      *)',
    '        break',
    '        ;;',
    '    esac',
    '  elif [ "$STAGE" = "container" ]; then',
    '    case "$arg" in',
    '      -*)',
    '        continue',
    '        ;;',
    '      run|create)',
    '        INJECT_AFTER="$IDX"',
    '        break',
    '        ;;',
    '      *)',
    '        break',
    '        ;;',
    '    esac',
    '  fi',
    'done',
    'if [ "$INJECT_AFTER" -eq 0 ]; then',
    '  exec "$REAL_SUDO" "$@"',
    'fi',
    'TOTAL=$#',
    'POS=0',
    'for arg in "$@"; do',
    '  POS=$((POS + 1))',
    '  if [ "$POS" -eq 1 ]; then',
    '    set -- "$arg"',
    '  else',
    '    set -- "$@" "$arg"',
    '  fi',
    '  if [ "$POS" -eq "$INJECT_AFTER" ]; then',
    `    set -- "$@" --label "${PHI_CONTAINER_SESSION_LABEL}=$OWNER_SESSION"`,
    '    if [ -n "$OWNER_RUN" ]; then',
    `      set -- "$@" --label "${PHI_CONTAINER_AGENT_RUN_LABEL}=$OWNER_RUN"`,
    '    fi',
    '    if [ -n "$OWNER_CALL" ]; then',
    `      set -- "$@" --label "${PHI_CONTAINER_TOOL_CALL_LABEL}=$OWNER_CALL"`,
    '    fi',
    '  fi',
    '  if [ "$POS" -ge "$TOTAL" ]; then',
    '    break',
    '  fi',
    'done',
    'exec "$REAL_SUDO" "$@"',
    ''
  ].join('\n')
}

const SHIM_SCRIPTS: Record<ContainerShimBinary, string> = {
  docker: buildContainerOwnershipShimScript('docker'),
  podman: buildContainerOwnershipShimScript('podman')
}
const SUDO_SHIM_SCRIPT = buildSudoContainerOwnershipShimScript()
const CLUSTER_SHIM_SCRIPTS: Record<ClusterShimBinary, string> = {
  sbatch: buildClusterOwnershipShimScript('sbatch'),
  qsub: buildClusterOwnershipShimScript('qsub'),
  bsub: buildClusterOwnershipShimScript('bsub')
}

const SHIM_VERSION_HASH = createHash('sha256')
  .update(SHIM_SCRIPTS.docker)
  .update('\0')
  .update(SHIM_SCRIPTS.podman)
  .update('\0')
  .update(SUDO_SHIM_SCRIPT)
  .update('\0')
  .update(CLUSTER_SHIM_SCRIPTS.sbatch)
  .update('\0')
  .update(CLUSTER_SHIM_SCRIPTS.qsub)
  .update('\0')
  .update(CLUSTER_SHIM_SCRIPTS.bsub)
  .digest('hex')
  .slice(0, 12)

let cachedShimDir: string | undefined

function writeExecutableAtomically(filePath: string, content: string): void {
  if (existsSync(filePath)) {
    try {
      if (readFileSync(filePath, 'utf8') === content) {
        chmodSync(filePath, 0o755)
        return
      }
    } catch {
      // Fall through to rewrite.
    }
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmpPath, content, { mode: 0o755 })
  chmodSync(tmpPath, 0o755)
  renameSync(tmpPath, filePath)
}

/**
 * Ensures the versioned POSIX container ownership shim directory (`docker`, `podman`)
 * exists on disk and returns its path. Returns `undefined` on Windows or if the temp
 * directory cannot be written.
 */
export function ensureContainerOwnershipShimDir(
  options: { platform?: NodeJS.Platform; baseDir?: string } = {}
): string | undefined {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') return undefined
  if (!options.baseDir && cachedShimDir && existsSync(join(cachedShimDir, 'docker'))) {
    return cachedShimDir
  }
  const uidSuffix = typeof process.getuid === 'function' ? String(process.getuid()) : 'u'
  const dirPath = join(
    options.baseDir ?? tmpdir(),
    `phi-container-shims-${uidSuffix}-${SHIM_VERSION_HASH}`
  )
  try {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 })
    chmodSync(dirPath, 0o700)
    for (const binName of CONTAINER_SHIM_BINARIES) {
      writeExecutableAtomically(join(dirPath, binName), SHIM_SCRIPTS[binName])
    }
    writeExecutableAtomically(join(dirPath, SUDO_SHIM_BINARY), SUDO_SHIM_SCRIPT)
    for (const binName of CLUSTER_SHIM_BINARIES) {
      writeExecutableAtomically(join(dirPath, binName), CLUSTER_SHIM_SCRIPTS[binName])
    }
    if (!options.baseDir) cachedShimDir = dirPath
    return dirPath
  } catch {
    return undefined
  }
}
