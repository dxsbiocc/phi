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
  const seenKeys = new Set<string>()
  const pushUnique = (cap: KnownDirectCapability): void => {
    const key = `${cap.kind}:${cap.id.toLowerCase()}`
    if (seenKeys.has(key)) return
    seenKeys.add(key)
    caps.push(cap)
  }
  for (const w of options.snapshot.capabilityCatalog?.installedWrappers ?? []) {
    pushUnique({
      kind: 'wrapper',
      id: w.id,
      ...(w.source ? { source: w.source as KnownDirectCapability['source'] } : {}),
      ...(w.packageId ? { packageId: w.packageId } : {})
    })
  }
  for (const pkg of options.snapshot.capabilityCatalog?.catalogPackages ?? []) {
    if (pkg.type === 'wrapper' || pkg.type === 'skill' || pkg.type === 'mcp') {
      pushUnique({
        kind: pkg.type,
        id: pkg.id,
        source: 'official_package',
        packageId: pkg.id
      })
    }
  }
  for (const skillName of options.skillNames ?? []) {
    if (skillName.trim()) {
      pushUnique({ kind: 'skill', id: skillName.trim() })
    }
  }
  for (const m of options.mcpSummaries) {
    const parsed = parseMcpToolName(m.name)
    const server = m.server ?? parsed.server ?? m.name
    const tool = m.tool ?? parsed.tool ?? m.name
    pushUnique({ kind: 'mcp', id: `${server}/${tool}`, server, tool })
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
  readonly activeIntents?: readonly import('../../../../shared/planRunTypes').PlanMethodIntent[]
}): DiscoveryContext {
  const executionHost: 'local' | 'ssh' =
    options.record.executionHost === 'ssh' || options.record.remoteProject != null
      ? 'ssh'
      : 'local'
  const mode: DiscoveryContext['mode'] = options.isPlanReview
    ? 'plan_review'
    : options.hasActivePlanExecution || options.workMode === 'plan_execute'
      ? 'plan_execute'
      : 'direct'
  const forbiddenIds: string[] = []
  const preferredIds: string[] = []
  const requiredRefs: import('../phi-extension').CanonicalCapabilityRef[] = []
  for (const intent of options.activeIntents ?? []) {
    if (intent.target.kind === 'methodology') {
      if (intent.mode === 'forbidden') forbiddenIds.push(intent.target.name)
      continue
    }
    const cap = intent.target
    const capId =
      cap.kind === 'mcp'
        ? cap.server && cap.tool
          ? `${cap.server}/${cap.tool}`
          : (cap.server ?? cap.tool ?? cap.id ?? '')
        : (cap.id ?? '')
    if (!capId) continue
    if (intent.mode === 'forbidden') forbiddenIds.push(capId)
    else if (intent.mode === 'preferred') preferredIds.push(capId)
    else if (intent.mode === 'required' && cap.kind !== 'inspect' && cap.kind !== 'script') {
      requiredRefs.push({
        kind: cap.kind,
        id: capId,
        ...(cap.server ? { server: cap.server } : {}),
        ...(cap.tool ? { tool: cap.tool } : {}),
        ...(cap.source ? { source: cap.source } : {}),
        ...(cap.packageId ? { packageId: cap.packageId } : {})
      })
    }
  }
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
    registeredTools: [...new Set([...options.customToolNames, ...options.sessionToolNames])],
    ...(forbiddenIds.length > 0 ? { forbiddenIds } : {}),
    ...(preferredIds.length > 0 ? { preferredIds } : {}),
    ...(requiredRefs.length > 0 ? { requiredRefs } : {})
  }
}

/**
 * Enforces §2.3 MCP execution locality gating on SSH sessions:
 * - `desktop_host_bound` (and undeclared locality, fail-closed) are blocked on SSH.
 * - `desktop_remote_safe` is permitted on SSH only when `record.mcpEgressAuthorized === true`.
 * - `remote_worker_supported` / `worker_local` / `target_bound` are permitted.
 */
export function filterDesktopMcpToolsForHost<T extends { readonly name: string }>(
  tools: T[],
  record: Record<string, unknown>,
  snapshot?: SessionResourceSnapshot
): void {
  if (record.executionHost !== 'ssh' && record.remoteProject == null) return
  const catalogPackages = snapshot?.capabilityCatalog?.catalogPackages ?? []
  const normalizeAlias = (value: string): string =>
    value.trim().toLowerCase().replaceAll('_', '-')
  const egressAuthorized = record.mcpEgressAuthorized === true
  const filtered = tools.filter((tool) => {
    const serverName = tool.name.startsWith('mcp__') ? tool.name.split('__')[1] : undefined
    const serverNorm = serverName ? normalizeAlias(serverName) : undefined
    const toolNorm = normalizeAlias(tool.name)
    const pkg = catalogPackages.find(
      (p) =>
        p.type === 'mcp' &&
        ((serverNorm !== undefined && normalizeAlias(p.id) === serverNorm) ||
          normalizeAlias(p.id) === toolNorm)
    )
    const toolLocality =
      typeof (tool as { executionLocality?: unknown }).executionLocality === 'string'
        ? (tool as { executionLocality?: string }).executionLocality
        : undefined
    const locality = pkg?.executionLocality ?? toolLocality ?? 'desktop_host_bound'
    if (locality === 'desktop_remote_safe') return egressAuthorized
    return (
      locality === 'remote_worker_supported' ||
      locality === 'worker_local' ||
      locality === 'target_bound'
    )
  })
  tools.splice(0, tools.length, ...filtered)
}
