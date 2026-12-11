import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, parse, resolve } from 'node:path'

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
    if (!raw || raw.trim().length === 0) continue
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

const BYPASS_APPROVAL_RISK_REASONS = new Set([
  'unmanaged_host_pkg_install',
  'privilege_escalation',
  'protected_read'
])

function resolveExistingWritableGrantPath(target: string): string | undefined {
  const normalized = resolve(target)
  if (isFilesystemRoot(normalized)) return undefined
  if (existsSync(normalized)) {
    const canonical = canonicalizeForPolicy(normalized)
    return isFilesystemRoot(canonical) ? undefined : canonical
  }
  const parent = dirname(normalized)
  if (parent !== normalized && !isFilesystemRoot(parent) && existsSync(parent)) {
    const canonicalParent = canonicalizeForPolicy(parent)
    return isFilesystemRoot(canonicalParent) ? undefined : canonicalParent
  }
  return undefined
}

export interface ApprovedToolSandboxOverrideInput {
  readonly toolName: string
  readonly outsideProject?: string
  readonly riskReasons?: readonly string[]
  readonly riskTargetPath?: string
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
  if (reasons.some((reason) => BYPASS_APPROVAL_RISK_REASONS.has(reason))) {
    return { bypass: true }
  }
  const target = input.riskTargetPath || input.outsideProject
  if (!target) return undefined
  const grantPath = resolveExistingWritableGrantPath(target)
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
      if (pending.size >= MAX_PENDING_SANDBOX_OVERRIDES) {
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
