import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

import {
  extractToolCallTargetPaths,
  matchesGlobalProtectedPath,
  type ToolPolicyCall,
  type ToolPolicyDecision,
  type ToolPolicySnapshot
} from '../../../../../shared/tool-policy'

export interface GlobalProtectedPathRealPathHelpers {
  readonly expandHome: (raw: string) => string
  readonly resolveNearestRealPath: (target: string) => string
  readonly readOnlyFileTools: ReadonlySet<string>
}

function resolveProtectedPathRules(
  protectedPaths: readonly string[],
  baseCwd: string | undefined,
  helpers: GlobalProtectedPathRealPathHelpers
): string[] {
  return protectedPaths.flatMap((rule) => {
    const trimmed = rule.trim()
    if (!trimmed || trimmed.includes('*') || trimmed.includes('?')) return [trimmed]
    if (!trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.startsWith('~')) {
      return [trimmed]
    }
    const expanded = helpers.expandHome(trimmed)
    const resolved = isAbsolute(expanded)
      ? helpers.resolveNearestRealPath(expanded)
      : baseCwd
        ? helpers.resolveNearestRealPath(resolve(baseCwd, expanded))
        : expanded
    return resolved !== trimmed ? [trimmed, resolved] : [trimmed]
  })
}

function resolveTargetCandidate(
  targetPath: string,
  targetCwd: string | undefined,
  expandHome: (raw: string) => string
): string | undefined {
  const expanded = expandHome(targetPath)
  if (isAbsolute(expanded)) return expanded
  return targetCwd ? resolve(targetCwd, expanded) : undefined
}

export function evaluateGlobalProtectedPathRealPath(
  snapshot: ToolPolicySnapshot,
  call: ToolPolicyCall,
  helpers: GlobalProtectedPathRealPathHelpers
): ToolPolicyDecision | undefined {
  const protectedPaths = snapshot.globalRules?.protectedPaths
  if (!protectedPaths || protectedPaths.length === 0) return undefined
  const baseCwd = call.cwd ?? snapshot.projectRoot
  const realHomeDir = helpers.resolveNearestRealPath(call.homeDir ?? homedir())
  const resolvedRules = resolveProtectedPathRules(protectedPaths, baseCwd, helpers)
  const isReadOnly =
    helpers.readOnlyFileTools.has(call.toolName) ||
    call.toolName === 'ls' ||
    call.toolName === 'search'

  for (const target of extractToolCallTargetPaths(call, baseCwd)) {
    const targetCwd = target.cwd ?? baseCwd
    const candidatePath = resolveTargetCandidate(target.path, targetCwd, helpers.expandHome)
    if (!candidatePath) continue
    const realTarget = helpers.resolveNearestRealPath(candidatePath)
    if (
      !matchesGlobalProtectedPath(realTarget, resolvedRules, {
        cwd: targetCwd,
        homeDir: realHomeDir
      })
    ) {
      continue
    }
    if (!isReadOnly) return { action: 'deny', reason: 'global_protected_path' }
    if (snapshot.permissionMode !== 'full') {
      return { action: 'ask', kind: 'high_risk', reason: 'global_protected_path' }
    }
  }
  return undefined
}
