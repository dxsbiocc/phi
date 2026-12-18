import type {
  MissingToolCandidateSource,
  MissingToolId,
  MissingToolPrompt,
  MissingToolRejectReason
} from '../../../shared/agentInteractionTypes'
import type { RemoteDoctorReport } from '../../../shared/remoteDoctorTypes'
import type { RemoteContainerRuntime } from '../../../shared/wrapperRemoteTypes'
import type { ResolvedMissingToolChoice } from '../host-requests/missing-tool-prompt'

export interface MissingToolCandidate {
  path: string
  source: MissingToolCandidateSource
  version?: string
}

export type WrapperRecoverableTool = 'nextflow' | 'micromamba' | 'docker' | 'singularity'

export interface RemoteWrapperToolRecoveryInput {
  runtimeSessionId: string
  hostProfileId: string
  profile: RemoteContainerRuntime
  report: RemoteDoctorReport
  installLocation: string
  micromambaInstallLocation?: string
}

export interface RemoteWrapperToolRecoveryDependencies {
  search(tool: WrapperRecoverableTool): Promise<MissingToolCandidate[]>
  prompt(input: MissingToolPrompt): Promise<ResolvedMissingToolChoice>
  validate(
    tool: WrapperRecoverableTool,
    path: string
  ): Promise<{ ok: true; path: string } | { ok: false; error: MissingToolRejectReason }>
  save(tool: WrapperRecoverableTool, path: string): Promise<void>
  installNextflow(location?: string): Promise<string>
  installMicromamba?(location?: string): Promise<string>
  onUnavailableRuntime?: (
    tool: 'docker' | 'singularity',
    report: RemoteDoctorReport
  ) => string | undefined
  rerun(): Promise<RemoteDoctorReport>
}

export type RemoteWrapperToolRecoveryResult =
  { status: 'ready'; report: RemoteDoctorReport } | { status: 'blocked'; error: string }

interface RequiredTool {
  id: WrapperRecoverableTool
  promptId: MissingToolId
  label: string
  installable: boolean
}

function failed(report: RemoteDoctorReport, id: string): boolean {
  return report.checks.some((check) => check.id === id && check.status === 'error')
}

function requiredTool(
  report: RemoteDoctorReport,
  profile: RemoteContainerRuntime
): RequiredTool | undefined {
  if (failed(report, 'nextflow') || failed(report, 'java')) {
    return { id: 'nextflow', promptId: 'nextflow', label: 'Nextflow', installable: true }
  }
  if (!failed(report, 'runtime')) return undefined
  if (profile === 'conda') {
    return {
      id: 'micromamba',
      promptId: 'micromamba',
      label: 'Conda / micromamba',
      installable: true
    }
  }
  if (profile === 'docker') {
    return { id: 'docker', promptId: 'docker', label: 'Docker', installable: false }
  }
  return {
    id: 'singularity',
    promptId: 'singularity',
    label: 'Singularity / Apptainer',
    installable: false
  }
}

function promptRequest(
  input: RemoteWrapperToolRecoveryInput,
  tool: RequiredTool,
  candidates: MissingToolCandidate[],
  canInstall: boolean
): MissingToolPrompt {
  return {
    runtimeSessionId: input.runtimeSessionId,
    tool: { id: tool.promptId, label: tool.label },
    candidates,
    ...(canInstall
      ? {
          install:
            tool.id === 'micromamba'
              ? {
                  environment: 'phi-micromamba',
                  location: input.micromambaInstallLocation ?? input.installLocation,
                  packages: ['micromamba'],
                  approximateSize: 'about 12 MiB download'
                }
              : {
                  environment: 'phi-nextflow',
                  location: input.installLocation,
                  packages: ['nextflow', 'openjdk>=17'],
                  approximateSize: 'about 350 MiB download'
                }
        }
      : {})
  }
}

function declined(tool: RequiredTool): RemoteWrapperToolRecoveryResult {
  return {
    status: 'blocked',
    error: `${tool.label} is missing and the user declined to choose or install it.`
  }
}

function canInstallTool(
  tool: RequiredTool,
  dependencies: RemoteWrapperToolRecoveryDependencies
): boolean {
  if (!tool.installable) return false
  return tool.id === 'micromamba' ? Boolean(dependencies.installMicromamba) : true
}

function installSelectedTool(
  tool: RequiredTool,
  location: string | undefined,
  dependencies: RemoteWrapperToolRecoveryDependencies
): Promise<string> | undefined {
  if (!canInstallTool(tool, dependencies)) return undefined
  return tool.id === 'micromamba'
    ? dependencies.installMicromamba?.(location)
    : dependencies.installNextflow(location)
}

const MAX_PROMPTS = 3

export async function recoverRemoteWrapperTools(
  input: RemoteWrapperToolRecoveryInput,
  dependencies: RemoteWrapperToolRecoveryDependencies
): Promise<RemoteWrapperToolRecoveryResult> {
  let current = input.report
  let rejectedPath: MissingToolPrompt['rejectedPath']
  for (let attempt = 0; attempt < MAX_PROMPTS; attempt += 1) {
    const tool = requiredTool(current, input.profile)
    if (!tool) return { status: 'ready', report: current }
    const candidates = await dependencies.search(tool.id).catch(() => [])
    const installable = canInstallTool(tool, dependencies)
    if (
      !installable &&
      candidates.length === 0 &&
      (tool.id === 'docker' || tool.id === 'singularity') &&
      dependencies.onUnavailableRuntime
    ) {
      const guidance = dependencies.onUnavailableRuntime(tool.id, current)
      if (guidance) return { status: 'blocked', error: guidance }
    }
    const choice = await dependencies.prompt({
      ...promptRequest(input, tool, candidates, installable),
      ...(rejectedPath ? { rejectedPath } : {})
    })
    rejectedPath = undefined
    if (choice.action === 'cancel') return declined(tool)
    let path: string
    if (choice.action === 'install') {
      const installPromise = installSelectedTool(tool, choice.location, dependencies)
      if (!installPromise) return declined(tool)
      path = await installPromise
    } else {
      const validation = await dependencies.validate(tool.id, choice.path)
      if (!validation.ok) {
        // Ask again with the reason in the card; the user decides whether to retry or cancel.
        rejectedPath = { path: choice.path, reason: validation.error }
        continue
      }
      path = validation.path
    }
    await dependencies.save(tool.id, path)
    current = await dependencies.rerun()
  }
  if (rejectedPath) {
    return {
      status: 'blocked',
      error: `The ${rejectedPath.path} path was not accepted (${rejectedPath.reason}).`
    }
  }
  const remaining = requiredTool(current, input.profile)
  return remaining
    ? {
        status: 'blocked',
        error: `${remaining.label} is still unavailable after validating the selected path.`
      }
    : { status: 'ready', report: current }
}
