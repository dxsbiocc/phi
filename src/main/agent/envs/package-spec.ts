const ALLOWED_CHANNEL_PREFIXES = new Set(['conda-forge', 'bioconda'])
const CONDA_MATCH_SPEC_RE =
  /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\s*[=<>!~]=?[^\s,;]+(,[<>=!~]=?[^\s,;]+)*)?$/

/**
 * Validates and normalizes one user/model-supplied conda match spec.
 * Trims surrounding whitespace and strips a single allowlisted `conda-forge::`
 * or `bioconda::` prefix (case-insensitive) before validating the match spec.
 */
export function normalizeCondaMatchSpec(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error(`invalid conda match spec '${String(value)}'`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new Error(`invalid conda match spec '${value}'`)
  }
  let normalized = trimmed
  const separatorIndex = trimmed.indexOf('::')
  if (separatorIndex !== -1) {
    const channel = trimmed.slice(0, separatorIndex)
    const rest = trimmed.slice(separatorIndex + 2)
    if (!ALLOWED_CHANNEL_PREFIXES.has(channel.toLowerCase())) {
      throw new Error(
        `channel prefixes other than conda-forge and bioconda are not allowed: '${trimmed}'`
      )
    }
    if (rest.length === 0 || rest.includes('::')) {
      throw new Error(`invalid conda match spec '${trimmed}'`)
    }
    normalized = rest
  }
  if (!CONDA_MATCH_SPEC_RE.test(normalized)) {
    throw new Error(`invalid conda match spec '${trimmed}'`)
  }
  const packageName = normalized.split(/[\s=<>!~]/, 1)[0] ?? normalized
  if (packageName.toLowerCase() === 'pip') {
    throw new Error('pip packages are not allowed')
  }
  return normalized
}

/**
 * Returns a deduplicated copy of `baseChannels` and ensures `bioconda` appears
 * after `conda-forge` on non-Windows targets without mutating `baseChannels`.
 */
export function resolveEnvRequestChannels(
  baseChannels: readonly string[],
  options: { includeBioconda: boolean; fallbackDefault?: readonly string[] }
): string[] {
  const seed = baseChannels.length > 0 ? baseChannels : (options.fallbackDefault ?? [])
  const channels: string[] = []
  for (const channel of seed) {
    if (!channels.includes(channel)) channels.push(channel)
  }
  if (!options.includeBioconda || channels.includes('bioconda')) {
    return channels
  }
  const condaForgeIndex = channels.indexOf('conda-forge')
  if (condaForgeIndex >= 0) {
    channels.splice(condaForgeIndex + 1, 0, 'bioconda')
  } else {
    channels.push('bioconda')
  }
  return channels
}
