import { appendFileSync, existsSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, posix, resolve } from 'node:path'

import { errorMessage } from '../../../../shared/errorCodes'
import type {
  HostResourceStoreConfig,
  HostStorageProbeResult,
  SharedAssetRecord,
  WrapperRunSharedAssetRef,
  WrapperRunSharedAssetsSummary
} from '../../../../shared/sharedReferenceTypes'
import type {
  WrapperCompositionManifest,
  WrapperCompositionOutput,
  WrapperOutputSharedAsset
} from '../../../../shared/wrapperCompositionManifestTypes'
import * as resources from '../../resources/index'
import { getWrapperRunsDir } from '../store'
import type { WrapperOutputRecord, WrapperRun } from '../types'
import type { WrapperCompositionEntry } from './discovery'
import type { RemoteTarget } from './remote-job'
import { finishCompositionRun, startCompositionRun, type CompositionRunOutcome } from './run-record'
import { probeUnconfiguredRemoteHostForSharedAssets } from './shared-assets-remote'
import { LOG_FILE } from './stored-job-status'
import { inspectOutputPaths } from './validate'

export {
  commitRemoteSharedAssetsAfterRun,
  formatRemoteStorageRecommendation,
  prepareRemoteLaunchSharedAssets,
  prepareRemoteSharedAssetRun,
  probeUnconfiguredRemoteHostForSharedAssets
} from './shared-assets-remote'

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i

export interface DeclaredSharedAssetOutput {
  outputId: string
  output: WrapperCompositionOutput
  sharedAsset: WrapperOutputSharedAsset
}
export type ActiveHostResourceStoreConfig = HostResourceStoreConfig & {
  writableRoot: string
  sharingMode: 'user' | 'group'
}
export interface PlannedSharedAsset {
  outputId: string
  outputType: string
  kind: string
  fingerprint: string
  assetId: string
  outputPathTemplate: string
  outputAbsPath?: string
  payloadRelativePath?: string
  recordBase: Omit<SharedAssetRecord, 'payloadRelativePath' | 'createdAt'>
}
export interface SharedAssetPublishPlan {
  action: 'publish'
  config: ActiveHostResourceStoreConfig
  planned: PlannedSharedAsset[]
}
export type PrepareLocalSharedAssetResult =
  | { action: 'none' }
  | { action: 'reused'; reused: WrapperRunSharedAssetRef[]; outputs: WrapperOutputRecord[] }
  | SharedAssetPublishPlan
export type PrepareRemoteSharedAssetResult =
  | PrepareLocalSharedAssetResult
  | { action: 'needs_confirmation'; probe: HostStorageProbeResult; message: string }

export const listDeclaredSharedAssetOutputs = (
  manifest: WrapperCompositionManifest
): DeclaredSharedAssetOutput[] =>
  Object.entries(manifest.outputs).flatMap(([outputId, output]) =>
    output.sharedAsset ? [{ outputId, output, sharedAsset: output.sharedAsset }] : []
  )

export function resolveSharedReadRootsForRun(input: {
  remote: boolean
  hostProfileId?: string
  agentDir: string
}): string[] {
  if (!input.remote) {
    return resources.getAllowedSharedReadRoots(
      resources.resolveLocalResourceStoreConfig(input.agentDir)
    )
  }
  return input.hostProfileId
    ? resources.getAllowedSharedReadRoots(
        resources.readHostResourceStoreConfig(input.hostProfileId, input.agentDir),
        { posixMode: true }
      )
    : []
}

export function extractDeclaredLabels(
  labelParams: readonly string[] | undefined,
  params: Record<string, unknown>
): Record<string, string> | undefined {
  if (!labelParams?.length) return undefined
  const labels: Record<string, string> = {}
  for (const key of labelParams) {
    const v = params[key]
    if (typeof v === 'string' && v.trim()) labels[key] = v.trim()
    else if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean') {
      labels[key] = String(v)
    }
  }
  return Object.keys(labels).length > 0 ? labels : undefined
}

export function computePayloadRelativePath(
  output: Pick<WrapperCompositionOutput, 'type'> | string,
  resolvedOutputAbsPath: string
): string {
  if ((typeof output === 'string' ? output : output.type) === 'directory') return '.'
  const name = posix.basename(resolvedOutputAbsPath.replace(/\\/g, '/'))
  if (!resources.isSafePayloadRelativePath(name)) {
    throw new Error(`Unsafe payload relative path derived from ${resolvedOutputAbsPath}`)
  }
  return name
}

export const formatReusedSharedAssetsLog = (reused: readonly WrapperRunSharedAssetRef[]): string =>
  `Reused shared reference asset(s): ${reused.map((r) => `${r.assetId} (${r.path})`).join(', ')}`

export const isActiveStore = (
  c: HostResourceStoreConfig | undefined
): c is ActiveHostResourceStoreConfig =>
  Boolean(c && c.sharingMode !== 'disabled' && c.writableRoot)

export const toRef = (
  id: string,
  rec: SharedAssetRecord,
  path: string
): WrapperRunSharedAssetRef => ({ outputId: id, assetId: rec.assetId, kind: rec.kind, path })

export const allPrimaryCovered = (
  m: WrapperCompositionManifest,
  hitIds: ReadonlySet<string>
): boolean => Object.entries(m.outputs).every(([id, out]) => !out.primary || hitIds.has(id))

export const finalizeRecord = (item: PlannedSharedAsset, rel: string): SharedAssetRecord => ({
  ...item.recordBase,
  payloadRelativePath: rel,
  createdAt: new Date().toISOString()
})

export function computePlannedOutputs(input: {
  entry: WrapperCompositionEntry
  declared: readonly DeclaredSharedAssetOutput[]
  params: Record<string, unknown>
  profile: string
  platform: { os: string; arch: string }
  valueResolver: (name: string, raw: unknown) => resources.InputFingerprintResult
  absById?: ReadonlyMap<string, string>
}): Array<{ item: DeclaredSharedAssetOutput; planned: PlannedSharedAsset }> {
  const { entry, declared, params, profile, platform, valueResolver, absById } = input
  const toolVersion = resources.extractWrapperToolVersionFingerprint(
    join(entry.wrapperDir, 'main.nf'),
    profile
  )
  return declared.map((item) => {
    const fp = resources.computeSharedAssetFingerprint({
      wrapperId: entry.manifest.id,
      outputId: item.outputId,
      kind: item.sharedAsset.kind,
      keyParams: item.sharedAsset.keyParams,
      params,
      toolVersionFingerprint: toolVersion,
      platform,
      valueResolver
    })
    const labels = extractDeclaredLabels(item.sharedAsset.labelParams, params)
    const outputAbsPath = absById?.get(item.outputId)
    return {
      item,
      planned: {
        outputId: item.outputId,
        outputType: item.output.type,
        kind: item.sharedAsset.kind,
        fingerprint: fp.fingerprint,
        assetId: fp.assetId,
        outputPathTemplate: item.output.path,
        ...(outputAbsPath
          ? {
              outputAbsPath,
              payloadRelativePath: computePayloadRelativePath(item.output, outputAbsPath)
            }
          : {}),
        recordBase: {
          schemaVersion: 1,
          assetId: fp.assetId,
          kind: item.sharedAsset.kind,
          fingerprint: fp.fingerprint,
          wrapperId: entry.manifest.id,
          outputId: item.outputId,
          outputType: item.output.type,
          toolVersionFingerprint: toolVersion,
          platform,
          keyParams: fp.canonicalKeyParams,
          ...(labels ? { labels } : {}),
          ...(fp.upstreamAssetIds.length > 0 ? { upstreamAssetIds: fp.upstreamAssetIds } : {})
        }
      }
    }
  })
}

function localFileBytes(path: string): number | undefined {
  try {
    const stat = statSync(path)
    return stat.isFile() ? stat.size : undefined
  } catch {
    return undefined
  }
}

function resolveLocalInput(
  entry: WrapperCompositionEntry,
  assetsRoot: string,
  name: string,
  raw: unknown
): resources.InputFingerprintResult {
  if (
    entry.manifest.params[name]?.kind === 'input' &&
    typeof raw === 'string' &&
    raw.length > 0 &&
    !isAbsolute(raw) &&
    !URL_SCHEME.test(raw)
  ) {
    const candidate = resolve(entry.componentDir, raw)
    if (existsSync(candidate)) return resources.fingerprintLocalInputValue(candidate, assetsRoot)
  }
  return resources.fingerprintLocalInputValue(raw, assetsRoot)
}

export function prepareLocalSharedAssetRun(input: {
  entry: WrapperCompositionEntry
  params: Record<string, unknown>
  profile: string
  agentDir: string
}): PrepareLocalSharedAssetResult {
  const { entry, params, profile, agentDir } = input
  const declared = listDeclaredSharedAssetOutputs(entry.manifest)
  const config =
    declared.length > 0 ? resources.resolveLocalResourceStoreConfig(agentDir) : undefined
  if (!isActiveStore(config)) return { action: 'none' }

  const assetsRoot = resources.localAssetsRoot(config.writableRoot)
  const absById = new Map(
    inspectOutputPaths(entry.manifest, params, entry.componentDir).flatMap((o) =>
      o.resolved ? [[o.id, o.absolutePath] as const] : []
    )
  )
  const evaluated = computePlannedOutputs({
    entry,
    declared,
    params,
    profile,
    platform: { os: process.platform, arch: process.arch },
    valueResolver: (name, raw) => resolveLocalInput(entry, assetsRoot, name, raw),
    absById
  })
  const hits = evaluated.flatMap(({ item, planned }) => {
    const hit = resources.lookupLocalSharedAsset(
      config.writableRoot,
      planned.kind,
      planned.fingerprint
    )
    return hit ? [{ item, planned, hit }] : []
  })
  if (
    hits.length === declared.length &&
    allPrimaryCovered(entry.manifest, new Set(hits.map((h) => h.item.outputId)))
  ) {
    const reused: WrapperRunSharedAssetRef[] = []
    const outputs: WrapperOutputRecord[] = []
    for (const { item, planned, hit } of hits) {
      if (planned.outputAbsPath) {
        resources.linkLocalOutputToSharedAsset(planned.outputAbsPath, hit.payloadPath)
      }
      const bytes = localFileBytes(hit.payloadPath)
      reused.push(toRef(item.outputId, hit.record, hit.payloadPath))
      outputs.push({
        id: item.outputId,
        path: planned.outputAbsPath ?? hit.payloadPath,
        exists: true,
        ...(bytes !== undefined ? { bytes } : {}),
        primary: item.output.primary,
        location: 'local'
      })
    }
    return { action: 'reused', reused, outputs }
  }
  const planned = evaluated.map((e) => e.planned).filter((p) => Boolean(p.outputAbsPath))
  return planned.length > 0 ? { action: 'publish', config, planned } : { action: 'none' }
}

function commitOneLocalAsset(
  config: ActiveHostResourceStoreConfig,
  item: PlannedSharedAsset,
  onWarning?: (message: string) => void
): WrapperRunSharedAssetRef | undefined {
  if (!item.outputAbsPath || !item.payloadRelativePath || !existsSync(item.outputAbsPath)) {
    onWarning?.(
      `Shared asset ${item.assetId} skipped: output missing at ${item.outputAbsPath ?? ''}`
    )
    return undefined
  }
  const lock = resources.acquireLocalAssetLock(config.writableRoot, item.fingerprint)
  if (!lock) {
    const existing = resources.lookupLocalSharedAsset(
      config.writableRoot,
      item.kind,
      item.fingerprint
    )
    if (!existing) {
      onWarning?.(`Shared asset ${item.assetId} skipped: lock is held by another build.`)
      return undefined
    }
    resources.linkLocalOutputToSharedAsset(item.outputAbsPath, existing.payloadPath)
    return toRef(item.outputId, existing.record, existing.payloadPath)
  }
  try {
    const committed = resources.commitLocalSharedAsset({
      writableRoot: config.writableRoot,
      sharingMode: config.sharingMode,
      record: finalizeRecord(item, item.payloadRelativePath),
      sourcePath: item.outputAbsPath
    })
    resources.linkLocalOutputToSharedAsset(item.outputAbsPath, committed.payloadPath)
    return toRef(item.outputId, committed.record, committed.payloadPath)
  } finally {
    lock.release()
  }
}

export function commitLocalSharedAssetsAfterRun(input: {
  plan: SharedAssetPublishPlan
  onWarning?: (message: string) => void
}): WrapperRunSharedAssetRef[] {
  const published: WrapperRunSharedAssetRef[] = []
  for (const item of input.plan.planned) {
    try {
      const ref = commitOneLocalAsset(input.plan.config, item, input.onWarning)
      if (ref) published.push(ref)
    } catch (error) {
      input.onWarning?.(`Shared asset ${item.assetId} commit failed: ${errorMessage(error)}`)
    }
  }
  return published
}

export function finalizeRunSharedAssets(input: {
  remote: boolean
  outcome: CompositionRunOutcome
  plan?: SharedAssetPublishPlan
  logPath: string
  resultSharedAssets?: WrapperRunSharedAssetsSummary
}): WrapperRunSharedAssetsSummary | undefined {
  if (input.remote || input.outcome !== 'completed' || !input.plan) return input.resultSharedAssets
  const published = commitLocalSharedAssetsAfterRun({
    plan: input.plan,
    onWarning: (w) => {
      try {
        appendFileSync(input.logPath, `[Phi] ${w}\n`)
      } catch {
        // Best-effort log write.
      }
    }
  })
  return published.length > 0
    ? { ...(input.resultSharedAssets ?? {}), published }
    : input.resultSharedAssets
}

export function recordLocalReusedSharedAssetRun(
  input: Parameters<typeof startCompositionRun>[0] & {
    reused: WrapperRunSharedAssetRef[]
    outputs: WrapperOutputRecord[]
    agentDir: string
  }
): WrapperRun {
  const run = startCompositionRun(input)
  const summary = formatReusedSharedAssetsLog(input.reused)
  const lines = [...(input.environmentWarnings ?? []).map((w) => `警告：${w}`), summary]
  writeFileSync(
    join(getWrapperRunsDir(input.agentDir), run.runId, LOG_FILE),
    `${lines.join('\n')}\n`
  )
  return finishCompositionRun({
    run,
    entry: input.entry,
    params: input.params,
    outcome: 'completed',
    exitCode: 0,
    output: summary,
    missingOutputs: [],
    outputs: input.outputs,
    sharedAssets: { reused: input.reused },
    agentDir: input.agentDir
  })
}

export async function precheckSharedAssetsForJobStart(input: {
  baseRunInput: Parameters<typeof startCompositionRun>[0] & { agentDir: string }
  resolved?: { hostProfileId: string; target: RemoteTarget }
  control?: { signal?: AbortSignal; assertCurrent?: () => void }
}): Promise<
  | { action: 'proceed'; localPlan?: SharedAssetPublishPlan }
  | { action: 'blocked'; error: string }
  | { action: 'reused'; runId: string }
> {
  const { baseRunInput, resolved, control } = input
  if (listDeclaredSharedAssetOutputs(baseRunInput.entry.manifest).length === 0) {
    return { action: 'proceed' }
  }
  control?.signal?.throwIfAborted()
  control?.assertCurrent?.()
  if (resolved) {
    const probe = await probeUnconfiguredRemoteHostForSharedAssets({
      hostProfileId: resolved.hostProfileId,
      remoteTarget: resolved.target,
      agentDir: baseRunInput.agentDir,
      signal: control?.signal
    })
    control?.signal?.throwIfAborted()
    control?.assertCurrent?.()
    return probe ? { action: 'blocked', error: probe.message } : { action: 'proceed' }
  }
  const prep = prepareLocalSharedAssetRun({
    entry: baseRunInput.entry,
    params: baseRunInput.params,
    profile: baseRunInput.profile,
    agentDir: baseRunInput.agentDir
  })
  if (prep.action === 'reused') {
    const run = recordLocalReusedSharedAssetRun({
      ...baseRunInput,
      reused: prep.reused,
      outputs: prep.outputs
    })
    return { action: 'reused', runId: run.runId }
  }
  return { action: 'proceed', ...(prep.action === 'publish' ? { localPlan: prep } : {}) }
}
