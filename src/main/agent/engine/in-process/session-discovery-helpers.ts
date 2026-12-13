/**
 * Main-session dynamic discovery context & Direct/Auto capability catalog
 * helpers (§3.1 / §4.2), extracted from `session-creation.ts` to keep
 * main-process files cohesive and below the 1000-line boundary.
 */

import type {
  DiscoveryContext,
  KnownDirectCapability,
  PhiExtensionEnvironmentBinding
} from '../phi-extension'
import {
  parseMcpToolName,
  type CapabilityMcpToolSummary
} from '../phi-extension/lib/capabilities-block'
import type { SessionResourceSnapshot } from './session-resource-input'
import { stringValue } from './common'

export function collectKnownDirectCapabilities(options: {
  readonly snapshot: SessionResourceSnapshot
  readonly mcpSummaries: readonly CapabilityMcpToolSummary[]
  readonly skillNames?: readonly string[]
}): KnownDirectCapability[] {
  const caps: KnownDirectCapability[] = []
  for (const w of options.snapshot.capabilityCatalog?.installedWrappers ?? []) {
    caps.push({
      kind: 'wrapper',
      id: w.id,
      ...(w.source ? { source: w.source as KnownDirectCapability['source'] } : {}),
      ...(w.packageId ? { packageId: w.packageId } : {})
    })
  }
  for (const skillName of options.skillNames ?? []) {
    if (skillName.trim()) {
      caps.push({ kind: 'skill', id: skillName.trim() })
    }
  }
  for (const m of options.mcpSummaries) {
    const parsed = parseMcpToolName(m.name)
    const server = m.server ?? parsed.server ?? m.name
    const tool = m.tool ?? parsed.tool ?? m.name
    caps.push({ kind: 'mcp', id: `${server}/${tool}`, server, tool })
  }
  return caps
}

export function buildMainDiscoveryContext(options: {
  readonly record: Record<string, unknown>
  readonly cwd: string
  readonly prompt: string
  readonly workMode: string
  readonly isPlanReview: boolean
  readonly hasActivePlanExecution: boolean
  readonly snapshot: SessionResourceSnapshot
  readonly permissionVersion: number
  readonly environmentBinding?: PhiExtensionEnvironmentBinding
  readonly customToolNames: readonly string[]
  readonly sessionToolNames: readonly string[]
}): DiscoveryContext {
  const executionHost: 'local' | 'ssh' =
    options.record.executionHost === 'ssh' || options.record.remoteProject !== undefined
      ? 'ssh'
      : 'local'
  const mode: DiscoveryContext['mode'] = options.isPlanReview
    ? 'plan_review'
    : options.hasActivePlanExecution || options.workMode === 'plan_execute'
      ? 'plan_execute'
      : 'direct'
  return {
    projectId: stringValue(options.record.projectId, options.cwd),
    taskGoal: options.prompt,
    role: 'main',
    mode,
    executionHost,
    platform: process.platform,
    catalogGeneration: options.snapshot.capabilityCatalog?.generation ?? 'default',
    permissionVersion: options.permissionVersion,
    envFingerprint: options.environmentBinding?.ref ?? 'unbound',
    egressAuthorized: options.record.mcpEgressAuthorized === true,
    registeredTools: [...new Set([...options.customToolNames, ...options.sessionToolNames])]
  }
}
