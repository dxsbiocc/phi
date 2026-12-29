import { existsSync } from 'node:fs'
import type { TrustZoneContext } from '../trust-zones'
import { compileBwrapCommandPrefix, probeBwrap, wrapBwrapCommand } from './bwrap'
import {
  buildOsSandboxPolicy,
  extendOsSandboxPolicyWritableRoots,
  type BuildOsSandboxPolicyOptions
} from './policy'
import { compileSeatbeltProfile, probeSeatbelt, wrapSeatbeltCommand } from './seatbelt'
import type {
  OsSandboxPolicy,
  OsSandboxProbeResult,
  OsSandboxRuntime,
  OsSandboxWrapOptions
} from './types'
import { probeWindowsSandbox, wrapWindowsCommand } from './windows'

export * from './types'
export {
  buildOsSandboxPolicy,
  createPendingSandboxOverrideStore,
  deriveSandboxOverrideFromApproval,
  extendOsSandboxPolicyWritableRoots,
  type ApprovedToolSandboxOverrideInput,
  type PendingSandboxOverrideStore
} from './policy'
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
export {
  buildWindowsPowershellCachePrelude,
  probeWindowsSandbox,
  wrapWindowsCommand,
  type WindowsSandboxShellKind
} from './windows'
export { OS_SANDBOX_DENIAL_HINT, appendSandboxDenialHint, detectSandboxDenial } from './diagnostics'

const probeCache = new Map<string, OsSandboxProbeResult>()

/**
 * Probes OS-level sandbox availability once per platform and caches the result
 * for the lifetime of the process (< 10ms one-time cost).
 */
export function probeOsSandbox(
  platform: NodeJS.Platform = process.platform,
  options?: { bypassCache?: boolean; helperPath?: string }
): OsSandboxProbeResult {
  const helperPath = options?.helperPath ?? process.env.PHI_HELPER_PATH
  const cacheKey = `${platform}:${helperPath ?? ''}`
  if (!options?.bypassCache) {
    const cached = probeCache.get(cacheKey)
    if (cached) return cached
  }

  let result: OsSandboxProbeResult
  if (platform === 'darwin') {
    result = probeSeatbelt(platform)
  } else if (platform === 'linux') {
    result = probeBwrap(platform)
  } else if (platform === 'win32') {
    result = probeWindowsSandbox(platform, helperPath)
  } else {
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
  readonly helperPath?: string
  readonly probeOverride?: OsSandboxProbeResult
}

function resolveEffectivePolicy(
  base: OsSandboxPolicy,
  wrapOptions?: OsSandboxWrapOptions
): OsSandboxPolicy {
  return wrapOptions?.extraWritableRoots?.length
    ? extendOsSandboxPolicyWritableRoots(base, wrapOptions.extraWritableRoots)
    : base
}

function createSeatbeltRuntime(policy: OsSandboxPolicy): OsSandboxRuntime {
  const compiledProfile = compileSeatbeltProfile(policy)
  return {
    backend: 'seatbelt',
    available: true,
    enforcesFilesystemBoundary: true,
    policy,
    wrapBashCommand: (command, wrapOptions) => {
      if (wrapOptions?.bypass) return undefined
      const profile = wrapOptions?.extraWritableRoots?.length
        ? compileSeatbeltProfile(resolveEffectivePolicy(policy, wrapOptions))
        : compiledProfile
      return wrapSeatbeltCommand(command, profile)
    }
  }
}

function createBwrapRuntime(policy: OsSandboxPolicy): OsSandboxRuntime {
  const compiledPrefix = compileBwrapCommandPrefix(policy)
  return {
    backend: 'bwrap',
    available: true,
    enforcesFilesystemBoundary: true,
    policy,
    wrapBashCommand: (command, wrapOptions) => {
      if (wrapOptions?.bypass) return undefined
      // bwrap cannot bind-mount a non-existent path inside `--ro-bind / /`.
      // If a user-approved one-shot grant targets a path that does not exist yet
      // (e.g. creating a new directory under $HOME), bypass bwrap for this
      // single approved invocation instead of silently dropping the grant.
      if (wrapOptions?.extraWritableRoots?.some((root) => !existsSync(root))) {
        return undefined
      }
      const needsCustomPrefix =
        Boolean(wrapOptions?.extraWritableRoots?.length) ||
        (wrapOptions?.cwd !== undefined && wrapOptions.cwd !== policy.cwd)
      const prefix = needsCustomPrefix
        ? compileBwrapCommandPrefix(
            resolveEffectivePolicy(policy, wrapOptions),
            undefined,
            undefined,
            wrapOptions?.cwd
          )
        : compiledPrefix
      return wrapBwrapCommand(command, prefix)
    }
  }
}

function createWindowsRuntime(policy: OsSandboxPolicy, helperPath: string): OsSandboxRuntime {
  return {
    backend: 'win-restricted',
    available: true,
    // Phase 3a enforces Job Object process-tree cleanup only; filesystem ACL
    // restriction is not active yet, so static risk checks must stay strict.
    enforcesFilesystemBoundary: false,
    policy,
    wrapBashCommand: (command, wrapOptions) =>
      wrapOptions?.bypass
        ? undefined
        : wrapWindowsCommand(
            command,
            'bash',
            helperPath,
            resolveEffectivePolicy(policy, wrapOptions),
            wrapOptions?.cwd
          ),
    wrapPowershellCommand: (command, wrapOptions) =>
      wrapOptions?.bypass
        ? undefined
        : wrapWindowsCommand(
            command,
            'powershell',
            helperPath,
            resolveEffectivePolicy(policy, wrapOptions),
            wrapOptions?.cwd
          )
  }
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
  const helperPath = options?.helperPath ?? process.env.PHI_HELPER_PATH
  const probe =
    options?.probeOverride ??
    probeOsSandbox(options?.platform ?? process.platform, {
      ...(helperPath ? { helperPath } : {})
    })

  if (!probe.available || probe.backend === 'none') {
    return {
      backend: 'none',
      available: false,
      enforcesFilesystemBoundary: false,
      ...(probe.reason ? { reason: probe.reason } : {}),
      policy,
      wrapBashCommand: () => undefined
    }
  }

  if (probe.backend === 'seatbelt') return createSeatbeltRuntime(policy)
  if (probe.backend === 'bwrap') return createBwrapRuntime(policy)
  if (probe.backend === 'win-restricted' && helperPath) {
    return createWindowsRuntime(policy, helperPath)
  }

  return {
    backend: 'none',
    available: false,
    enforcesFilesystemBoundary: false,
    reason: 'unsupported-backend',
    policy,
    wrapBashCommand: () => undefined
  }
}
