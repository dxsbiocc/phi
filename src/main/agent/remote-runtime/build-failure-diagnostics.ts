export type RemoteBuildFailureCategory =
  | 'package_not_found'
  | 'solver_conflict'
  | 'transient_network'
  | 'capacity_or_permission'
  | 'unknown'

export interface RemoteBuildFailureDiagnosis {
  category: RemoteBuildFailureCategory
  retryable: boolean
  offendingSpec?: string
  /** Every missing spec reported by the solver, in output order (deduplicated). */
  offendingSpecs?: string[]
  guidance: string
}

/** Error thrown for a failed remote build, carrying the structured diagnosis. */
export class RemoteBuildFailureError extends Error {
  readonly diagnosis: RemoteBuildFailureDiagnosis

  constructor(message: string, diagnosis: RemoteBuildFailureDiagnosis) {
    super(message)
    this.name = 'RemoteBuildFailureError'
    this.diagnosis = diagnosis
  }
}

const CAPACITY_OR_PERMISSION_RE =
  /disk quota exceeded|\bedquot\b|quota exceeded|no space left|\benospc\b|not enough space|read-only file system|\berofs\b|permission denied|\beacces\b|\beperm\b/iu

// micromamba 2.x prints the missing spec on its own tree line, separate from
// "The following package could not be installed", e.g.
//     └─ r-omicwas =* * does not exist (perhaps a typo or a missing channel).
const MAMBA_MISSING_SPEC_LINE_RE =
  /^[ \t│├└─]*(?!package\b|error\b|warning\b|info\b|critical\b|debug\b)([A-Za-z0-9_][A-Za-z0-9_.+:-]*)\b[^\n]*?\bdoes not exist\b/gmu

const PACKAGE_NOT_FOUND_RE =
  /nothing provides requested\b|could not find package\b|package .+ does not exist|does not exist \(perhaps a typo or a missing channel\)|no matching distribution found|was not found in the package registry|packagesnotfounderror|cannot find package/iu

const SOLVER_CONFLICT_RE =
  /could not solve for environment specs|unsatisfiable|no solution found when resolving dependencies|cannot be installed because there are no viable options|conflicting dependencies|(?:version|package|dependency)\s+conflict|conflicts?\s+with\b|incompatible\s+with\b|because .+ depends on/iu

const TRANSIENT_NETWORK_RE =
  /resolve host|network is unreachable|connection reset|connection refused|timed? out|\betimedout\b|\beconnreset\b|ssl (?:error|handshake|certificate|connect|eof)|tlsv1|certificate verify failed|(?:failed|error|unable|could not).{0,40}repodata|repodata.{0,40}(?:failed|error|timeout|404|502|503)|http (?:429|502|503|504)|download failed|failed to download|temporary failure in name resolution/iu

const OFFENDING_SPEC_PATTERNS = [
  /nothing provides requested\s+([^\s,;:'"]+)/giu,
  /no matching distribution found for\s+([^\s,;:'"]+)/giu,
  /package\s+['"`]?([^\s,;:'"`]+)['"`]?\s+was not found in the package registry/giu,
  /could not find package\s+['"`]?([^\s,;:'"`]+)['"`]?/giu
] as const

function extractOffendingSpecs(output: string): string[] {
  const specs: string[] = []
  const add = (value: string | undefined): void => {
    const spec = value?.trim()
    if (spec && !specs.includes(spec)) specs.push(spec)
  }
  for (const match of output.matchAll(MAMBA_MISSING_SPEC_LINE_RE)) add(match[1])
  for (const pattern of OFFENDING_SPEC_PATTERNS) {
    for (const match of output.matchAll(pattern)) add(match[1])
  }
  return specs
}

export function classifyRemoteBuildFailure(
  output: string,
  backend: 'conda' | 'uv'
): RemoteBuildFailureDiagnosis {
  if (CAPACITY_OR_PERMISSION_RE.test(output)) {
    return {
      category: 'capacity_or_permission',
      retryable: false,
      guidance:
        'Server disk space, inode quota, or write permission prevented the build. Free space or remove unreferenced remote environments in Settings → Remote Hosts before retrying.'
    }
  }

  if (PACKAGE_NOT_FOUND_RE.test(output)) {
    const offendingSpecs = extractOffendingSpecs(output)
    const offendingSpec = offendingSpecs[0]
    const specHint = offendingSpecs.length > 0 ? ` (${offendingSpecs.join(', ')})` : ''
    const namingGuidance =
      backend === 'conda'
        ? 'Do not retry with identical specs. On conda-forge/bioconda, R packages use `r-<lowercase>` (CRAN) or `bioconductor-<lowercase>` (Bioconductor), e.g. `r-wgcna`, `bioconductor-deseq2`; verify exact package names before calling env_request again. A requested `r-*` package that exists only on CRAN is installed from CRAN source automatically, so this error means the name is not on CRAN either (or it is a Bioconductor/GitHub package).'
        : 'Do not retry with identical specs. Verify the exact PyPI package name and version constraint before calling env_request again.'
    return {
      category: 'package_not_found',
      retryable: false,
      ...(offendingSpec ? { offendingSpec, offendingSpecs } : {}),
      guidance: `Requested package was not found${specHint}. ${namingGuidance}`
    }
  }

  if (SOLVER_CONFLICT_RE.test(output)) {
    const guidance =
      backend === 'conda'
        ? 'Dependency solver conflict. Do not retry with identical specs: relax strict version pins, drop conflicting packages, or separate R (`phi:r@1`) and Python (`phi:python@1`) packages into distinct environments.'
        : 'Dependency solver conflict. Do not retry with identical specs: relax version pins or verify wheel compatibility with the environment Python version.'
    return {
      category: 'solver_conflict',
      retryable: false,
      guidance
    }
  }

  if (TRANSIENT_NETWORK_RE.test(output)) {
    return {
      category: 'transient_network',
      retryable: true,
      guidance:
        'Transient network or mirror failure. Previously downloaded packages remain in the shared remote cache, so retrying once (or switching mirror/proxy) will reuse cached artifacts.'
    }
  }

  return {
    category: 'unknown',
    retryable: false,
    guidance: ''
  }
}

export function formatRemoteBuildFailure(input: {
  backend: 'conda' | 'uv'
  label?: string
  detail: string
  exitCode: number | null
}): string {
  const trimmed = input.detail.trim()
  const baseMessage =
    input.backend === 'conda'
      ? `micromamba environment creation failed on the server: ${trimmed || `exit code ${input.exitCode}`}`
      : `Remote uv ${input.label ?? 'build'} failed on the server: ${trimmed || `exit code ${input.exitCode}`}`
  const diagnosis = classifyRemoteBuildFailure(trimmed, input.backend)
  if (diagnosis.category === 'unknown' || !diagnosis.guidance) {
    return baseMessage
  }
  return `${baseMessage}\n[${diagnosis.category}] ${diagnosis.guidance}`
}
