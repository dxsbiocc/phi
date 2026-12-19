import type {
  RemoteHostCapability,
  RemoteHostClusterCapabilities,
  RemoteHostClusterQueueSummary
} from '../../../shared/remoteDoctorTypes'
import {
  CLUSTER_SCHEDULER_KINDS,
  isClusterSchedulerKind,
  type ClusterSchedulerKind,
  type HostEnvironmentRole
} from '../../../shared/wrapperRemoteTypes'

const MAX_QUEUES = 8

/**
 * Fast POSIX shell snippet (no external commands, zero cluster RPC) that inspects
 * standard HPC job environment variables. Expects `phi_emit KEY VALUE` in scope.
 */
export const CLUSTER_FAST_PROBE_SNIPPET = `
if test -n "\${SLURM_JOB_ID:-}"; then
  phi_emit cluster.inside_job.scheduler slurm
  phi_emit cluster.inside_job.id "$SLURM_JOB_ID"
elif test -n "\${PBS_JOBID:-}"; then
  phi_emit cluster.inside_job.scheduler pbs
  phi_emit cluster.inside_job.id "$PBS_JOBID"
elif test -n "\${LSB_JOBID:-}"; then
  phi_emit cluster.inside_job.scheduler lsf
  phi_emit cluster.inside_job.id "$LSB_JOBID"
elif test -n "\${SGE_ROOT:-}" && test -n "\${JOB_ID:-}"; then
  phi_emit cluster.inside_job.scheduler sge
  phi_emit cluster.inside_job.id "$JOB_ID"
fi
`.trim()

/**
 * Bounded POSIX shell snippet that probes Slurm (`sbatch`/`sinfo`), PBSPro/Torque/SGE
 * (`qsub` disambiguated), and LSF (`bsub`/`bqueues`), emitting machine-readable
 * `cluster.*` rows via `phi_emit`. Expects `phi_emit KEY VALUE` and `phi_tmp_dir` in scope.
 */
export const CLUSTER_SLOW_PROBE_SNIPPET = `
phi_cluster_run() {
  phi_c_out=$1
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout 2 "$@" >"$phi_c_out" 2>&1
    return $?
  fi
  "$@" >"$phi_c_out" 2>&1 &
  phi_c_pid=$!
  (
    sleep 2
    if kill -0 "$phi_c_pid" 2>/dev/null; then
      kill "$phi_c_pid" 2>/dev/null
    fi
  ) >/dev/null 2>&1 &
  phi_c_guard=$!
  wait "$phi_c_pid" 2>/dev/null
  phi_c_rc=$?
  kill "$phi_c_guard" 2>/dev/null
  wait "$phi_c_guard" 2>/dev/null
  return "$phi_c_rc"
}

phi_probe_cluster() {
  phi_has_sbatch=0
  if command -v sbatch >/dev/null 2>&1; then
    phi_has_sbatch=1
    phi_emit cluster.scheduler.slurm.available 1
    if command -v sinfo >/dev/null 2>&1 && test -n "$phi_tmp_dir"; then
      phi_sinfo_out="$phi_tmp_dir/sinfo.out"
      if phi_cluster_run "$phi_sinfo_out" sinfo -h -o '%P|%a|%c|%m|%l'; then
        phi_emit cluster.scheduler.slurm.verified 1
        awk -F'|' 'NF >= 2 && count < 8 {
          name=$1; is_def=0;
          if (substr(name, length(name), 1) == "*") { is_def=1; name=substr(name, 1, length(name)-1); }
          gsub(/[^A-Za-z0-9._-]/, "", name);
          if (name == "") next;
          if (seen[name]++) next;
          cpus=$3; sub(/[^0-9].*/, "", cpus);
          mem=$4; sub(/[^0-9].*/, "", mem);
          tlim=$5; gsub(/[[:space:]]/, "", tlim);
          printf "cluster.queue.slurm.%d=%s|%d|%s|%s|%s\\n", count, name, is_def, cpus, mem, tlim;
          count++;
        }' "$phi_sinfo_out"
      else
        phi_emit cluster.scheduler.slurm.verified 0
      fi
      rm -f "$phi_sinfo_out"
    fi
  else
    phi_emit cluster.scheduler.slurm.available 0
  fi

  if command -v qsub >/dev/null 2>&1; then
    phi_qsub_kind=pbs
    phi_qsub_bin=$(command -v qsub 2>/dev/null || true)
    if test "$phi_has_sbatch" -eq 1 && test -r "$phi_qsub_bin" && head -n 40 "$phi_qsub_bin" 2>/dev/null | grep -qiE 'Slurm|familar pbs'; then
      phi_qsub_kind=slurm_compat
    elif test -n "$phi_tmp_dir"; then
      phi_qsub_out="$phi_tmp_dir/qsub.ver"
      phi_cluster_run "$phi_qsub_out" qsub --version || true
      phi_qsub_ver=$(head -n 3 "$phi_qsub_out" 2>/dev/null)
      rm -f "$phi_qsub_out"
      case "$phi_qsub_ver" in
        *pbs_version*|*PBSPro*|*OpenPBS*) phi_qsub_kind=pbspro ;;
        *Slurm*|*slurm*) phi_qsub_kind=slurm_compat ;;
        *)
          if command -v qconf >/dev/null 2>&1 || test -n "\${SGE_ROOT:-}"; then
            phi_qsub_kind=sge
          elif command -v pbsnodes >/dev/null 2>&1; then
            phi_qsub_kind=pbs
          elif test "$phi_has_sbatch" -eq 1; then
            phi_qsub_kind=slurm_compat
          fi
          ;;
      esac
    elif command -v qconf >/dev/null 2>&1 || test -n "\${SGE_ROOT:-}"; then
      phi_qsub_kind=sge
    fi

    if test "$phi_qsub_kind" = "slurm_compat"; then
      phi_emit cluster.qsub_compat slurm
    else
      phi_emit "cluster.scheduler.$phi_qsub_kind.available" 1
      if test "$phi_qsub_kind" = "sge" && command -v qconf >/dev/null 2>&1 && test -n "$phi_tmp_dir"; then
        phi_q_out="$phi_tmp_dir/sge.q"
        if phi_cluster_run "$phi_q_out" qconf -sql; then
          phi_emit cluster.scheduler.sge.verified 1
          awk 'NF >= 1 && count < 8 {
            name=$1; gsub(/[^A-Za-z0-9._@-]/, "", name);
            if (name != "" && !seen[name]++) {
              printf "cluster.queue.sge.%d=%s|0|||\\n", count, name;
              count++;
            }
          }' "$phi_q_out"
        else
          phi_emit cluster.scheduler.sge.verified 0
        fi
        rm -f "$phi_q_out"
      elif command -v qstat >/dev/null 2>&1 && test -n "$phi_tmp_dir"; then
        phi_q_out="$phi_tmp_dir/pbs.q"
        if phi_cluster_run "$phi_q_out" qstat -q; then
          phi_emit "cluster.scheduler.$phi_qsub_kind.verified" 1
          awk -v sk="$phi_qsub_kind" 'NR > 5 && NF >= 6 && $1 !~ /^-/ && $1 != "Queue" && count < 8 {
            name=$1; gsub(/[^A-Za-z0-9._-]/, "", name);
            if (name != "" && !seen[name]++) {
              printf "cluster.queue.%s.%d=%s|0|||\\n", sk, count, name;
              count++;
            }
          }' "$phi_q_out"
        else
          phi_emit "cluster.scheduler.$phi_qsub_kind.verified" 0
        fi
        rm -f "$phi_q_out"
      fi
    fi
  fi

  if command -v bsub >/dev/null 2>&1; then
    phi_bsub_bin=$(command -v bsub 2>/dev/null || true)
    if test "$phi_has_sbatch" -eq 1 && test -r "$phi_bsub_bin" && head -n 40 "$phi_bsub_bin" 2>/dev/null | grep -qiE 'Slurm|openlava'; then
      phi_emit cluster.bsub_compat slurm
      phi_emit cluster.scheduler.lsf.available 0
    else
      phi_emit cluster.scheduler.lsf.available 1
      if command -v bqueues >/dev/null 2>&1 && test -n "$phi_tmp_dir"; then
        phi_lsf_out="$phi_tmp_dir/lsf.q"
        if phi_cluster_run "$phi_lsf_out" bqueues; then
          phi_emit cluster.scheduler.lsf.verified 1
          awk 'NR > 1 && NF >= 2 && count < 8 {
            name=$1; gsub(/[^A-Za-z0-9._-]/, "", name);
            if (name != "" && !seen[name]++) {
              printf "cluster.queue.lsf.%d=%s|0|||\\n", count, name;
              count++;
            }
          }' "$phi_lsf_out"
        else
          phi_emit cluster.scheduler.lsf.verified 0
        fi
        rm -f "$phi_lsf_out"
      else
        phi_emit cluster.scheduler.lsf.verified 0
      fi
    fi
  else
    phi_emit cluster.scheduler.lsf.available 0
  fi

  phi_cg_mem=""
  if test -r /sys/fs/cgroup/memory.max; then
    phi_cg_mem=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || true)
  elif test -r /sys/fs/cgroup/memory/memory.limit_in_bytes; then
    phi_cg_mem=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || true)
  fi
  case "$phi_cg_mem" in
    ''|max|*[!0-9]*) ;;
    *)
      phi_cg_mib=$(awk -v b="$phi_cg_mem" 'BEGIN { m=int(b/1048576); if (m > 0 && m < 1048576) print m }')
      if test -n "$phi_cg_mib"; then
        phi_emit cluster.login_mem_limit_mib "$phi_cg_mib"
      fi
      ;;
  esac
}
`.trim()

export interface ClusterParseContext {
  slowComplete: boolean
  sbatchCapability?: RemoteHostCapability
  moduleCapability?: RemoteHostCapability
  sharedFileSystem?: RemoteHostCapability
  containerRuntimes?: {
    docker?: RemoteHostCapability
    singularity?: RemoteHostCapability
    apptainer?: RemoteHostCapability
    podman?: RemoteHostCapability
  }
  condaCapability?: RemoteHostCapability
}

function parsePositiveInt(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

function parseInsideJob(
  rows: ReadonlyMap<string, string>
): RemoteHostClusterCapabilities['insideJob'] {
  const rawScheduler = rows.get('cluster.inside_job.scheduler')?.trim().toLowerCase()
  const jobId = rows.get('cluster.inside_job.id')?.trim()
  if (!rawScheduler || !jobId || !isClusterSchedulerKind(rawScheduler)) return undefined
  return { scheduler: rawScheduler, jobId }
}

function parseQueueRow(raw: string): RemoteHostClusterQueueSummary | undefined {
  const [rawName = '', rawDefault = '0', rawCpus = '', rawMem = '', rawTime = ''] = raw.split('|')
  const name = rawName.trim()
  if (!name) return undefined
  const maxCpus = parsePositiveInt(rawCpus.trim())
  const maxMemoryMiB = parsePositiveInt(rawMem.trim())
  const timeLimit = rawTime.trim() || undefined
  return {
    name,
    ...(rawDefault.trim() === '1' ? { isDefault: true } : {}),
    ...(maxCpus !== undefined ? { maxCpus } : {}),
    ...(maxMemoryMiB !== undefined ? { maxMemoryMiB } : {}),
    ...(timeLimit ? { timeLimit } : {})
  }
}

function parseQueues(
  rows: ReadonlyMap<string, string>,
  primaryScheduler?: ClusterSchedulerKind
): RemoteHostClusterQueueSummary[] {
  const queues: RemoteHostClusterQueueSummary[] = []
  const seen = new Set<string>()
  const prefixes = primaryScheduler
    ? [`cluster.queue.${primaryScheduler}.`, 'cluster.queue.']
    : ['cluster.queue.']
  for (const prefix of prefixes) {
    for (let i = 0; i < MAX_QUEUES; i++) {
      const raw = rows.get(`${prefix}${i}`)
      const parsed = raw ? parseQueueRow(raw) : undefined
      if (!parsed || seen.has(parsed.name)) continue
      seen.add(parsed.name)
      queues.push(parsed)
    }
    if (queues.length > 0) break
  }
  return queues
}

function schedulerCapability(
  kind: ClusterSchedulerKind,
  rows: ReadonlyMap<string, string>,
  context: ClusterParseContext
): RemoteHostCapability {
  const avail = rows.get(`cluster.scheduler.${kind}.available`)
  const verified = rows.get(`cluster.scheduler.${kind}.verified`)
  const moduleAvailable = context.moduleCapability?.state === 'available'
  const version = kind === 'slurm' ? context.sbatchCapability?.version : undefined

  if (avail === '1' || (kind === 'slurm' && context.sbatchCapability?.state === 'available')) {
    if (verified === '0') {
      return {
        state: 'degraded',
        reason: `${kind} submission command found, but scheduler query failed or timed out`,
        ...(version ? { version } : {})
      }
    }
    return {
      state: 'available',
      ...(version ? { version } : {})
    }
  }

  if (avail === '0' || context.slowComplete) {
    return {
      state: 'unavailable',
      reason: moduleAvailable
        ? `${kind} is not on PATH (module is available; may require module load)`
        : `${kind} is not installed`
    }
  }

  return {
    state: 'degraded',
    reason: `${kind} availability could not be determined`
  }
}

function pickPrimaryScheduler(
  schedulers: Record<ClusterSchedulerKind, RemoteHostCapability>,
  insideJob?: { scheduler: ClusterSchedulerKind; jobId: string }
): ClusterSchedulerKind | undefined {
  if (insideJob && schedulers[insideJob.scheduler].state !== 'unavailable') {
    return insideJob.scheduler
  }
  const available = CLUSTER_SCHEDULER_KINDS.find((kind) => schedulers[kind].state === 'available')
  if (available) return available
  const degraded = CLUSTER_SCHEDULER_KINDS.find((kind) => schedulers[kind].state === 'degraded')
  if (degraded) return degraded
  return insideJob?.scheduler
}

function deriveEnvironmentRole(input: {
  insideJob?: { scheduler: ClusterSchedulerKind; jobId: string }
  primaryScheduler?: ClusterSchedulerKind
  sharedFileSystem?: RemoteHostCapability
  moduleCapability?: RemoteHostCapability
  slowComplete: boolean
}): HostEnvironmentRole {
  if (input.insideJob) return 'hpc-compute'
  if (input.primaryScheduler) return 'hpc-login'
  if (
    input.sharedFileSystem?.state === 'available' &&
    input.moduleCapability?.state === 'available'
  ) {
    return 'hpc-login'
  }
  if (input.slowComplete) return 'workstation'
  return 'unknown'
}

function deriveRecommendedRuntime(
  role: HostEnvironmentRole,
  context: ClusterParseContext
): RemoteHostClusterCapabilities['recommendedRuntime'] {
  const isAvailable = (cap?: RemoteHostCapability): boolean =>
    cap?.state === 'available' || cap?.state === 'degraded'
  const apptainer = isAvailable(context.containerRuntimes?.apptainer)
  const singularity = isAvailable(context.containerRuntimes?.singularity)
  const docker = isAvailable(context.containerRuntimes?.docker)
  const conda = isAvailable(context.condaCapability)

  if (role === 'hpc-login' || role === 'hpc-compute') {
    if (apptainer) return 'apptainer'
    if (singularity) return 'singularity'
    if (conda) return 'conda'
    if (docker) return 'docker'
    return undefined
  }
  if (docker) return 'docker'
  if (apptainer) return 'apptainer'
  if (singularity) return 'singularity'
  if (conda) return 'conda'
  return undefined
}

function parseTimeLimitHours(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === 'infinite' || trimmed === 'unlimited') return Number.POSITIVE_INFINITY
  // Slurm D-HH:MM:SS or HH:MM:SS
  const daysMatch = /^(\d+)-(\d+):(\d+)/.exec(trimmed)
  if (daysMatch) {
    return Number(daysMatch[1]) * 24 + Number(daysMatch[2]) + Number(daysMatch[3]) / 60
  }
  const hmsMatch = /^(\d+):(\d+)(?::\d+)?$/.exec(trimmed)
  if (hmsMatch) {
    return Number(hmsMatch[1]) + Number(hmsMatch[2]) / 60
  }
  return undefined
}

function deriveRecommendedController(input: {
  environmentRole: HostEnvironmentRole
  primaryScheduler?: ClusterSchedulerKind
  loginMemoryLimitMiB?: number
  queues: readonly RemoteHostClusterQueueSummary[]
}): { controller: 'login' | 'batch'; reason: string } | undefined {
  if (!input.primaryScheduler) return undefined
  if (input.environmentRole === 'hpc-compute') {
    return {
      controller: 'login',
      reason:
        'Already inside a compute-node allocation; run the Nextflow controller directly in this job.'
    }
  }
  if (input.loginMemoryLimitMiB !== undefined && input.loginMemoryLimitMiB <= 4096) {
    return {
      controller: 'batch',
      reason: `Login node has a strict memory limit (${input.loginMemoryLimitMiB} MiB); submitting the Nextflow controller as a cluster batch job is recommended.`
    }
  }
  const hasLongQueue = input.queues.some((q) => {
    const hours = parseTimeLimitHours(q.timeLimit)
    return hours !== undefined && hours >= 48
  })
  if (input.primaryScheduler === 'slurm' && hasLongQueue) {
    return {
      controller: 'batch',
      reason:
        'Slurm cluster with long-running queue detected; submitting the Nextflow controller as a batch job avoids login-node limits.'
    }
  }
  return {
    controller: 'login',
    reason:
      'Compute-node nested job submission permissions are unverified; default to login-node background controller and switch to batch job if login-node long processes are restricted.'
  }
}

export function parseClusterCapabilities(
  rows: ReadonlyMap<string, string>,
  context: ClusterParseContext
): RemoteHostClusterCapabilities {
  const insideJob = parseInsideJob(rows)
  const schedulers = Object.fromEntries(
    CLUSTER_SCHEDULER_KINDS.map((kind) => [kind, schedulerCapability(kind, rows, context)])
  ) as Record<ClusterSchedulerKind, RemoteHostCapability>
  const primaryScheduler = pickPrimaryScheduler(schedulers, insideJob)
  const environmentRole = deriveEnvironmentRole({
    insideJob,
    primaryScheduler,
    sharedFileSystem: context.sharedFileSystem,
    moduleCapability: context.moduleCapability,
    slowComplete: context.slowComplete
  })
  const queues = parseQueues(rows, primaryScheduler)
  const defaultQueue = queues.find((q) => q.isDefault)?.name ?? queues[0]?.name
  const loginMemoryLimitMiB = parsePositiveInt(rows.get('cluster.login_mem_limit_mib')?.trim())
  const recommendedRuntime = deriveRecommendedRuntime(environmentRole, context)
  const controllerRec = deriveRecommendedController({
    environmentRole,
    primaryScheduler,
    loginMemoryLimitMiB,
    queues
  })

  return {
    environmentRole,
    ...(insideJob ? { insideJob } : {}),
    ...(primaryScheduler ? { primaryScheduler } : {}),
    schedulers,
    ...(queues.length > 0 ? { queues } : {}),
    ...(defaultQueue ? { defaultQueue } : {}),
    ...(loginMemoryLimitMiB !== undefined ? { loginMemoryLimitMiB } : {}),
    ...(recommendedRuntime ? { recommendedRuntime } : {}),
    recommendedScheduler: primaryScheduler ?? 'local',
    ...(controllerRec
      ? {
          recommendedController: controllerRec.controller,
          recommendedControllerReason: controllerRec.reason
        }
      : {})
  }
}

function populateLocalInsideJob(rows: Map<string, string>, env: NodeJS.ProcessEnv): void {
  const candidates: Array<readonly [ClusterSchedulerKind, string | undefined]> = [
    ['slurm', env.SLURM_JOB_ID],
    ['pbs', env.PBS_JOBID],
    ['lsf', env.LSB_JOBID],
    ['sge', env.SGE_ROOT ? env.JOB_ID : undefined]
  ]
  const active = candidates.find((entry) => Boolean(entry[1]))
  if (active && active[1]) {
    rows.set('cluster.inside_job.scheduler', active[0])
    rows.set('cluster.inside_job.id', active[1])
  }
}

function localCmdCapability(present: boolean): RemoteHostCapability {
  return { state: present ? 'available' : 'unavailable' }
}

/** Fast local-host cluster detection using env vars and PATH lookup (no slow cluster RPC). */
export function detectLocalClusterCapabilities(
  hasCommand: (name: string) => boolean,
  env: NodeJS.ProcessEnv = process.env
): RemoteHostClusterCapabilities {
  const rows = new Map<string, string>()
  populateLocalInsideJob(rows, env)

  const hasSbatch = hasCommand('sbatch')
  rows.set('cluster.scheduler.slurm.available', hasSbatch ? '1' : '0')
  if (hasCommand('qsub') && !hasSbatch) {
    const kind = hasCommand('qconf') || env.SGE_ROOT ? 'sge' : 'pbs'
    rows.set(`cluster.scheduler.${kind}.available`, '1')
  }
  rows.set('cluster.scheduler.lsf.available', hasCommand('bsub') ? '1' : '0')

  return parseClusterCapabilities(rows, {
    slowComplete: true,
    moduleCapability: localCmdCapability(hasCommand('modulecmd')),
    containerRuntimes: {
      docker: localCmdCapability(hasCommand('docker')),
      singularity: localCmdCapability(hasCommand('singularity')),
      apptainer: localCmdCapability(hasCommand('apptainer'))
    },
    condaCapability: localCmdCapability(hasCommand('conda') || hasCommand('micromamba'))
  })
}
