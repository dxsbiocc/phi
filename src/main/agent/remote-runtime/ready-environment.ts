/**
 * Binding a remote `env_request` to an environment that is already on the host. This runs
 * before the user is asked: it installs nothing, it only points the project alias at an
 * existing environment, so approval is reserved for requests that build something.
 */
import { posix } from 'node:path'
import type { EnvRequestResult } from '../content/env-request'
import {
  aliasPath,
  json,
  parsedRecord,
  sameEnvironmentMetadata,
  type EnvironmentRecord
} from './environment-record'
import {
  ensureEnvironmentAliases,
  probeEnvironmentMarkerInRoots
} from './environment-transport'
import {
  formatSupersetReuseNotice,
  isCompatibleSupersetRecord,
  listParsedEnvironmentMarkers,
  selectBestSupersetRecord
} from './superset-reuse'
import type { RemoteRuntimeWorkspace } from './types'

interface ReadyRequest {
  environment: string
  packages: readonly string[]
}

/**
 * Environment that already satisfies `target`: the alias's current environment, the target
 * itself, or the smallest ready superset. One marker listing answers both host checks.
 */
export async function findReadyRemoteEnvironment(
  workspace: RemoteRuntimeWorkspace,
  target: EnvironmentRecord,
  request: ReadyRequest,
  previous: EnvironmentRecord | undefined,
  signal: AbortSignal
): Promise<{ record: EnvironmentRecord; superset: boolean } | undefined> {
  if (previous?.envId === target.envId) {
    return { record: { ...target, added: previous.added }, superset: false }
  }
  if (
    previous &&
    !request.environment.startsWith('plugin:') &&
    request.packages.length > 0 &&
    isCompatibleSupersetRecord(previous, target)
  ) {
    return {
      record: { ...previous, ref: `project:${previous.name}` },
      superset: false
    }
  }
  const candidates = await listParsedEnvironmentMarkers(workspace, signal)
  if (candidates.some((c) => c.envId === target.envId && sameEnvironmentMetadata(c, target))) {
    return { record: target, superset: false }
  }
  if (workspace.sharedEnvRoots?.length) {
    const sharedHit = await probeEnvironmentMarkerInRoots(
      workspace,
      workspace.sharedEnvRoots,
      target.envId,
      signal
    )
    const parsedShared = sharedHit ? parsedRecord(sharedHit.marker) : undefined
    if (sharedHit && parsedShared && sameEnvironmentMetadata(parsedShared, target)) {
      const prefix =
        parsedShared.prefix || posix.join(sharedHit.root, 'envs', target.envId)
      return { record: { ...target, prefix }, superset: false }
    }
  }
  if (request.environment.startsWith('plugin:') || request.packages.length === 0) return undefined
  const superset = selectBestSupersetRecord(candidates, target)
  return superset ? { record: superset, superset: true } : undefined
}

/** Points the request's alias at a ready environment; undefined when one must be built. */
export async function bindReadyRemoteEnvironment(
  workspace: RemoteRuntimeWorkspace,
  target: EnvironmentRecord,
  request: ReadyRequest,
  previous: EnvironmentRecord | undefined,
  signal: AbortSignal
): Promise<EnvRequestResult | undefined> {
  const ready = await findReadyRemoteEnvironment(workspace, target, request, previous, signal)
  if (!ready) return undefined
  await writeEnvironmentAliases(workspace, request.environment, ready.record, signal)
  const sourcePackages = ready.record.sourcePackages?.length
    ? ready.record.sourcePackages.map((pkg) => ({
        name: pkg.name,
        source: pkg.source,
        ref: pkg.ref,
        ...(pkg.sha256 ? { sha256: pkg.sha256 } : {})
      }))
    : undefined
  return {
    ref: ready.record.ref,
    envId: ready.record.envId,
    name: ready.record.name,
    added: request.packages.length > 0 ? [...request.packages] : ready.record.added,
    ...(ready.superset ? { notice: formatSupersetReuseNotice(ready.record.envId) } : {}),
    ...(sourcePackages ? { sourcePackages } : {})
  }
}

export async function writeEnvironmentAliases(
  workspace: RemoteRuntimeWorkspace,
  baseRef: string,
  record: EnvironmentRecord,
  signal: AbortSignal
): Promise<void> {
  const refs = new Set([baseRef, record.ref])
  if (
    record.baseRef &&
    !baseRef.startsWith('plugin:') &&
    (record.baseRef.startsWith('phi:') || record.baseRef.startsWith('project:'))
  ) {
    refs.add(record.baseRef)
  }
  const aliases: Record<string, string> = {}
  for (const ref of refs) {
    signal.throwIfAborted()
    aliases[aliasPath(workspace.projectRoot, ref)] = json({ ...record, ref })
  }
  await ensureEnvironmentAliases(workspace, aliases, signal)
}
