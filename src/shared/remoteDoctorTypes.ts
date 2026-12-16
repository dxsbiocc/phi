import type { RemoteContainerRuntime, RemoteController } from './wrapperRemoteTypes'
import type {
  RemoteRuntimeRootCapabilityProfile,
  RemoteRuntimeRootCheckResult,
  RemoteRuntimeRootSource
} from './remoteRuntimeRootTypes'

export interface RemoteDoctorOptions {
  /** Automatic probes stay non-interactive. A manual test omits this and may prompt. */
  userInitiated?: boolean
  scope?: 'connection' | 'workspace' | 'full'
  scheduler?: 'local' | 'slurm'
  controller?: RemoteController
  runtime?: RemoteContainerRuntime
  nextflowBin?: string
  containerRuntimeBin?: string
  micromambaBin?: string
  refreshCapabilities?: boolean
  runtimeRootOverride?: {
    source: Exclude<RemoteRuntimeRootSource, 'default'>
    configured?: string
  }
}

export type RemoteDoctorStatus = 'ok' | 'warning' | 'error'
export type RemoteDoctorReadiness = 'verified' | 'deferred' | 'blocked'

export interface RemoteDoctorCheck {
  id: string
  status: RemoteDoctorStatus
  message: string
  suggestion?: string
}

export type RemoteHostCapabilityState = 'available' | 'degraded' | 'unavailable'

export interface RemoteHostCapability {
  state: RemoteHostCapabilityState
  reason?: string
  version?: string
}

export interface RemoteHostCapabilityProfile {
  platform: {
    os: string
    arch: string
    libc?: {
      name: 'glibc' | 'musl' | 'unknown'
      version?: string
    }
  }
  helperVersion?: string
  helperCompatibility?: RemoteHostCapability
  probedAt: string
  fs: RemoteHostCapability
  exec: RemoteHostCapability
  background: RemoteHostCapability
  pty: RemoteHostCapability
  watch: RemoteHostCapability
  forwardPort: RemoteHostCapability
  probe?: RemoteHostCapability
  prerequisites?: {
    perl: RemoteHostCapability
    python3: RemoteHostCapability
    tar: RemoteHostCapability
    sha256sum: RemoteHostCapability
  }
  storage?: {
    homeWritable: RemoteHostCapability
    homeExecutable: RemoteHostCapability
    availableSpaceKiB: number | null
    availableSpace?: RemoteHostCapability
    sharedFileSystem: RemoteHostCapability
  }
  runtimeRoot?: RemoteRuntimeRootCapabilityProfile
  toolchain: {
    git: RemoteHostCapability
    nextflow: RemoteHostCapability
    java: RemoteHostCapability
    conda: RemoteHostCapability
    sbatch: RemoteHostCapability
    containerRuntime: RemoteHostCapability
    containerRuntimes?: {
      docker: RemoteHostCapability
      singularity: RemoteHostCapability
      apptainer: RemoteHostCapability
      podman: RemoteHostCapability
    }
    module: RemoteHostCapability
  }
}

export interface RemoteDoctorReport {
  hostProfileId: string
  checkedAt: string
  ok: boolean
  /** Distinguishes fully verified hosts from hosts with deferred/warning checks or blocking errors. */
  readiness?: RemoteDoctorReadiness
  checks: RemoteDoctorCheck[]
  capabilityProfile?: RemoteHostCapabilityProfile
  runtimeRootCheck?: RemoteRuntimeRootCheckResult
}

export interface RemoteNextflowInstallResult {
  path: string
  alreadyInstalled: boolean
}
