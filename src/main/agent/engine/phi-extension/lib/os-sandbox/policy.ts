import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, parse, resolve } from 'node:path'

import {
  HARD_DENY_RISK_REASONS,
  SANDBOX_ONE_SHOT_BYPASS_RISK_REASONS,
  type RiskReasonCode
} from '../../../../../../shared/tool-policy'
import {
  collectEphemeralRoots,
  collectManagedRuntimeSubdirs,
  collectSensitiveReadPaths,
  resolveCanonicalPath,
  type TrustZoneContext
} from '../trust-zones'
import type { OsSandboxPolicy, OsSandboxWrapOptions } from './types'

function normalizeForSet(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

function canonicalizeForPolicy(target: string): string {
  const normalized = resolve(target)
  try {
    return existsSync(normalized) ? realpathSync(normalized) : normalized
  } catch {
    return normalized
  }
}

function isFilesystemRoot(target: string): boolean {
  const parsed = parse(target)
  return parsed.root.length > 0 && target === parsed.root
}

function dedupeCanonicalPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of paths) {
    if (!raw || raw.trim().length === 0 || raw.includes('\0')) continue
    const canonical = canonicalizeForPolicy(raw)
    if (isFilesystemRoot(canonical)) continue
    const key = normalizeForSet(canonical)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(canonical)
  }
  return result
}

export interface BuildOsSandboxPolicyOptions {
  readonly allowNetwork?: boolean
}

/**
 * Compiles an `OsSandboxPolicy` directly from `TrustZoneContext` so the OS-level
 * sandbox and static risk classifier share a single source of truth.
 */
export function buildOsSandboxPolicy(
  ctx: TrustZoneContext,
  options?: BuildOsSandboxPolicyOptions
): OsSandboxPolicy {
  const home = ctx.homeDir ?? homedir()
  const canonicalCwd = resolveCanonicalPath(ctx.cwd, '.', home)
  const ephemeralRoots = collectEphemeralRoots(ctx.extraAllowedWriteRoots)
  const writableRoots = dedupeCanonicalPaths([canonicalCwd, ...ephemeralRoots])

  const managedRuntimeSubdirs = collectManagedRuntimeSubdirs(ctx.agentDir, home)
  const sharedRoots = ctx.sharedRoots ?? []
  const deniedWriteRoots = dedupeCanonicalPaths([...managedRuntimeSubdirs, ...sharedRoots])

  const sensitive = collectSensitiveReadPaths(ctx.agentDir, home)
  const deniedReadDirs = dedupeCanonicalPaths(sensitive.dirs)
  const deniedReadFiles = dedupeCanonicalPaths(sensitive.files)

  return {
    cwd: canonicalCwd,
    writableRoots,
    deniedReadDirs,
    deniedReadFiles,
    deniedWriteRoots,
    allowNetwork: options?.allowNetwork ?? true
  }
}

/**
 * Returns a one-shot policy copy with additional canonical `writableRoots`.
 * Sensitive read/write denials remain intact and always take precedence.
 */
export function extendOsSandboxPolicyWritableRoots(
  base: OsSandboxPolicy,
  extraRoots: readonly string[]
): OsSandboxPolicy {
  if (extraRoots.length === 0) return base
  const writableRoots = dedupeCanonicalPaths([...base.writableRoots, ...extraRoots])
  if (writableRoots.length === base.writableRoots.length) return base
  return { ...base, writableRoots }
}

function isExistingDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

const BROAD_CONTAINER_DIRS = new Set([
  '/users',
  '/home',
  '/volumes',
  '/mnt',
  '/media',
  '/private',
  '/var',
  '/private/var',
  '/etc',
  '/private/etc',
  '/usr',
  '/system',
  '/library',
  '/opt'
])

function canonicalHomeDir(homeDir?: string): string | undefined {
  const raw = homeDir ?? homedir()
  if (!raw || raw.trim().length === 0) return undefined
  const canonical = canonicalizeForPolicy(raw)
  return isFilesystemRoot(canonical) ? undefined : canonical
}

function sameCanonicalPath(a: string, b: string): boolean {
  if (process.platform === 'darwin' || process.platform === 'win32') {
    return a.toLowerCase() === b.toLowerCase()
  }
  return a === b
}

function isBroadGrantRoot(canonical: string, canonicalHome?: string): boolean {
  if (isFilesystemRoot(canonical)) return true
  if (canonicalHome) {
    if (sameCanonicalPath(canonical, canonicalHome)) return true
    const homeParent = dirname(canonicalHome)
    if (!isFilesystemRoot(homeParent) && sameCanonicalPath(canonical, homeParent)) return true
  }
  const key =
    process.platform === 'darwin' || process.platform === 'win32'
      ? canonical.toLowerCase()
      : canonical
  return BROAD_CONTAINER_DIRS.has(key)
}

function normalizeOverrideTargetPath(target: string, cwd?: string, homeDir?: string): string {
  const trimmed = target.trim()
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const baseHome = homeDir ?? homedir()
    return resolve(baseHome, trimmed.slice(2))
  }
  return cwd ? resolve(cwd, trimmed) : resolve(trimmed)
}

function resolveExistingWritableGrantPath(
  target: string,
  cwd?: string,
  homeDir?: string
): string | undefined {
  if (target.includes('\0')) return undefined
  const normalized = normalizeOverrideTargetPath(target, cwd, homeDir)
  if (normalized.includes('\0') || isFilesystemRoot(normalized)) return undefined
  const canonicalHome = canonicalHomeDir(homeDir)

  if (existsSync(normalized)) {
    const canonical = canonicalizeForPolicy(normalized)
    if (isBroadGrantRoot(canonical, canonicalHome)) return undefined
    return canonical
  }

  let current = normalized
  let missingChild = normalized
  for (let depth = 0; depth < 64; depth += 1) {
    const parent = dirname(current)
    if (parent === current || isFilesystemRoot(parent)) return undefined
    if (existsSync(parent)) {
      if (!isExistingDirectory(parent)) return undefined
      const canonicalParent = canonicalizeForPolicy(parent)
      if (isFilesystemRoot(canonicalParent)) return undefined
      // Never widen a missing child under $HOME or a broad mount/system container
      // (e.g. ~/new_out/sub/a.tsv or /Volumes/Unmounted/a.tsv) into write access
      // over the entire parent container; scope to the first missing child instead.
      if (isBroadGrantRoot(canonicalParent, canonicalHome)) {
        const relativeLeaf = missingChild.slice(parent.length).replace(/^[/\\]+/, '')
        return relativeLeaf ? resolve(canonicalParent, relativeLeaf) : undefined
      }
      return canonicalParent
    }
    missingChild = parent
    current = parent
  }
  return undefined
}

export interface ApprovedToolSandboxOverrideInput {
  readonly toolName: string
  readonly cwd?: string
  /** Optional explicit cwd from the shell tool input (resolved relative to `cwd`). */
  readonly inputCwd?: string
  readonly outsideProject?: string
  readonly riskReasons?: readonly string[]
  readonly riskTargetPath?: string
  readonly homeDir?: string
  readonly bypassOnce?: boolean
}

/**
 * Derives the narrowest one-shot OS sandbox override needed so a user-approved
 * shell tool call is not immediately re-blocked by the kernel sandbox.
 */
export function deriveSandboxOverrideFromApproval(
  input: ApprovedToolSandboxOverrideInput
): OsSandboxWrapOptions | undefined {
  if (input.toolName !== 'bash' && input.toolName !== 'powershell') return undefined
  const reasons = input.riskReasons ?? []
  if (reasons.some((reason) => HARD_DENY_RISK_REASONS.has(reason as RiskReasonCode))) {
    return undefined
  }
  if (input.bypassOnce === true) {
    return { bypass: true }
  }
  if (
    reasons.some((reason) => SANDBOX_ONE_SHOT_BYPASS_RISK_REASONS.has(reason as RiskReasonCode))
  ) {
    return { bypass: true }
  }
  const target = input.riskTargetPath?.trim() || input.outsideProject?.trim()
  if (!target) return undefined
  const trimmedInputCwd = input.inputCwd?.trim()
  const effectiveCwd = trimmedInputCwd
    ? normalizeOverrideTargetPath(trimmedInputCwd, input.cwd, input.homeDir)
    : input.cwd
  const grantPath = resolveExistingWritableGrantPath(target, effectiveCwd, input.homeDir)
  return grantPath ? { extraWritableRoots: [grantPath] } : undefined
}

export interface PendingSandboxOverrideStore {
  record(toolCallId: string, override: OsSandboxWrapOptions): void
  consume(toolCallId: string): OsSandboxWrapOptions | undefined
}

const MAX_PENDING_SANDBOX_OVERRIDES = 128

export function createPendingSandboxOverrideStore(): PendingSandboxOverrideStore {
  const pending = new Map<string, OsSandboxWrapOptions>()
  return {
    record(toolCallId, override) {
      if (!toolCallId) return
      if (pending.has(toolCallId)) {
        pending.delete(toolCallId)
      } else if (pending.size >= MAX_PENDING_SANDBOX_OVERRIDES) {
        const oldestKey = pending.keys().next().value
        if (oldestKey !== undefined) pending.delete(oldestKey)
      }
      pending.set(toolCallId, override)
    },
    consume(toolCallId) {
      const value = pending.get(toolCallId)
      if (value !== undefined) pending.delete(toolCallId)
      return value
    }
  }
}
