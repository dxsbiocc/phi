import type {
  RemoteHostCapability,
  RemoteHostCapabilityProfile
} from '../../../shared/remoteDoctorTypes'
import type { RemoteContainerRuntime } from '../../../shared/wrapperRemoteTypes'
import { selectedRuntimeCapability } from '../workspace-host/capability-doctor'

export interface RemoteRuntimeSummary {
  singularity: RemoteHostCapability | undefined
  docker: RemoteHostCapability | undefined
  conda: RemoteHostCapability | undefined
  availableRuntimes: RemoteContainerRuntime[]
}

const RUNTIME_UNAVAILABLE_LOG_PATTERN =
  /The cluster check failed|singularity\s*\/\s*apptainer|nextflow.*not found|micromamba.*not found|docker.*not found/i

const RUNTIME_FAILURE_LOG_PATTERN =
  /The cluster check failed|singularity\s*\/\s*apptainer|Unable to find image|Failed to pull Singularity image|Failed to create (?:Conda|Mamba|Micromamba) environment|(?:conda|mamba|micromamba): error:|Error response from daemon|registry-1\.docker\.io|context deadline exceeded|manifest unknown|Command exit status:\s*125|nextflow.*not found|micromamba.*not found|docker.*not found/i

function formatCapabilityLine(
  label: string,
  capability: RemoteHostCapability | undefined,
  options: { installableNote?: string; knownUnavailable?: boolean } = {}
): string {
  if (options.knownUnavailable) {
    return `- ${label}: unavailable${options.installableNote ? ` — ${options.installableNote}` : ''}`
  }
  if (capability?.state === 'available') {
    const detail = capability.version ? ` (${capability.version})` : ''
    return `- ${label}: available${detail}`
  }
  if (capability?.state === 'degraded') {
    const reason = capability.reason ? ` (${capability.reason})` : ''
    return `- ${label}: uncertain${reason}`
  }
  if (!capability) {
    return `- ${label}: not detected${options.installableNote ? ` — ${options.installableNote}` : ''}`
  }
  return `- ${label}: unavailable${options.installableNote ? ` — ${options.installableNote}` : ''}`
}

export const REMOTE_RUNTIME_PRIORITY: readonly RemoteContainerRuntime[] = [
  'singularity',
  'docker',
  'conda'
]

/** True when a wrapper manifest summary declares `(Requires Docker/Singularity)`. */
export function wrapperRequiresContainerRuntime(summary: string | undefined): boolean {
  return /\(Requires Docker\/Singularity\)/i.test(summary ?? '')
}

/** True when a wrapper manifest summary declares `(Requires host DRAGEN hardware)`. */
export function wrapperRequiresHostDragen(summary: string | undefined): boolean {
  return /\(Requires host DRAGEN hardware\)/i.test(summary ?? '')
}

export function summarizeRemoteRuntimeCapabilities(
  profile: RemoteHostCapabilityProfile | undefined
): RemoteRuntimeSummary {
  const singularity = profile ? selectedRuntimeCapability(profile, 'singularity') : undefined
  const docker = profile ? selectedRuntimeCapability(profile, 'docker') : undefined
  const conda = profile ? selectedRuntimeCapability(profile, 'conda') : undefined
  const availableRuntimes: RemoteContainerRuntime[] = []
  if (singularity?.state === 'available') availableRuntimes.push('singularity')
  if (docker?.state === 'available') availableRuntimes.push('docker')
  if (conda?.state === 'available') availableRuntimes.push('conda')
  return { singularity, docker, conda, availableRuntimes }
}

/**
 * Selects the highest-priority available remote runtime from a probed host capability profile
 * (`singularity` -> `docker` -> `conda`). Returns `undefined` when no runtime is detected available.
 */
export function selectPreferredRemoteRuntime(
  profile: RemoteHostCapabilityProfile | undefined,
  exclude?: ReadonlySet<RemoteContainerRuntime>
): RemoteContainerRuntime | undefined {
  if (!profile) return undefined
  const { availableRuntimes } = summarizeRemoteRuntimeCapabilities(profile)
  for (const candidate of REMOTE_RUNTIME_PRIORITY) {
    if (exclude?.has(candidate)) continue
    if (availableRuntimes.includes(candidate)) return candidate
  }
  return undefined
}

export function formatRuntimeSelectionGuidance(input: {
  hostAlias: string
  requestedProfile?: RemoteContainerRuntime
  failedRuntimes?: ReadonlySet<RemoteContainerRuntime>
  profileExplicit: boolean
  requiresContainer?: boolean
  capabilityProfile?: RemoteHostCapabilityProfile
}): string {
  const summary = summarizeRemoteRuntimeCapabilities(input.capabilityProfile)
  const headline =
    input.profileExplicit && input.requestedProfile
      ? `Selected Wrapper runtime "${input.requestedProfile}" is unavailable on server ${input.hostAlias}.`
      : input.requiresContainer
        ? `No available container runtime ("singularity" or "docker") was detected on server ${input.hostAlias} (this Wrapper requires Docker/Singularity and does not support Conda).`
        : `No available default Wrapper runtime is configured for server ${input.hostAlias}.`

  const condaLine = input.requiresContainer
    ? '- conda (Conda / Mamba / Micromamba): unsupported by this Wrapper (requires Docker/Singularity)'
    : formatCapabilityLine('conda (Conda / Mamba / Micromamba)', summary.conda, {
        knownUnavailable: input.requestedProfile === 'conda' || input.failedRuntimes?.has('conda'),
        installableNote:
          'Phi can prompt to install managed micromamba to the recommended default directory or a custom path'
      })
  const actionLine = input.requiresContainer
    ? `[Agent action required] This Wrapper requires a container runtime and cannot run under \`conda\`. Ask the user which container runtime (\`singularity\` or \`docker\`) they want to use or configure on ${input.hostAlias} (e.g. via \`module load\` or a custom binary path), then retry \`wrapper_run\` with their chosen container \`profile\`.`
    : `[Agent action required] Ask the user which container or virtual environment (\`docker\`, \`singularity\`, or \`conda\`) they want to use on ${input.hostAlias}, then retry \`wrapper_run\` with their chosen \`profile\`. Once confirmed, Phi will save that choice as the default for ${input.hostAlias} and prompt to install or locate any missing tool (such as Nextflow or micromamba).`

  const lines = [
    headline,
    'Detected runtime capabilities on this server:',
    formatCapabilityLine('singularity (Singularity / Apptainer)', summary.singularity, {
      knownUnavailable:
        input.requestedProfile === 'singularity' || input.failedRuntimes?.has('singularity')
    }),
    formatCapabilityLine('docker (Docker)', summary.docker, {
      knownUnavailable: input.requestedProfile === 'docker' || input.failedRuntimes?.has('docker')
    }),
    condaLine,
    '',
    actionLine
  ]
  return lines.join('\n')
}

export function isRuntimeUnavailableFailureLog(logTail: string): boolean {
  return RUNTIME_UNAVAILABLE_LOG_PATTERN.test(logTail)
}

export function isContainerOrEnvironmentFailureLog(logTail: string): boolean {
  return RUNTIME_FAILURE_LOG_PATTERN.test(logTail)
}

export function formatAsyncWrapperRecoveryGuidance(input: {
  profile: string
  logTail: string
  host?: string
  requiresContainer?: boolean
}): string | undefined {
  const rejectsConda = /does not support Conda|Conda environments cannot be used/i.test(
    input.logTail
  )
  if (rejectsConda && input.profile === 'conda') {
    const where = input.host ? ` on ${input.host}` : ''
    return `[Agent recovery guidance] This Wrapper requires a container runtime (\`singularity\` or \`docker\`) and cannot run with \`profile: "conda"\`${where}. Retry with \`profile: "singularity"\` or \`profile: "docker"\` if available, or ask the user to provide a container runtime.`
  }
  if (!isContainerOrEnvironmentFailureLog(input.logTail)) return undefined
  const where = input.host ? ` on ${input.host}` : ''
  if (input.profile !== 'conda') {
    if (input.requiresContainer || rejectsConda) {
      const alt = input.profile === 'singularity' ? 'docker' : 'singularity'
      return `[Agent recovery guidance] This container-only Wrapper failed due to a container runtime or image pull issue (profile "${input.profile}"${where}). Do not switch to \`conda\` (unsupported by this Wrapper); try \`profile: "${alt}"\` if available or ask the user to configure a working container mirror/cache.`
    }
    return `[Agent recovery guidance] This run failed due to a container runtime or image pull issue (profile "${input.profile}"${where}). Do not blindly retry the same failing profile; ask the user whether to switch to \`profile: "conda"\` (or configure a working container mirror/cache) and re-run with their choice.`
  }
  return `[Agent recovery guidance] This run failed due to an environment or tool issue (profile "${input.profile}"${where}). Inspect the error above, verify available tools or ask the user how to proceed before retrying.`
}

const MAX_DIAGNOSTIC_CHARS = 600

function trimDiagnostic(text: string, maxChars: number): string {
  const clean = text.trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`
}

const DIAGNOSTIC_NOISE_PATTERNS = [
  /^Run 'docker run --help'/i,
  /^\(empty\)$/i,
  /^Tip:\s/i,
  /^--\s*Check\s+['"]?\.nextflow\.log/i,
  /^WARN:\s*Got an interrupted exception/i,
  /^\|?\s*java\.lang\.InterruptedException/i
]

function isDiagnosticNoise(line: string): boolean {
  return DIAGNOSTIC_NOISE_PATTERNS.some((re) => re.test(line))
}

function lastMatchedBlockLines(normalized: string, pattern: RegExp): string[] {
  const matches = [...normalized.matchAll(pattern)]
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const body = matches[i]?.[1]
    if (!body?.trim()) continue
    const lines = body
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !isDiagnosticNoise(line))
    if (lines.length > 0) return lines
  }
  return []
}

/**
 * Extracts a concise, user-readable failure reason from `nextflow.log` so the
 * Background Jobs detail panel shows why a Wrapper failed instead of only `exit -1`.
 */
export function extractWrapperFailureDiagnostic(
  logTail: string | undefined,
  maxChars = MAX_DIAGNOSTIC_CHARS
): string | undefined {
  if (!logTail) return undefined
  const normalized = logTail.replace(/\r\n/g, '\n').trim()
  if (!normalized) return undefined

  const commandErrorLines = lastMatchedBlockLines(
    normalized,
    /Command error:\s*\n([\s\S]*?)(?:\n\s*\nWork dir:|\n\s*Work dir:|\n\s*Tip:|\n\s*-- Check|\n\s*ERROR ~|$)/gi
  )
  if (commandErrorLines.length > 0) return trimDiagnostic(commandErrorLines.join('\n'), maxChars)

  const causedByLines = lastMatchedBlockLines(
    normalized,
    /Caused by:\s*\n?([\s\S]*?)(?:\n\s*Command executed:|\n\s*Command exit status:|\n\s*Work dir:|\n\s*Tip:|\n\s*-- Check|\n\s*ERROR ~|$)/gi
  )
  if (causedByLines.length > 0) {
    return trimDiagnostic(causedByLines.slice(0, 4).join('\n'), maxChars)
  }

  const nextflowErrorIndex = normalized.lastIndexOf('ERROR ~')
  if (nextflowErrorIndex >= 0) {
    const lines = normalized
      .slice(nextflowErrorIndex)
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !isDiagnosticNoise(line))
      .slice(0, 6)
    if (lines.length > 0) return trimDiagnostic(lines.join('\n'), maxChars)
  }

  const commandOutputLines = lastMatchedBlockLines(
    normalized,
    /Command output:\s*\n([\s\S]*?)(?:\n\s*Command error:|\n\s*Work dir:|\n\s*Tip:|\n\s*-- Check|\n\s*ERROR ~|$)/gi
  )
  if (commandOutputLines.length > 0) {
    const highSignal = commandOutputLines.filter((line) =>
      /WARNING:|ERROR:|FATAL:|Missing output|nothing to do|OutOfMemory|No such file/i.test(line)
    )
    const picked = (highSignal.length > 0 ? highSignal : commandOutputLines.slice(-4)).slice(0, 4)
    if (picked.length > 0) return trimDiagnostic(picked.join('\n'), maxChars)
  }

  const tailLines = normalized
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !isDiagnosticNoise(line))
    .slice(-4)
  return tailLines.length > 0 ? trimDiagnostic(tailLines.join('\n'), maxChars) : undefined
}
