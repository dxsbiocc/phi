import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve, sep } from 'node:path'

import {
  collectEphemeralRoots,
  collectManagedRuntimeSubdirs,
  collectSensitiveReadPaths,
  resolveCanonicalPath,
  type TrustZoneContext
} from '../trust-zones'
import type { OsSandboxPolicy } from './types'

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

function dedupeCanonicalPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of paths) {
    if (!raw || raw.trim().length === 0) continue
    const canonical = canonicalizeForPolicy(raw)
    if (canonical === sep) continue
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
