import { remoteSetupCopy } from './remoteSetupCopy'
import {
  normalizeCondaMirrorBaseUrl,
  normalizeRegistryMirrorHost,
  type WrapperMirrorSettings
} from '../../../../../shared/wrapperMirrorTypes'
import {
  isBatchController,
  type RemoteContainerRuntime,
  type RemoteController,
  type RemoteHpcSettings,
  type RemoteScheduler
} from '../../../../../shared/wrapperRemoteTypes'

/**
 * Form state for a connection's HPC run settings. Everything is a string so it binds to
 * text fields directly; the conversions below decide what actually gets saved.
 */
export interface HpcDraft {
  /** Where the Nextflow head process runs. */
  controller: RemoteController
  /** Extra sbatch flags for the head job (only used when it is a Slurm job). */
  controllerOptions: string
  scheduler: RemoteScheduler
  runtime: RemoteContainerRuntime
  queue: string
  account: string
  clusterOptions: string
  queueSize: string
  singularityCacheDir: string
  nextflowBin: string
  /** One shell command per line, run before Nextflow (e.g. `module load nextflow`). */
  setupText: string
  /** Nextflow config appended to every run on this connection. */
  nextflowConfig: string
  /** Optional per-host Docker Hub mirror override (`''` = inherit global, `'direct'` = official). */
  dockerRegistryMirror: string
  /** Optional per-host Quay.io mirror override (`''` = inherit global, `'direct'` = official). */
  quayRegistryMirror: string
  /** Optional per-host Conda mirror base URL override (`''` = inherit global, `'direct'` = official). */
  condaMirrorBaseUrl: string
}

export const EMPTY_HPC_DRAFT: HpcDraft = {
  controller: 'login',
  controllerOptions: '',
  scheduler: 'slurm',
  runtime: 'singularity',
  queue: '',
  account: '',
  clusterOptions: '',
  queueSize: '',
  singularityCacheDir: '',
  nextflowBin: '',
  setupText: '',
  nextflowConfig: '',
  dockerRegistryMirror: '',
  quayRegistryMirror: '',
  condaMirrorBaseUrl: ''
}

export function hpcDraftFromSettings(hpc: RemoteHpcSettings | undefined): HpcDraft {
  if (!hpc) return EMPTY_HPC_DRAFT
  return {
    controller: hpc.controller ?? 'login',
    controllerOptions: hpc.controllerOptions ?? '',
    scheduler: hpc.scheduler,
    runtime: hpc.runtime ?? 'singularity',
    queue: hpc.queue ?? '',
    account: hpc.account ?? '',
    clusterOptions: hpc.clusterOptions ?? '',
    queueSize: hpc.queueSize ? String(hpc.queueSize) : '',
    singularityCacheDir: hpc.singularityCacheDir ?? '',
    nextflowBin: hpc.nextflowBin ?? '',
    setupText: (hpc.setupCommands ?? []).join('\n'),
    nextflowConfig: hpc.nextflowConfig ?? '',
    dockerRegistryMirror: hpc.mirrors?.dockerRegistry ?? '',
    quayRegistryMirror: hpc.mirrors?.quayRegistry ?? '',
    condaMirrorBaseUrl: hpc.mirrors?.condaMirrorBaseUrl ?? ''
  }
}

function present(value: string): string | undefined {
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function clusterDraftFields(draft: HpcDraft): Partial<RemoteHpcSettings> {
  if (draft.scheduler === 'local') return {}
  const queueSize = Number(draft.queueSize)
  const queue = present(draft.queue)
  const account = present(draft.account)
  const clusterOptions = present(draft.clusterOptions)
  return {
    ...(queue ? { queue } : {}),
    ...(account ? { account } : {}),
    ...(clusterOptions ? { clusterOptions } : {}),
    ...(Number.isInteger(queueSize) && queueSize > 0 ? { queueSize } : {})
  }
}

export function hpcSettingsFromDraft(draft: HpcDraft): RemoteHpcSettings {
  const isCluster = draft.scheduler !== 'local'
  const setupCommands = draft.setupText
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const controller: RemoteController = !isCluster
    ? 'login'
    : draft.scheduler !== 'slurm' && draft.controller === 'sbatch'
      ? 'batch'
      : draft.controller
  const headOptions = isBatchController(controller) ? present(draft.controllerOptions) : undefined
  const singularityCacheDir = present(draft.singularityCacheDir)
  const nextflowBin = present(draft.nextflowBin)
  const nextflowConfig = present(draft.nextflowConfig)
  const dockerRegistry = normalizeRegistryMirrorHost(draft.dockerRegistryMirror, {
    allowDirect: true
  })
  const quayRegistry = normalizeRegistryMirrorHost(draft.quayRegistryMirror, { allowDirect: true })
  const condaMirrorBaseUrl = normalizeCondaMirrorBaseUrl(draft.condaMirrorBaseUrl, {
    allowDirect: true
  })
  const mirrors: WrapperMirrorSettings = {
    ...(dockerRegistry ? { dockerRegistry } : {}),
    ...(quayRegistry ? { quayRegistry } : {}),
    ...(condaMirrorBaseUrl ? { condaMirrorBaseUrl } : {})
  }
  return {
    scheduler: draft.scheduler,
    runtime: draft.runtime,
    controller,
    ...(headOptions ? { controllerOptions: headOptions } : {}),
    ...clusterDraftFields(draft),
    ...(singularityCacheDir ? { singularityCacheDir } : {}),
    ...(nextflowBin ? { nextflowBin } : {}),
    ...(setupCommands.length > 0 ? { setupCommands } : {}),
    ...(Object.keys(mirrors).length > 0 ? { mirrors } : {}),
    ...(nextflowConfig ? { nextflowConfig } : {})
  }
}

/** The first problem with the draft, in the words shown to the user, or null. */
export function hpcDraftError(draft: HpcDraft): string | null {
  if (draft.scheduler === 'local' && isBatchController(draft.controller)) {
    return remoteSetupCopy.directControllerError
  }
  if (draft.scheduler !== 'slurm' && draft.controller === 'sbatch') {
    return remoteSetupCopy.directControllerError
  }
  if (draft.queueSize.trim()) {
    const size = Number(draft.queueSize)
    if (!Number.isInteger(size) || size <= 0) return remoteSetupCopy.queueSizeError
  }
  if (isBatchController(draft.controller) && present(draft.controllerOptions)) {
    if (!draft.controllerOptions.trim().startsWith('-')) {
      return remoteSetupCopy.controllerOptionsError
    }
  }
  if (present(draft.singularityCacheDir) && !draft.singularityCacheDir.trim().startsWith('/')) {
    return remoteSetupCopy.singularityCacheError
  }
  if (present(draft.nextflowBin) && !draft.nextflowBin.trim().startsWith('/')) {
    return remoteSetupCopy.nextflowPathError
  }
  if (normalizeRegistryMirrorHost(draft.dockerRegistryMirror, { allowDirect: true }) === null) {
    return remoteSetupCopy.containerMirrorError
  }
  if (normalizeRegistryMirrorHost(draft.quayRegistryMirror, { allowDirect: true }) === null) {
    return remoteSetupCopy.containerMirrorError
  }
  if (normalizeCondaMirrorBaseUrl(draft.condaMirrorBaseUrl, { allowDirect: true }) === null) {
    return remoteSetupCopy.condaMirrorError
  }
  return null
}
