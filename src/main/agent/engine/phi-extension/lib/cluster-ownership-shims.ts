import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  PHI_OWNER_AGENT_RUN_ENV,
  PHI_OWNER_SESSION_ENV,
  PHI_OWNER_TOOL_CALL_ENV
} from './process-ownership-headers'

export const CLUSTER_SHIM_BINARIES = ['sbatch', 'qsub', 'bsub'] as const
export type ClusterShimBinary = (typeof CLUSTER_SHIM_BINARIES)[number]
export type ClusterSchedulerKind = 'slurm' | 'pbs' | 'lsf'

export const PHI_CLUSTER_LEDGER_DIR_ENV = 'PHI_CLUSTER_LEDGER_DIR'

export function schedulerForBinary(binName: ClusterShimBinary): ClusterSchedulerKind {
  if (binName === 'sbatch') return 'slurm'
  if (binName === 'qsub') return 'pbs'
  return 'lsf'
}

export function clusterJobLedgerDirPath(options: { baseDir?: string } = {}): string {
  const uidSuffix = typeof process.getuid === 'function' ? String(process.getuid()) : 'u'
  return join(options.baseDir ?? tmpdir(), `phi-job-ledger-${uidSuffix}`)
}

export function ensureClusterJobLedgerDir(
  options: { platform?: NodeJS.Platform; baseDir?: string } = {}
): string | undefined {
  if ((options.platform ?? process.platform) === 'win32') return undefined
  const dirPath = clusterJobLedgerDirPath(options)
  try {
    if (!existsSync(dirPath)) {
      mkdirSync(dirPath, { recursive: true, mode: 0o700 })
    }
    chmodSync(dirPath, 0o700)
    return dirPath
  } catch {
    return undefined
  }
}

/**
 * Generates a POSIX `/bin/sh` shim for `sbatch` (Slurm), `qsub` (PBS/Torque/SGE),
 * or `bsub` (LSF). When `PHI_OWNER_SESSION_ID` is set, it runs the real scheduler
 * binary, preserves stdout/stderr/exit code, parses the submitted job ID, and
 * records it in the UID-private session ledger so Phi can monitor and reap it.
 */
export function buildClusterOwnershipShimScript(binName: ClusterShimBinary): string {
  const scheduler = schedulerForBinary(binName)
  const parseJobIdLines =
    binName === 'sbatch'
      ? [
          'JOB_ID=$(printf "%s\\n" "$OUT" | sed -n -E \'s/.*Submitted batch job ([0-9]+).*/\\1/p\' | head -n 1)',
          'if [ -z "$JOB_ID" ]; then',
          '  JOB_ID=$(printf "%s\\n" "$OUT" | head -n 1 | sed -E \'s/;.*$//; s/^[[:space:]]+//; s/[[:space:]]+$//\')',
          'fi',
          'case "$JOB_ID" in',
          '  ""|*[!0-9]*) JOB_ID="" ;;',
          'esac'
        ]
      : binName === 'qsub'
        ? [
            'JOB_ID=$(printf "%s\\n" "$OUT" | sed -n -E \'s/.*Your job ([0-9]+).*/\\1/p\' | head -n 1)',
            'if [ -z "$JOB_ID" ]; then',
            '  JOB_ID=$(printf "%s\\n" "$OUT" | head -n 1 | awk \'{print $1}\')',
            'fi',
            'case "$JOB_ID" in',
            '  ""|*[!A-Za-z0-9._-]*) JOB_ID="" ;;',
            'esac'
          ]
        : [
            'JOB_ID=$(printf "%s\\n" "$OUT" | sed -n -E \'s/.*Job <([0-9]+)>.*$/\\1/p\' | head -n 1)',
            'case "$JOB_ID" in',
            '  ""|*[!0-9]*) JOB_ID="" ;;',
            'esac'
          ]

  const sbatchCommentLines =
    binName === 'sbatch'
      ? [
          'HAS_COMMENT=0',
          'for arg in "$@"; do',
          '  case "$arg" in',
          '    --comment|--comment=*) HAS_COMMENT=1; break ;;',
          '  esac',
          'done',
          'if [ "$HAS_COMMENT" -eq 0 ]; then',
          '  set -- "--comment=phi.owner.session=$OWNER_SESSION" "$@"',
          'fi'
        ]
      : []

  return [
    '#!/bin/sh',
    `BIN_NAME=${binName}`,
    `SCHEDULER=${scheduler}`,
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
    'ORIG_CMD="$BIN_NAME $*"',
    ...sbatchCommentLines,
    'OUT_FILE=$(mktemp "${TMPDIR:-/tmp}/phi-sched-out.XXXXXX" 2>/dev/null || mktemp /tmp/phi-sched-out.XXXXXX)',
    'trap \'rm -f "$OUT_FILE" 2>/dev/null || true\' EXIT INT TERM',
    '"$REAL_BIN" "$@" > "$OUT_FILE"',
    'RC=$?',
    'OUT=$(cat "$OUT_FILE")',
    'rm -f "$OUT_FILE" 2>/dev/null || true',
    'trap - EXIT INT TERM',
    'if [ -n "$OUT" ]; then',
    '  printf "%s\\n" "$OUT"',
    'fi',
    'if [ "$RC" -ne 0 ]; then',
    '  exit "$RC"',
    'fi',
    ...parseJobIdLines,
    'if [ -n "$JOB_ID" ]; then',
    `  LEDGER_DIR="\${${PHI_CLUSTER_LEDGER_DIR_ENV}:-\${TMPDIR:-/tmp}/phi-job-ledger-$(id -u)}"`,
    '  mkdir -p "$LEDGER_DIR" 2>/dev/null || true',
    '  chmod 700 "$LEDGER_DIR" 2>/dev/null || true',
    '  SAFE_CMD=$(printf "%s" "$ORIG_CMD" | tr "\\t\\r\\n" "   " | cut -c 1-240)',
    '  NOW_S=$(date +%s 2>/dev/null || echo 0)',
    '  printf "%s\\t%s\\t%s\\t%s\\t%s000\\t%s\\n" "$SCHEDULER" "$JOB_ID" "$OWNER_RUN" "$OWNER_CALL" "$NOW_S" "$SAFE_CMD" >> "$LEDGER_DIR/$OWNER_SESSION.tsv" 2>/dev/null || true',
    'fi',
    'exit 0',
    ''
  ].join('\n')
}
