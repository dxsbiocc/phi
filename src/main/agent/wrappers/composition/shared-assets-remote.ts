import { posix } from 'node:path'

import { errorMessage } from '../../../../shared/errorCodes'
import { abortErrorFromSignal, raceWithAbort } from '../../host-requests/missing-tool-prompt'
import type {
  HostStorageProbeResult,
  WrapperRunSharedAssetRef
} from '../../../../shared/sharedReferenceTypes'
import * as resources from '../../resources/index'
import {
  readCapabilityProfile,
  readLatestCapabilityProfileForHost
} from '../../workspace-host/capability-profile-store'
import type { ProbedHostCapabilityProfile } from '../../workspace-host/probe-parse'
import { checkRemoteWrapperInputs } from '../remote-input-check'
import { connectRemoteSshSession, type RemoteSshSession } from '../remote-ssh-session'
import type { WrapperInputResolution, WrapperOutputRecord } from '../types'
import type { WrapperCompositionEntry } from './discovery'
import type { WrapperRunResult } from './executor'
import type { RemoteTarget } from './remote-job'
import {
  allPrimaryCovered,
  computePayloadRelativePath,
  computePlannedOutputs,
  finalizeRecord,
  formatReusedSharedAssetsLog,
  isActiveStore,
  listDeclaredSharedAssetOutputs,
  toRef,
  type DeclaredSharedAssetOutput,
  type PrepareRemoteSharedAssetResult,
  type SharedAssetPublishPlan
} from './shared-assets'

const [TIB, GIB, MIB] = [1024 ** 4, 1024 ** 3, 1024 ** 2]

const formatSpace = (b: number): string =>
  b >= TIB
    ? `${(b / TIB).toFixed(1)} TiB`
    : b >= GIB
      ? `${(b / GIB).toFixed(1)} GiB`
      : `${Math.max(1, Math.round(b / MIB))} MiB`

function formatCandidate(c: HostStorageProbeResult['candidates'][number]): string {
  const details = [
    `source: ${c.source}`,
    ...(c.availableBytes !== undefined ? [`${formatSpace(c.availableBytes)} free`] : []),
    ...(c.fsType ? [`fs: ${c.fsType}`] : []),
    ...(c.sharedFs ? ['shared fs'] : []),
    ...(c.groupSharedHint ? ['group-shared'] : []),
    ...(c.volatileRisk ? ['volatile'] : []),
    ...(!c.writable ? [`not writable (${c.capacityStatus})`] : [])
  ]
  return `- ${c.path}${c.recommended ? ' [recommended]' : ''} (${details.join(', ')})${c.warning ? ` — Warning: ${c.warning}` : ''}`
}

export function formatRemoteStorageRecommendation(
  hostProfileId: string,
  probe: HostStorageProbeResult
): string {
  return [
    `Shared reference store is not configured for remote host "${hostProfileId}".`,
    'Confirm a storage location and sharing mode ("user", "group", or "disabled") once before building shared reference assets.',
    ...(probe.candidates.length > 0
      ? ['Probed storage candidates:', ...probe.candidates.map(formatCandidate)]
      : ['No writable storage candidates were detected on this host.']),
    ...(probe.readOnlyRoots.length > 0
      ? [
          'Detected read-only reference roots:',
          ...probe.readOnlyRoots.map(
            (ro) =>
              `- ${ro.path} (source: ${ro.source}, ${ro.readable ? 'readable' : 'unreadable'})`
          )
        ]
      : []),
    'Save the host shared resource store configuration with sharingMode "user", "group", or "disabled" (and optional readOnlyRoots), then re-run.'
  ].join('\n')
}

const remoteCapability = (
  target: RemoteTarget,
  agentDir: string
): ProbedHostCapabilityProfile | undefined =>
  readCapabilityProfile(
    { hostAlias: target.connection.host, projectRoot: target.workspaceRoot },
    { agentDir }
  ) ?? readLatestCapabilityProfileForHost(target.connection.host, { agentDir })

function buildRemoteProbeAnchors(
  target: RemoteTarget,
  agentDir: string
): resources.StorageProbeAnchor[] {
  const anchors: resources.StorageProbeAnchor[] = []
  const cap = remoteCapability(target, agentDir)
  if (cap?.helperManagedRoot) anchors.push({ source: 'runtimeRoot', path: cap.helperManagedRoot })
  const cacheDir = target.hpc?.singularityCacheDir?.trim()
  if (cacheDir) {
    const parent = posix.dirname(cacheDir)
    anchors.push({ source: 'singularityCacheDir', path: parent === '/' ? cacheDir : parent })
  }
  if (target.workspaceRoot.trim()) {
    anchors.push({ source: 'workspaceRoot', path: target.workspaceRoot })
  }
  return anchors
}

export async function probeUnconfiguredRemoteHostForSharedAssets(input: {
  hostProfileId: string
  remoteTarget: RemoteTarget
  agentDir: string
  signal?: AbortSignal
}): Promise<{ probe?: HostStorageProbeResult; message: string } | undefined> {
  const signal = input.signal
  signal?.throwIfAborted()
  if (resources.readHostResourceStoreConfig(input.hostProfileId, input.agentDir)) return undefined
  const connect = input.remoteTarget.connectImpl ?? connectRemoteSshSession
  let session: RemoteSshSession | undefined
  try {
    const connectPromise = connect(input.remoteTarget.connection)
    session = await raceWithAbort(connectPromise, signal, () => {
      void connectPromise.then((late) => late.close().catch(() => undefined)).catch(() => undefined)
    })
    signal?.throwIfAborted()
    const anchors = buildRemoteProbeAnchors(input.remoteTarget, input.agentDir)
    const probe = await raceWithAbort(
      resources.probeRemoteStorage(session, input.hostProfileId, { anchors }),
      signal,
      () => {
        void session?.close().catch(() => undefined)
      }
    )
    signal?.throwIfAborted()
    return { probe, message: formatRemoteStorageRecommendation(input.hostProfileId, probe) }
  } catch (error) {
    if (signal?.aborted) throw abortErrorFromSignal(signal)
    return {
      message: `Shared reference store is not configured for remote host "${input.hostProfileId}", and storage probing failed: ${errorMessage(error)}`
    }
  } finally {
    await session?.close().catch(() => undefined)
  }
}

function resolveRemoteOutputPath(
  template: string,
  params: Record<string, unknown>
): string | undefined {
  let unresolved = false
  const out = template.replace(/\$\{(\w+)\}/g, (_m, name: string) => {
    const v = params[name]
    if (v === undefined || v === null || v === '') {
      unresolved = true
      return ''
    }
    return String(v)
  })
  if (unresolved || !out.trim()) return undefined
  if (out.startsWith('/')) return posix.normalize(out)
  return typeof params.outdir === 'string' && params.outdir.startsWith('/')
    ? posix.resolve(params.outdir, out)
    : undefined
}

const isSafePosixPath = (v: string): boolean =>
  v.startsWith('/') && !/[\0\r\n]/.test(v) && !v.split('/').includes('..')

async function fingerprintRemoteStringInput(
  session: RemoteSshSession,
  raw: string,
  isInput: boolean,
  assetsRoot: string,
  signal?: AbortSignal
): Promise<resources.InputFingerprintResult> {
  if (!(isInput || raw.startsWith('/')) || !isSafePosixPath(raw)) return { token: raw }
  try {
    return await raceWithAbort(
      resources.fingerprintRemoteInputPath(session, raw, assetsRoot),
      signal
    )
  } catch (error) {
    if (signal?.aborted) throw error
    return { token: raw }
  }
}

async function resolveRemoteInput(
  session: RemoteSshSession,
  raw: unknown,
  isInput: boolean,
  assetsRoot: string,
  signal?: AbortSignal
): Promise<resources.InputFingerprintResult> {
  signal?.throwIfAborted()
  if (typeof raw === 'string' && raw.length > 0) {
    return fingerprintRemoteStringInput(session, raw, isInput, assetsRoot, signal)
  }
  if (!Array.isArray(raw)) return { token: resources.canonicalizeValue(raw) }
  const tokens: unknown[] = []
  const upstream = new Set<string>()
  for (const item of raw) {
    const r = await resolveRemoteInput(session, item, isInput, assetsRoot, signal)
    tokens.push(r.token)
    if (r.upstreamAssetId) upstream.add(r.upstreamAssetId)
    for (const id of r.upstreamAssetIds ?? []) upstream.add(id)
  }
  return {
    token: tokens,
    ...(upstream.size > 0 ? { upstreamAssetIds: [...upstream].sort() } : {})
  }
}

async function resolveRemoteKeyParams(input: {
  session: RemoteSshSession
  entry: WrapperCompositionEntry
  declared: readonly DeclaredSharedAssetOutput[]
  params: Record<string, unknown>
  assetsRoot: string
  signal?: AbortSignal
}): Promise<Map<string, resources.InputFingerprintResult>> {
  const { session, entry, declared, params, assetsRoot, signal } = input
  const resolved = new Map<string, resources.InputFingerprintResult>()
  for (const { sharedAsset } of declared) {
    for (const name of sharedAsset.keyParams) {
      signal?.throwIfAborted()
      if (resolved.has(name) || params[name] === undefined) continue
      const isInput = entry.manifest.params[name]?.kind === 'input'
      resolved.set(
        name,
        await resolveRemoteInput(session, params[name], isInput, assetsRoot, signal)
      )
    }
  }
  return resolved
}

async function lookupPlannedSharedAssets(input: {
  session: RemoteSshSession
  writableRoot: string
  evaluated: ReturnType<typeof computePlannedOutputs>
  signal?: AbortSignal
}): Promise<Array<{ item: DeclaredSharedAssetOutput; hit: resources.RemoteSharedAssetHit }>> {
  const hits: Array<{ item: DeclaredSharedAssetOutput; hit: resources.RemoteSharedAssetHit }> = []
  for (const { item, planned } of input.evaluated) {
    input.signal?.throwIfAborted()
    const hit = await raceWithAbort(
      resources.lookupRemoteSharedAsset(
        input.session,
        input.writableRoot,
        planned.kind,
        planned.fingerprint
      ),
      input.signal
    )
    input.signal?.throwIfAborted()
    if (hit) hits.push({ item, hit })
  }
  return hits
}

async function linkReusedSharedAssets(input: {
  session: RemoteSshSession
  hits: ReadonlyArray<{ item: DeclaredSharedAssetOutput; hit: resources.RemoteSharedAssetHit }>
  params: Record<string, unknown>
  signal?: AbortSignal
}): Promise<{ reused: WrapperRunSharedAssetRef[]; outputs: WrapperOutputRecord[] }> {
  const reused: WrapperRunSharedAssetRef[] = []
  const outputs: WrapperOutputRecord[] = []
  for (const { item, hit } of input.hits) {
    input.signal?.throwIfAborted()
    const remoteOutPath = resolveRemoteOutputPath(item.output.path, input.params)
    if (remoteOutPath) {
      await raceWithAbort(
        resources.linkRemoteOutputToSharedAsset(input.session, remoteOutPath, hit.payloadPath),
        input.signal
      )
      input.signal?.throwIfAborted()
    }
    reused.push(toRef(item.outputId, hit.record, hit.payloadPath))
    outputs.push({
      id: item.outputId,
      path: remoteOutPath ?? hit.payloadPath,
      exists: true,
      primary: item.output.primary,
      location: 'remote'
    })
  }
  return { reused, outputs }
}

export async function prepareRemoteSharedAssetRun(input: {
  session: RemoteSshSession
  entry: WrapperCompositionEntry
  params: Record<string, unknown>
  profile: string
  hostProfileId: string
  remoteTarget: RemoteTarget
  agentDir: string
  signal?: AbortSignal
}): Promise<PrepareRemoteSharedAssetResult> {
  const { session, entry, params, profile, hostProfileId, remoteTarget, agentDir, signal } = input
  signal?.throwIfAborted()
  const declared = listDeclaredSharedAssetOutputs(entry.manifest)
  if (declared.length === 0) return { action: 'none' }
  const config = resources.readHostResourceStoreConfig(hostProfileId, agentDir)
  if (!config) {
    const probe = await raceWithAbort(
      resources.probeRemoteStorage(session, hostProfileId, {
        anchors: buildRemoteProbeAnchors(remoteTarget, agentDir)
      }),
      signal
    )
    signal?.throwIfAborted()
    return {
      action: 'needs_confirmation',
      probe,
      message: formatRemoteStorageRecommendation(hostProfileId, probe)
    }
  }
  if (!isActiveStore(config)) return { action: 'none' }

  const cap = remoteCapability(remoteTarget, agentDir)
  const resolvedInputs = await resolveRemoteKeyParams({
    session,
    entry,
    declared,
    params,
    assetsRoot: resources.remoteAssetsRoot(config.writableRoot),
    signal
  })
  const evaluated = computePlannedOutputs({
    entry,
    declared,
    params,
    profile,
    platform: { os: cap?.platform.os ?? 'linux', arch: cap?.platform.arch ?? 'x86_64' },
    valueResolver: (name, raw) =>
      resolvedInputs.get(name) ?? { token: resources.canonicalizeValue(raw) }
  })
  const hits = await lookupPlannedSharedAssets({
    session,
    writableRoot: config.writableRoot,
    evaluated,
    signal
  })
  if (
    hits.length === declared.length &&
    allPrimaryCovered(entry.manifest, new Set(hits.map((h) => h.item.outputId)))
  ) {
    const { reused, outputs } = await linkReusedSharedAssets({ session, hits, params, signal })
    return { action: 'reused', reused, outputs }
  }
  return { action: 'publish', config, planned: evaluated.map((e) => e.planned) }
}

async function validateSharedAssetInputs(input: {
  session: RemoteSshSession
  inputReferences?: readonly WrapperInputResolution[]
  remoteTarget: RemoteTarget
  onOutput?: (chunk: string) => void
  signal?: AbortSignal
}): Promise<WrapperRunResult | undefined> {
  if (!input.inputReferences?.length) return undefined
  const checked = await checkRemoteWrapperInputs(input.session, input.inputReferences, {
    signal: input.signal
  })
  input.signal?.throwIfAborted()
  for (const warning of checked.warnings) input.onOutput?.(`警告：${warning}\n`)
  if (checked.errors.length === 0) return undefined
  const msg = `服务器 ${input.remoteTarget.connection.host} 的输入核验失败：\n${checked.errors.map((line) => `- ${line}`).join('\n')}`
  input.onOutput?.(`${msg}\n`)
  return { success: false, exitCode: -1, output: msg }
}

export async function prepareRemoteLaunchSharedAssets(input: {
  session: RemoteSshSession
  entry: WrapperCompositionEntry
  params: Record<string, unknown>
  inputReferences?: readonly WrapperInputResolution[]
  profile: string
  hostProfileId?: string
  remoteTarget: RemoteTarget
  agentDir: string
  onOutput?: (chunk: string) => void
  signal?: AbortSignal
}): Promise<{ shortCircuit?: WrapperRunResult; plan?: SharedAssetPublishPlan }> {
  input.signal?.throwIfAborted()
  if (!input.hostProfileId || listDeclaredSharedAssetOutputs(input.entry.manifest).length === 0) {
    return {}
  }
  const inputFailure = await validateSharedAssetInputs(input)
  if (inputFailure) return { shortCircuit: inputFailure }
  const prep = await prepareRemoteSharedAssetRun({
    ...input,
    hostProfileId: input.hostProfileId,
    signal: input.signal
  })
  if (prep.action === 'needs_confirmation') {
    input.onOutput?.(`${prep.message}\n`)
    return { shortCircuit: { success: false, exitCode: -1, output: prep.message } }
  }
  if (prep.action === 'reused') {
    const msg = formatReusedSharedAssetsLog(prep.reused)
    input.onOutput?.(`${msg}\n`)
    return {
      shortCircuit: {
        success: true,
        exitCode: 0,
        output: msg,
        remote: { outputs: prep.outputs, missingOutputs: [] },
        sharedAssets: { reused: prep.reused }
      }
    }
  }
  return prep.action === 'publish' ? { plan: prep } : {}
}

export async function commitRemoteSharedAssetsAfterRun(input: {
  session: RemoteSshSession
  plan: SharedAssetPublishPlan
  remoteParams: Record<string, unknown>
  hostProfileId?: string
  agentDir?: string
  onWarning?: (message: string) => void
}): Promise<WrapperRunSharedAssetRef[]> {
  const published: WrapperRunSharedAssetRef[] = []
  for (const item of input.plan.planned) {
    try {
      const sourceRemotePath = resolveRemoteOutputPath(item.outputPathTemplate, input.remoteParams)
      if (!sourceRemotePath) {
        input.onWarning?.(
          `Shared asset ${item.assetId} skipped: unresolved path ${item.outputPathTemplate}`
        )
        continue
      }
      const committed = await resources.commitRemoteSharedAsset(input.session, {
        writableRoot: input.plan.config.writableRoot,
        sharingMode: input.plan.config.sharingMode,
        record: finalizeRecord(item, computePayloadRelativePath(item.outputType, sourceRemotePath)),
        sourceRemotePath,
        linkSourceToAsset: true
      })
      published.push(toRef(item.outputId, committed.record, committed.payloadPath))
    } catch (error) {
      input.onWarning?.(`Shared asset ${item.assetId} remote commit failed: ${errorMessage(error)}`)
    }
  }
  if (published.length > 0 && input.hostProfileId) {
    try {
      resources.clearRemoteRegistryCache(input.hostProfileId, input.agentDir)
    } catch {
      // Cache invalidation is best-effort.
    }
  }
  return published
}
