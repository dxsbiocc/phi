import type { TrustZoneContext } from '../trust-zones'
import { compileBwrapCommandPrefix, probeBwrap, wrapBwrapCommand } from './bwrap'
import { buildOsSandboxPolicy, type BuildOsSandboxPolicyOptions } from './policy'
import { compileSeatbeltProfile, probeSeatbelt, wrapSeatbeltCommand } from './seatbelt'
import type { OsSandboxProbeResult, OsSandboxRuntime } from './types'

export * from './types'
export { buildOsSandboxPolicy } from './policy'
export {
  buildBwrapArgs,
  compileBwrapCommandPrefix,
  probeBwrap,
  wrapBwrapCommand,
  type BwrapPathClassifier,
  type BwrapPathKind
} from './bwrap'
export {
  compileSeatbeltProfile,
  escapeSbplString,
  probeSeatbelt,
  wrapSeatbeltCommand
} from './seatbelt'
export { OS_SANDBOX_DENIAL_HINT, appendSandboxDenialHint, detectSandboxDenial } from './diagnostics'

const probeCache = new Map<string, OsSandboxProbeResult>()

/**
 * Probes OS-level sandbox availability once per platform and caches the result
 * for the lifetime of the process (< 10ms one-time cost).
 */
export function probeOsSandbox(
  platform: NodeJS.Platform = process.platform,
  options?: { bypassCache?: boolean }
): OsSandboxProbeResult {
  const cacheKey = platform
  if (!options?.bypassCache) {
    const cached = probeCache.get(cacheKey)
    if (cached) return cached
  }

  let result: OsSandboxProbeResult
  if (platform === 'darwin') {
    result = probeSeatbelt(platform)
  } else if (platform === 'linux') {
    result = probeBwrap(platform)
  } else {
    // Phase 3 (Windows helper) plugs in here.
    result = { backend: 'none', available: false, reason: 'backend-not-implemented' }
  }

  if (!options?.bypassCache) {
    probeCache.set(cacheKey, result)
  }
  return result
}

export function clearOsSandboxProbeCache(): void {
  probeCache.clear()
}

export interface CreateOsSandboxRuntimeOptions extends BuildOsSandboxPolicyOptions {
  readonly platform?: NodeJS.Platform
  readonly probeOverride?: OsSandboxProbeResult
}

/**
 * Creates a session-scoped `OsSandboxRuntime` with pre-compiled policy rules so
 * per-command wrapping is O(1) with zero redundant filesystem/profile work.
 */
export function createOsSandboxRuntime(
  ctx: TrustZoneContext,
  options?: CreateOsSandboxRuntimeOptions
): OsSandboxRuntime {
  const policy = buildOsSandboxPolicy(ctx, options)
  const probe = options?.probeOverride ?? probeOsSandbox(options?.platform ?? process.platform)

  if (!probe.available || probe.backend === 'none') {
    return {
      backend: 'none',
      available: false,
      ...(probe.reason ? { reason: probe.reason } : {}),
      policy,
      wrapBashCommand: () => undefined
    }
  }

  if (probe.backend === 'seatbelt') {
    const compiledProfile = compileSeatbeltProfile(policy)
    return {
      backend: 'seatbelt',
      available: true,
      policy,
      wrapBashCommand: (command: string) => wrapSeatbeltCommand(command, compiledProfile)
    }
  }

  if (probe.backend === 'bwrap') {
    const compiledPrefix = compileBwrapCommandPrefix(policy)
    return {
      backend: 'bwrap',
      available: true,
      policy,
      wrapBashCommand: (command: string) => wrapBwrapCommand(command, compiledPrefix)
    }
  }

  return {
    backend: 'none',
    available: false,
    reason: 'unsupported-backend',
    policy,
    wrapBashCommand: () => undefined
  }
}
