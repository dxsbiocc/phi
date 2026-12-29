/**
 * Reuse for `env_request`: bind to an existing environment that already provides every
 * requested package instead of solving a new `<base>-x<n>`. Candidates are the active
 * environment itself and sibling project environments derived from the same base (for
 * example an earlier CRAN source build). Remote requests make the same decision with the
 * same matching rule in remote-runtime/superset-reuse.ts.
 */
import {
  computeEnvId,
  condaSpecOf,
  parseEnvironmentRef,
  readEnvironmentIndex,
  resolveEnvRequestChannels,
  type EnvironmentIndex,
  type PhiPlatform,
  type SourcePackage
} from '../envs'
import {
  listProjectEnvironmentNames,
  readOverrides,
  writeOverrides
} from '../envs/project-environments'
import { compileSpecRequirement, type CompiledSpecRequirement } from '../envs/spec-satisfaction'
import type { EnvironmentBuilds } from './environment-builds'
import {
  describeEnvironment,
  readyEnvironment,
  type EnvironmentDescriptor
} from './environment-refs'

export interface ReusedEnvironment {
  ref: string
  envId: string
  name: string
  added: string[]
  notice: string
  sourcePackages?: Array<{ name: string; source: string; ref: string; sha256?: string }>
}

export async function reuseCompatibleEnvironment(input: {
  projectDir: string
  /** Ref the agent asked to extend; its override is pointed at the reused environment. */
  requestedRef: string
  packages: readonly string[]
  base: EnvironmentDescriptor
  builds: EnvironmentBuilds
  platform?: PhiPlatform
  agentDir?: string
  /**
   * Runtime root whose index must already list the reused environment as ready. Set before
   * the user confirms, so binding without asking never downloads or installs anything.
   */
  readyIn?: string
  signal?: AbortSignal
}): Promise<ReusedEnvironment | undefined> {
  let cachedIndex: EnvironmentIndex | null | undefined
  const getCachedIndex = (): EnvironmentIndex | null => {
    if (cachedIndex !== undefined) return cachedIndex
    try {
      cachedIndex = readEnvironmentIndex(input.readyIn!)
    } catch {
      cachedIndex = null
    }
    return cachedIndex
  }

  const reusable = findReusableEnvironment(input.projectDir, input.base, input.packages, {
    platform: input.platform,
    ...(input.readyIn !== undefined
      ? {
          isEligible: (desc) =>
            isMaterialized(input.readyIn!, desc, input.agentDir, getCachedIndex())
        }
      : {})
  })
  if (!reusable) return undefined
  const handle = await input.builds.start(reusable, { ref: reusable.ref })
  if (input.signal?.aborted) throw new Error('environment request aborted')
  if (reusable.ref !== input.base.ref) {
    retargetOverrides(input.projectDir, input.requestedRef, input.base.ref, reusable.ref)
  }
  const sourcePackages = reusable.spec.sourcePackages?.length
    ? reusable.spec.sourcePackages.map((pkg) => ({
        name: pkg.name,
        source: pkg.source,
        ref: pkg.ref,
        ...(pkg.sha256 ? { sha256: pkg.sha256 } : {})
      }))
    : undefined
  return {
    ref: reusable.ref,
    envId: handle.envId,
    name: reusable.spec.name,
    added: [...input.packages],
    notice: `Reused existing environment ${reusable.ref}, which already provides these packages; nothing new was installed`,
    ...(sourcePackages ? { sourcePackages } : {})
  }
}

export function findReusableEnvironment(
  projectDir: string,
  base: EnvironmentDescriptor,
  packages: readonly string[],
  options: { platform?: PhiPlatform; isEligible?: (desc: EnvironmentDescriptor) => boolean } = {}
): EnvironmentDescriptor | undefined {
  const compiledRequested = compileSpecRequirement(packages)
  if (!compiledRequested.valid) return undefined

  if (
    environmentProvidesCompiled(base, compiledRequested) &&
    (!options.isEligible || options.isEligible(base))
  ) {
    return base
  }
  const baseName = baseNameOf(base.ref, base.spec.name)
  const channels = resolveEnvRequestChannels(base.spec.channels, {
    includeBioconda: base.platform !== 'win32-x64',
    fallbackDefault: ['conda-forge']
  })
  const compiledBaseSpecs = compileSpecRequirement(condaStringSpecs(base))
  if (!compiledBaseSpecs.valid) return undefined

  const candidates: EnvironmentDescriptor[] = []
  for (const name of listProjectEnvironmentNames(projectDir)) {
    const ref = `project:${name}`
    if (ref === base.ref || !isSiblingName(name, baseName)) continue
    let candidate: EnvironmentDescriptor
    try {
      candidate = describeEnvironment(ref, { projectDir, platform: options.platform })
    } catch {
      continue
    }
    if (candidate.platform !== base.platform || candidate.runtime !== base.runtime) continue
    const candidateChannels = new Set(
      candidate.spec.channels.map((channel) => channel.trim().toLowerCase())
    )
    if (!channels.every((channel) => candidateChannels.has(channel.trim().toLowerCase()))) continue
    if (!containsSourcePackages(candidate.spec.sourcePackages, base.spec.sourcePackages)) continue
    const candidateCondaSpecs = condaStringSpecs(candidate)
    if (!environmentProvidesCompiled(candidate, compiledRequested, candidateCondaSpecs)) continue
    if (!compiledBaseSpecs.satisfiedBy(candidateCondaSpecs)) continue
    // Verify disk materialization after cheap in-memory spec checks so non-matching siblings
    // never hash lockfiles, while still filtering before picking the smallest ready candidate.
    if (options.isEligible && !options.isEligible(candidate)) continue
    candidates.push(candidate)
  }
  candidates.sort(
    (left, right) =>
      environmentSize(left) - environmentSize(right) || left.ref.localeCompare(right.ref)
  )
  return candidates[0]
}

/** Base name that project extensions of `ref` are numbered from (`<base>-x<n>`). */
export function baseNameOf(ref: string, specName: string): string {
  const parsed = parseEnvironmentRef(ref)
  if (parsed.kind === 'phi' || parsed.kind === 'plugin') return parsed.name
  if (parsed.kind === 'project') {
    const stripped = parsed.name.replace(/-x[1-9][0-9]*$/, '')
    if (stripped !== parsed.name) return stripped
    return parsed.name
  }
  return specName
}

/** Point `requested` and every override that targeted `previous` at `next` without self-cycles. */
export function retargetOverrides(
  projectDir: string,
  requested: string,
  previous: string,
  next: string
): void {
  const current = readOverrides(projectDir)
  const overrides = { ...current.overrides }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === previous) {
      if (key === next) delete overrides[key]
      else overrides[key] = next
    }
  }
  if (requested === next) delete overrides[requested]
  else overrides[requested] = next
  writeOverrides(projectDir, overrides)
}

function isSiblingName(name: string, baseName: string): boolean {
  if (!name.startsWith(`${baseName}-x`)) return false
  return /^[1-9][0-9]*$/.test(name.slice(baseName.length + 2))
}

function environmentProvidesCompiled(
  descriptor: EnvironmentDescriptor,
  compiledRequested: CompiledSpecRequirement,
  precomputedCondaSpecs?: readonly string[]
): boolean {
  const installedRPackages = new Set<string>()
  const installedRPackageVersions = new Map<string, string>()
  for (const pkg of descriptor.spec.sourcePackages ?? []) {
    if (pkg.language !== 'r') continue
    const lower = pkg.name.toLowerCase()
    installedRPackages.add(lower)
    if (pkg.source === 'cran' || /^\d+(?:[.-]\d+)*$/u.test(pkg.ref)) {
      installedRPackageVersions.set(lower, pkg.ref)
    }
  }
  return compiledRequested.satisfiedBy(precomputedCondaSpecs ?? condaStringSpecs(descriptor), {
    installedRPackages,
    installedRPackageVersions
  })
}

function condaStringSpecs(descriptor: EnvironmentDescriptor): string[] {
  return condaSpecOf(descriptor.spec, descriptor.platform).dependencies.filter(
    (dependency): dependency is string => typeof dependency === 'string'
  )
}

function sourcePackageKey(item: SourcePackage): string {
  return [
    item.language,
    item.name.toLowerCase(),
    item.source,
    item.repo ?? '',
    item.ref,
    (item.sha256 ?? '').toLowerCase()
  ].join('\0')
}

function containsSourcePackages(
  available: readonly SourcePackage[] | undefined,
  required: readonly SourcePackage[] | undefined
): boolean {
  if (!required || required.length === 0) return true
  if (!available || available.length === 0) return false
  const availableKeys = new Set<string>()
  for (const item of available) {
    availableKeys.add(sourcePackageKey(item))
  }
  return required.every((pkg) => availableKeys.has(sourcePackageKey(pkg)))
}

function isMaterialized(
  root: string,
  descriptor: EnvironmentDescriptor,
  agentDir?: string,
  preloadedIndex?: EnvironmentIndex | null
): boolean {
  if (preloadedIndex === null) return false
  const envId = computeEnvId({
    scope: descriptor.scope,
    owner: descriptor.owner,
    name: descriptor.spec.name,
    platform: descriptor.platform,
    lockText: descriptor.lockText,
    sourcePackages: descriptor.spec.sourcePackages,
    installation: descriptor.spec.installation
  })
  try {
    const index = preloadedIndex ?? readEnvironmentIndex(root)
    const entry = index.environments[envId]
    if (entry && entry.status !== 'ready') return false
    readyEnvironment(root, descriptor, { ...(agentDir ? { agentDir } : {}) })
    return true
  } catch {
    return false
  }
}

function environmentSize(descriptor: EnvironmentDescriptor): number {
  return descriptor.spec.dependencies.length + (descriptor.spec.sourcePackages?.length ?? 0)
}
