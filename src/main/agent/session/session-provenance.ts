import packageJson from '../../../../package.json' with { type: 'json' }
import type { PhiSessionManifest } from './session-store'

export interface SessionProvenanceSourcePackage {
  name: string
  source: string
  ref: string
  sha256?: string
}

export interface SessionProvenanceEnvironment {
  ref: string
  envId?: string
  name?: string
  addedPackages?: string[]
  sourcePackages?: SessionProvenanceSourcePackage[]
  reused?: boolean
  notice?: string
  recordedAt?: string
}

export interface SessionProvenanceExecutionHost {
  kind: 'local' | 'remote'
  hostProfileId?: string
  hostAlias?: string
  label?: string
}

export interface SessionProvenance {
  format: 'phi-session-provenance-v1'
  phiVersion: string
  exportedAt: string
  sessionId: string
  projectId: string | null
  cwd: string
  executionHost: SessionProvenanceExecutionHost
  environments: SessionProvenanceEnvironment[]
  artifacts: string[]
}

const MAX_RECORDED_ARTIFACTS = 200
const PHI_VERSION =
  typeof packageJson.version === 'string' && packageJson.version.trim()
    ? packageJson.version.trim()
    : 'unknown'

const ENV_OUTPUT_REF_RE = /环境\s+([^\s（(]+)\s*[（(]([^）)]+)[）)]/
const CRAN_SOURCE_LIST_RE =
  /built from CRAN source:\s*([^\n]+?)(?:\.\s+Dependencies from conda:|\.\s*$|$)/i
const REUSE_NOTICE_RE = /\breused\b|existing environment/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  return items.length > 0 ? items : undefined
}

function parseSourcePackages(value: unknown): SessionProvenanceSourcePackage[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: SessionProvenanceSourcePackage[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const name = nonEmptyString(entry.name)
    const source = nonEmptyString(entry.source)
    const ref = nonEmptyString(entry.ref)
    if (!name || !source || !ref) continue
    const sha256 = nonEmptyString(entry.sha256)
    result.push({ name, source, ref, ...(sha256 ? { sha256 } : {}) })
  }
  return result.length > 0 ? result : undefined
}

function parseCranSourceFromText(text: string): SessionProvenanceSourcePackage[] | undefined {
  const match = text.match(CRAN_SOURCE_LIST_RE)
  if (!match?.[1]) return undefined
  const parsed: SessionProvenanceSourcePackage[] = []
  for (const part of match[1].split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const [name, ...rest] = trimmed.split(/\s+/)
    const ref = rest.join(' ').trim()
    if (name && ref) parsed.push({ name, source: 'cran', ref })
  }
  return parsed.length > 0 ? parsed : undefined
}

function extractExecutionHost(manifest: PhiSessionManifest): SessionProvenanceExecutionHost {
  const location = manifest.projectLocation
  if (location && location.kind === 'ssh') {
    const hostProfileId = nonEmptyString(location.hostProfileId)
    return {
      kind: 'remote',
      ...(hostProfileId ? { hostProfileId } : {})
    }
  }
  if (manifest.kernelRuntimeRef?.host.kind === 'ssh') {
    const hostProfileId = nonEmptyString(manifest.kernelRuntimeRef.host.hostProfileId)
    return {
      kind: 'remote',
      ...(hostProfileId ? { hostProfileId } : {})
    }
  }
  if (manifest.runtimeRef?.kind === 'remote-omp') {
    const hostProfileId = nonEmptyString(manifest.runtimeRef.hostProfileId)
    return {
      kind: 'remote',
      ...(hostProfileId ? { hostProfileId } : {})
    }
  }
  return { kind: 'local' }
}

function extractEnvironmentEntry(
  event: Record<string, unknown>
): SessionProvenanceEnvironment | undefined {
  const details = isRecord(event.details) ? event.details : undefined
  const output = nonEmptyString(event.output) ?? ''
  const outputMatch = output.match(ENV_OUTPUT_REF_RE)

  const ref = nonEmptyString(details?.ref) ?? nonEmptyString(outputMatch?.[2])
  if (!ref) return undefined

  const envId = nonEmptyString(details?.envId)
  const name = nonEmptyString(details?.name) ?? nonEmptyString(outputMatch?.[1])
  const addedPackages = stringList(details?.added)
  const notice = nonEmptyString(details?.notice)
  const sourcePackages =
    parseSourcePackages(details?.sourcePackages) ?? parseCranSourceFromText(notice ?? output)
  const reused = Boolean((notice && REUSE_NOTICE_RE.test(notice)) || REUSE_NOTICE_RE.test(output))
  const recordedAt = nonEmptyString(event.createdAt)

  return {
    ref,
    ...(envId ? { envId } : {}),
    ...(name ? { name } : {}),
    ...(addedPackages ? { addedPackages } : {}),
    ...(sourcePackages ? { sourcePackages } : {}),
    ...(reused ? { reused: true } : {}),
    ...(notice ? { notice } : {}),
    ...(recordedAt ? { recordedAt } : {})
  }
}

function extractArtifactPath(event: Record<string, unknown>): string | undefined {
  const details = isRecord(event.details) ? event.details : undefined
  const args = isRecord(event.args) ? event.args : undefined
  return (
    nonEmptyString(details?.path) ??
    nonEmptyString(details?.filePath) ??
    nonEmptyString(args?.path) ??
    nonEmptyString(args?.filePath)
  )
}

function mergeEnvironmentEntries(
  existing: SessionProvenanceEnvironment,
  incoming: SessionProvenanceEnvironment
): SessionProvenanceEnvironment {
  const added = new Set([...(existing.addedPackages ?? []), ...(incoming.addedPackages ?? [])])
  const sourceByKey = new Map<string, SessionProvenanceSourcePackage>()
  for (const pkg of [...(existing.sourcePackages ?? []), ...(incoming.sourcePackages ?? [])]) {
    const key = `${pkg.source}:${pkg.name.toLowerCase()}`
    const prev = sourceByKey.get(key)
    sourceByKey.set(key, {
      ...prev,
      ...pkg,
      ...(pkg.sha256 ? { sha256: pkg.sha256 } : prev?.sha256 ? { sha256: prev.sha256 } : {})
    })
  }
  const envId = incoming.envId ?? existing.envId
  const name = incoming.name ?? existing.name
  const reused = incoming.reused ?? existing.reused
  const notice = incoming.notice ?? existing.notice
  const recordedAt = incoming.recordedAt ?? existing.recordedAt
  return {
    ref: incoming.ref,
    ...(envId ? { envId } : {}),
    ...(name ? { name } : {}),
    ...(added.size > 0 ? { addedPackages: [...added] } : {}),
    ...(sourceByKey.size > 0 ? { sourcePackages: [...sourceByKey.values()] } : {}),
    ...(reused ? { reused: true } : {}),
    ...(notice ? { notice } : {}),
    ...(recordedAt ? { recordedAt } : {})
  }
}

/**
 * Extracts a lightweight, self-contained scientific provenance summary from a session's
 * persisted manifest and JSONL event ledger, covering both local and remote SSH runs.
 */
export function buildSessionProvenance(input: {
  manifest: PhiSessionManifest
  messagesJsonl: string
  exportedAt: string
  phiVersion?: string
}): SessionProvenance {
  const environmentsByKey = new Map<string, SessionProvenanceEnvironment>()
  const artifacts = new Set<string>()
  const startedArgsByCallId = new Map<string, Record<string, unknown>>()

  for (const rawLine of input.messagesJsonl.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue

    if (parsed.type === 'tool_call_started') {
      const callId = nonEmptyString(parsed.toolCallId)
      if (callId && isRecord(parsed.args)) {
        startedArgsByCallId.set(callId, parsed.args)
      }
      continue
    }

    if (parsed.type !== 'tool_call_completed' || parsed.isError === true) continue
    const toolName = nonEmptyString(parsed.toolName)
    if (!toolName) continue

    if (toolName === 'env_request' || toolName === 'env_build') {
      const envEntry = extractEnvironmentEntry(parsed)
      if (envEntry) {
        const key = envEntry.envId ? `${envEntry.ref}#${envEntry.envId}` : envEntry.ref
        const previous = environmentsByKey.get(key)
        environmentsByKey.set(
          key,
          previous ? mergeEnvironmentEntries(previous, envEntry) : envEntry
        )
      }
      continue
    }

    if (
      (toolName === 'write' || toolName === 'edit' || toolName === 'write_file') &&
      artifacts.size < MAX_RECORDED_ARTIFACTS
    ) {
      const callId = nonEmptyString(parsed.toolCallId)
      const enriched =
        callId && !isRecord(parsed.args) && startedArgsByCallId.has(callId)
          ? { ...parsed, args: startedArgsByCallId.get(callId) }
          : parsed
      const path = extractArtifactPath(enriched)
      if (path) artifacts.add(path)
    }
  }

  return {
    format: 'phi-session-provenance-v1',
    phiVersion: nonEmptyString(input.phiVersion) ?? PHI_VERSION,
    exportedAt: input.exportedAt,
    sessionId: input.manifest.sessionId,
    projectId: input.manifest.projectId,
    cwd: input.manifest.cwd,
    executionHost: extractExecutionHost(input.manifest),
    environments: [...environmentsByKey.values()],
    artifacts: [...artifacts]
  }
}
