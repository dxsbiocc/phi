import {
  BUILTIN_READ_ONLY_TOOL_CLASSIFICATIONS,
  hasGlobalSecurityRules,
  type GlobalSecurityPolicy,
  type OutsideProjectGrant,
  type ToolClassification,
  type ToolPermissionMode,
  type ToolPolicySnapshot
} from '../../../shared/tool-policy'
import { readAppSettings } from '../app-settings'
import { getPhiEngine } from '../engine/in-process-engine'
import { sharedDesktopMcpApprovalGate } from '../engine/kernel-host/desktop-mcp-approval-gate'
import { SessionRoutingEngine } from '../engine/session-routing-engine'
import type { PhiSessionCreateParams } from '../engine/types'
import { getProject, getProjectByCwd } from '../projects'
import {
  listSessionOutsideProjectGrants,
  onSessionOutsideProjectGrantChanged
} from '../outside-project-session-grants'
import { findPhiSessionById } from './session-store'

const MAX_TRACKED_POLICY_VERSIONS = 2048

const policyVersions = new Map<string, number>()

type SkillToolClassificationsProvider = () => Readonly<Record<string, ToolClassification>>
let skillToolClassificationsProvider: SkillToolClassificationsProvider | undefined

export type LivePermissionModeResolver = (input: {
  readonly logicalSessionId: string
  readonly phiSessionId?: string
  readonly cwd: string
}) => ToolPermissionMode | undefined

export type LiveSessionIdentityResolver = (logicalSessionId: string) =>
  | {
      readonly sessionKey?: string
      readonly phiSessionId?: string
    }
  | undefined

let livePermissionModeResolver: LivePermissionModeResolver | undefined
let liveSessionIdentityResolver: LiveSessionIdentityResolver | undefined

export function policyVersionKeyForParams(
  logicalSessionId: string,
  params: Pick<PhiSessionCreateParams, 'phiSessionId' | 'remoteProject'>
): string {
  return params.remoteProject?.phiSessionId ?? params.phiSessionId ?? logicalSessionId
}

export function currentPolicySnapshotVersion(sessionKey: string): number {
  return policyVersions.get(sessionKey || '__default__') ?? 0
}

export function advancePolicySnapshotVersionFloor(
  sessionKey: string,
  floorVersion: number
): boolean {
  const key = sessionKey || '__default__'
  if (!Number.isInteger(floorVersion) || floorVersion < 1) {
    return false
  }
  const previous = policyVersions.get(key) ?? 0
  if (floorVersion <= previous) {
    return false
  }
  policyVersions.delete(key)
  policyVersions.set(key, floorVersion)
  if (policyVersions.size > MAX_TRACKED_POLICY_VERSIONS) {
    const oldest = policyVersions.keys().next().value
    if (oldest !== undefined) policyVersions.delete(oldest)
  }
  return true
}

export function registerLivePermissionModeResolver(
  resolver: LivePermissionModeResolver
): () => void {
  livePermissionModeResolver = resolver
  return () => {
    if (livePermissionModeResolver === resolver) {
      livePermissionModeResolver = undefined
    }
  }
}

export function registerLiveSessionIdentityResolver(
  resolver: LiveSessionIdentityResolver
): () => void {
  liveSessionIdentityResolver = resolver
  return () => {
    if (liveSessionIdentityResolver === resolver) {
      liveSessionIdentityResolver = undefined
    }
  }
}

export function nextPolicySnapshotVersion(sessionKey: string): number {
  const key = sessionKey || '__default__'
  const next = (policyVersions.get(key) ?? 0) + 1
  policyVersions.delete(key)
  policyVersions.set(key, next)
  if (policyVersions.size > MAX_TRACKED_POLICY_VERSIONS) {
    const oldest = policyVersions.keys().next().value
    if (oldest !== undefined) policyVersions.delete(oldest)
  }
  return next
}

export function registerSkillToolClassificationsProvider(
  provider: SkillToolClassificationsProvider
): () => void {
  skillToolClassificationsProvider = provider
  return () => {
    if (skillToolClassificationsProvider === provider) {
      skillToolClassificationsProvider = undefined
    }
  }
}

function isPermissionMode(value: unknown): value is ToolPermissionMode {
  return value === 'ask' || value === 'auto' || value === 'full'
}

function resolveProjectPermissionMode(
  params: PhiSessionCreateParams,
  manifestProjectId?: string
): ToolPermissionMode | undefined {
  const projectId = params.remoteProject?.projectId ?? manifestProjectId
  const projectMode = projectId ? getProject(projectId)?.permissionMode : undefined
  if (isPermissionMode(projectMode)) return projectMode
  const cwdProjectMode = getProjectByCwd(params.cwd)?.permissionMode
  return isPermissionMode(cwdProjectMode) ? cwdProjectMode : undefined
}

function resolveEffectivePhiSessionId(
  logicalSessionId: string,
  params: Pick<PhiSessionCreateParams, 'phiSessionId' | 'remoteProject'>
): string | undefined {
  return (
    params.remoteProject?.phiSessionId ??
    params.phiSessionId ??
    liveSessionIdentityResolver?.(logicalSessionId)?.phiSessionId
  )
}

/**
 * Resolves the explicit live permission mode from session manifest -> in-memory session resolver
 * -> project default -> explicit params policy snapshot, returning `undefined` when none is set.
 * Shared between Worker policy snapshot builders and the Desktop MCP Broker so both evaluate
 * inherited project modes (e.g. SSH project `auto`) identically.
 */
export function resolveExplicitLivePermissionMode(
  params: PhiSessionCreateParams,
  logicalSessionId: string,
  effectivePhiSessionId = resolveEffectivePhiSessionId(logicalSessionId, params)
): ToolPermissionMode | undefined {
  // 1. Persisted session manifest is authoritative when phiSessionId exists (kept in sync by
  //    both per-session updates and project-wide permission updates across background sessions).
  const manifest = effectivePhiSessionId
    ? findPhiSessionById(effectivePhiSessionId, {
        requireRegistryDirectory: true
      })
    : undefined
  if (isPermissionMode(manifest?.permissionMode)) return manifest.permissionMode
  // 2. Live in-memory resolver (unmaterialized/fresh sessions or sessions without a manifest yet).
  const live = livePermissionModeResolver?.({
    logicalSessionId,
    ...(effectivePhiSessionId ? { phiSessionId: effectivePhiSessionId } : {}),
    cwd: params.cwd
  })
  if (isPermissionMode(live)) return live
  // 3. Project default (`remoteProject.projectId`, manifest `projectId`, or local `getProjectByCwd`).
  const projectMode = resolveProjectPermissionMode(params, manifest?.projectId ?? undefined)
  if (projectMode) return projectMode
  // 4. Explicit policy snapshot on params.
  if (isPermissionMode(params.policySnapshot?.permissionMode)) {
    return params.policySnapshot.permissionMode
  }
  return undefined
}

export function resolveLivePermissionMode(
  params: PhiSessionCreateParams,
  logicalSessionId: string,
  effectivePhiSessionId = resolveEffectivePhiSessionId(logicalSessionId, params)
): ToolPermissionMode {
  const explicit = resolveExplicitLivePermissionMode(
    params,
    logicalSessionId,
    effectivePhiSessionId
  )
  if (explicit) return explicit
  // 5. Fail closed when tool approval is enabled and no explicit permission mode can be resolved.
  return params.enableToolApproval === false ? 'auto' : 'ask'
}

function collectOutsideProjectGrants(
  sessionKey: string,
  explicitGrants: readonly OutsideProjectGrant[] | undefined,
  effectivePhiSessionId?: string
): OutsideProjectGrant[] {
  const grants: OutsideProjectGrant[] = []
  const addGrant = (grant: OutsideProjectGrant): void => {
    const duplicate = grants.some(
      (existing) => existing.directory === grant.directory && existing.toolName === grant.toolName
    )
    if (!duplicate) grants.push({ ...grant })
  }
  for (const directory of listSessionOutsideProjectGrants(sessionKey)) {
    addGrant({ toolName: '*', directory, readOnly: true as const })
  }
  if (effectivePhiSessionId && effectivePhiSessionId !== sessionKey) {
    for (const directory of listSessionOutsideProjectGrants(effectivePhiSessionId)) {
      addGrant({ toolName: '*', directory, readOnly: true as const })
    }
  }
  for (const grant of explicitGrants ?? []) {
    addGrant(grant)
  }
  return grants
}

function collectToolClassifications(input: {
  readonly logicalSessionId: string
  readonly kernelSessionId?: string
  readonly phiSessionId?: string
  readonly explicit?: Readonly<Record<string, ToolClassification>>
}): Record<string, ToolClassification> {
  return {
    ...BUILTIN_READ_ONLY_TOOL_CLASSIFICATIONS,
    skill_run: 'exec',
    ...(skillToolClassificationsProvider?.() ?? {}),
    ...(input.explicit ?? {}),
    ...sharedDesktopMcpApprovalGate.listSessionToolClassifications({
      ...(input.kernelSessionId ? { kernelSessionId: input.kernelSessionId } : {}),
      ...(input.phiSessionId ? { phiSessionId: input.phiSessionId } : {}),
      logicalSessionId: input.logicalSessionId
    })
  }
}

function resolveSnapshotGlobalRules(
  explicit: GlobalSecurityPolicy | undefined,
  fallback: GlobalSecurityPolicy | undefined
): GlobalSecurityPolicy | undefined {
  const live = explicit ?? readAppSettings().globalSecurityPolicy
  if (explicit !== undefined) return live
  return hasGlobalSecurityRules(live) ? live : fallback
}

export function buildSessionToolPolicySnapshot(input: {
  readonly logicalSessionId: string
  readonly kernelSessionId?: string
  readonly params: PhiSessionCreateParams
  readonly peekVersion?: boolean
  readonly globalRules?: GlobalSecurityPolicy
}): ToolPolicySnapshot {
  const { logicalSessionId, kernelSessionId, params, peekVersion } = input
  const effectivePhiSessionId = resolveEffectivePhiSessionId(logicalSessionId, params)
  const versionKey = policyVersionKeyForParams(logicalSessionId, params)
  const projectRoot = params.remoteProject?.location.canonicalRoot ?? params.cwd
  const toolClassifications = collectToolClassifications({
    logicalSessionId,
    kernelSessionId,
    phiSessionId: effectivePhiSessionId,
    explicit: params.policySnapshot?.toolClassifications
  })
  const outsideProjectGrants = collectOutsideProjectGrants(
    versionKey,
    params.policySnapshot?.outsideProjectGrants,
    effectivePhiSessionId
  )
  const failClosed = params.policySnapshot?.failClosedUnknownTools
  const globalRules = resolveSnapshotGlobalRules(
    input.globalRules,
    params.policySnapshot?.globalRules
  )
  const version = peekVersion
    ? Math.max(1, currentPolicySnapshotVersion(versionKey))
    : nextPolicySnapshotVersion(versionKey)
  return {
    version,
    permissionMode: resolveLivePermissionMode(params, logicalSessionId, effectivePhiSessionId),
    ...(projectRoot ? { projectRoot } : {}),
    toolClassifications,
    ...(failClosed?.length ? { failClosedUnknownTools: [...failClosed] } : {}),
    ...(outsideProjectGrants.length > 0 ? { outsideProjectGrants } : {}),
    ...(hasGlobalSecurityRules(globalRules) ? { globalRules } : {})
  }
}

function matchesSessionPolicyTarget(
  target: {
    readonly logicalSessionId: string
    readonly kernelSessionId?: string
    readonly phiSessionId: string
    readonly params: PhiSessionCreateParams
  },
  sessionIdOrPhiId: string,
  fallback?: { readonly cwd?: string }
): boolean {
  const resolvedIdentity = liveSessionIdentityResolver?.(target.logicalSessionId)
  if (sessionIdOrPhiId) {
    const directIds = [
      target.logicalSessionId,
      target.phiSessionId,
      target.kernelSessionId,
      resolvedIdentity?.phiSessionId,
      resolvedIdentity?.sessionKey
    ]
    if (directIds.includes(sessionIdOrPhiId)) return true
  }
  return Boolean(
    !target.params.phiSessionId &&
    !resolvedIdentity?.phiSessionId &&
    !resolvedIdentity?.sessionKey &&
    !target.params.remoteProject &&
    fallback?.cwd &&
    target.params.cwd === fallback.cwd
  )
}

export async function pushSessionToolPolicy(
  sessionIdOrPhiId: string,
  fallback?: { readonly cwd?: string }
): Promise<void> {
  if (!sessionIdOrPhiId && !fallback?.cwd) return
  const engine = getPhiEngine()
  if (!(engine instanceof SessionRoutingEngine)) return
  await engine.pushToolPolicyForMatchingSessions(
    (target) => matchesSessionPolicyTarget(target, sessionIdOrPhiId, fallback),
    (target) =>
      buildSessionToolPolicySnapshot({
        logicalSessionId: target.logicalSessionId,
        kernelSessionId: target.kernelSessionId,
        params: target.params
      })
  )
}

export async function pushProjectToolPolicy(projectId: string, projectCwd?: string): Promise<void> {
  if (!projectId && !projectCwd) return
  const engine = getPhiEngine()
  if (!(engine instanceof SessionRoutingEngine)) return
  await engine.pushToolPolicyForMatchingSessions(
    (target) => {
      if (projectId && target.projectId === projectId) return true
      if (projectId) {
        const effectivePhiSessionId =
          resolveEffectivePhiSessionId(target.logicalSessionId, target.params) ??
          target.phiSessionId
        if (effectivePhiSessionId) {
          const manifest = findPhiSessionById(effectivePhiSessionId, {
            requireRegistryDirectory: true
          })
          if (manifest?.projectId === projectId) return true
        }
      }
      return Boolean(projectCwd && target.params.cwd === projectCwd)
    },
    (target) =>
      buildSessionToolPolicySnapshot({
        logicalSessionId: target.logicalSessionId,
        kernelSessionId: target.kernelSessionId,
        params: target.params
      })
  )
}

export async function pushAllSessionsToolPolicy(globalRules?: GlobalSecurityPolicy): Promise<void> {
  const engine = getPhiEngine()
  if (!(engine instanceof SessionRoutingEngine)) return
  const effectiveGlobalRules = globalRules ?? readAppSettings().globalSecurityPolicy
  await engine.pushToolPolicyForMatchingSessions(
    () => true,
    (target) =>
      buildSessionToolPolicySnapshot({
        logicalSessionId: target.logicalSessionId,
        kernelSessionId: target.kernelSessionId,
        params: target.params,
        globalRules: effectiveGlobalRules
      })
  )
}

export function installLiveSessionPolicyListeners(): () => void {
  const offGrant = onSessionOutsideProjectGrantChanged((sessionId) =>
    pushSessionToolPolicy(sessionId)
  )
  const offMcp = sharedDesktopMcpApprovalGate.onSessionCatalogChanged((session) => {
    const targetId = session.logicalSessionId ?? session.phiSessionId ?? session.kernelSessionId
    void pushSessionToolPolicy(targetId)
  })
  return () => {
    offGrant()
    offMcp()
  }
}
