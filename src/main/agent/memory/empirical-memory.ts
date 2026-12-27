import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, realpathSync, statSync, type Stats } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

import {
  EMPIRICAL_MEMORY_KINDS,
  EMPIRICAL_MEMORY_STATUSES,
  type EmpiricalMemoryEntry,
  type EmpiricalMemoryKind,
  type EmpiricalMemoryStatus,
  type SaveEmpiricalMemoryInput
} from '../../../shared/projectMemoryTypes'
import { redactSensitiveText } from '../redaction'

export const EMPIRICAL_MEMORY_FILE = 'empirical.json'
export const MAX_EMPIRICAL_ENTRIES = 100

const MAX_HASH_FILE_BYTES = 100 * 1024 * 1024
const MAX_STATEMENT_CHARS = 2000

export interface ProvenanceEmpiricalBundle {
  runId: string
  hypotheses: Array<{
    id: string
    statement: string
    verdict: string
    supportingStepIds: string[]
  }>
  artifacts: Array<{ path: string }>
  keyMetrics: Array<{ name: string; value: number; sourcePath: string }>
}

export function isEmpiricalMemoryKind(value: unknown): value is EmpiricalMemoryKind {
  return typeof value === 'string' && (EMPIRICAL_MEMORY_KINDS as readonly string[]).includes(value)
}

export function isEmpiricalMemoryStatus(value: unknown): value is EmpiricalMemoryStatus {
  return (
    typeof value === 'string' && (EMPIRICAL_MEMORY_STATUSES as readonly string[]).includes(value)
  )
}

/**
 * Validates and normalizes a project-relative evidence path to POSIX separators.
 * Rejects empty strings, control characters, absolute paths, and `..` traversal.
 */
export function normalizeEmpiricalEvidencePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  if (/[\p{Cc}\p{Cf}]/u.test(raw)) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) {
    return null
  }
  const posix = trimmed.replace(/\\/g, '/')
  if (isAbsolute(posix)) return null
  const rawSegments = posix.split('/')
  if (rawSegments.some((segment) => segment === '..')) return null
  const segments = rawSegments.filter((segment) => segment.length > 0 && segment !== '.')
  if (segments.length === 0) return null
  return segments.join('/')
}

function normalizeStatementKey(statement: string): string {
  return statement.trim().replace(/\s+/g, ' ').toLowerCase()
}

function redactEmpiricalStatement(raw: string): string {
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_STATEMENT_CHARS)
  if (!cleaned) return ''
  const redacted = redactSensitiveText(cleaned).trim()
  if (!redacted) return ''
  if (redacted.replace(/\[redacted\]/g, '').trim().length === 0) return ''
  return redacted
}

function resolveRealWorkspaceRoot(workspaceRoot?: string): string | null {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return null
  try {
    const resolved = realpathSync(workspaceRoot)
    return statSync(resolved).isDirectory() ? resolved : null
  } catch {
    return null
  }
}

const MAX_CACHED_ARTIFACT_DIGESTS = 1024
const artifactSha256Cache = new Map<
  string,
  {
    dev: number
    ino: number
    size: number
    mtimeMs: number
    ctimeMs: number
    sha256: string
  }
>()

function sameArtifactStat(
  left: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number },
  right: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  )
}

function cacheArtifactSha256(targetReal: string, info: Stats, sha256: string): void {
  const after = statSync(targetReal)
  if (!sameArtifactStat(after, info)) return
  artifactSha256Cache.delete(targetReal)
  if (artifactSha256Cache.size >= MAX_CACHED_ARTIFACT_DIGESTS) {
    const oldest = artifactSha256Cache.keys().next().value
    if (oldest !== undefined) artifactSha256Cache.delete(oldest)
  }
  artifactSha256Cache.set(targetReal, {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
    sha256
  })
}

async function hashWorkspaceArtifact(
  workspaceReal: string,
  normalizedRelativePath: string
): Promise<string | null> {
  let targetReal: string
  try {
    targetReal = realpathSync(join(workspaceReal, normalizedRelativePath))
  } catch {
    return null
  }
  const rel = relative(workspaceReal, targetReal)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return null
  }
  let info: Stats
  try {
    info = statSync(targetReal)
    if (!info.isFile() || info.size > MAX_HASH_FILE_BYTES) return null
  } catch {
    artifactSha256Cache.delete(targetReal)
    return null
  }
  const cached = artifactSha256Cache.get(targetReal)
  if (cached && sameArtifactStat(cached, info)) return cached.sha256
  try {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(targetReal)) {
      hash.update(chunk as Buffer)
    }
    const sha256 = hash.digest('hex')
    // Re-stat after streaming so a concurrent write mid-stream is not cached under the old stamp.
    cacheArtifactSha256(targetReal, info, sha256)
    return sha256
  } catch {
    return null
  }
}

function parsePersistedEvidencePaths(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const normalized = normalizeEmpiricalEvidencePath(item)
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized)
      result.push(normalized)
    }
  }
  return result
}

function parsePersistedHashes(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const hashes: Record<string, string> = {}
  for (const [pathKey, digest] of Object.entries(value as Record<string, unknown>)) {
    const normalizedKey = normalizeEmpiricalEvidencePath(pathKey)
    if (normalizedKey && typeof digest === 'string' && /^[a-f0-9]{64}$/i.test(digest)) {
      hashes[normalizedKey] = digest.toLowerCase()
    }
  }
  return Object.keys(hashes).length > 0 ? hashes : undefined
}

function optionalTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function parsePersistedEntry(raw: unknown): EmpiricalMemoryEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const id = optionalTrimmedString(record.id)
  const statement = optionalTrimmedString(record.statement)
  if (!id || !statement || !isEmpiricalMemoryKind(record.kind)) return null

  const evidencePaths = parsePersistedEvidencePaths(record.evidencePaths)
  if (evidencePaths.length === 0) return null

  const status: EmpiricalMemoryStatus = isEmpiricalMemoryStatus(record.status)
    ? record.status
    : 'exploratory'
  const updatedAt = optionalTrimmedString(record.updatedAt) ?? new Date(0).toISOString()
  const artifactSha256 = parsePersistedHashes(record.artifactSha256)
  const planRunId = optionalTrimmedString(record.planRunId)

  return {
    id,
    kind: record.kind,
    statement,
    evidencePaths,
    ...(artifactSha256 ? { artifactSha256 } : {}),
    ...(planRunId ? { planRunId } : {}),
    status,
    updatedAt
  }
}

function sortNewestFirst(entries: EmpiricalMemoryEntry[]): EmpiricalMemoryEntry[] {
  return [...entries].sort((a, b) => {
    const aTime = Date.parse(a.updatedAt)
    const bTime = Date.parse(b.updatedAt)
    if (!Number.isNaN(aTime) && !Number.isNaN(bTime) && bTime !== aTime) {
      return bTime - aTime
    }
    return b.updatedAt.localeCompare(a.updatedAt)
  })
}

async function readPersistedEntries(root: string): Promise<EmpiricalMemoryEntry[]> {
  const filePath = join(root, EMPIRICAL_MEMORY_FILE)
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const entries = parsed
    .map(parsePersistedEntry)
    .filter((entry): entry is EmpiricalMemoryEntry => entry !== null)
  return sortNewestFirst(entries)
}

function toPersistedEntry(entry: EmpiricalMemoryEntry): EmpiricalMemoryEntry {
  return {
    id: entry.id,
    kind: entry.kind,
    statement: entry.statement,
    evidencePaths: entry.evidencePaths,
    ...(entry.artifactSha256 ? { artifactSha256: entry.artifactSha256 } : {}),
    ...(entry.planRunId ? { planRunId: entry.planRunId } : {}),
    status: entry.status,
    updatedAt: entry.updatedAt
  }
}

async function writePersistedEntries(root: string, entries: EmpiricalMemoryEntry[]): Promise<void> {
  await mkdir(root, { recursive: true })
  const filePath = join(root, EMPIRICAL_MEMORY_FILE)
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  const payload = JSON.stringify(entries.map(toPersistedEntry), null, 2)
  await writeFile(temporary, `${payload}\n`, 'utf8')
  await rename(temporary, filePath)
}

interface ValidatedSaveEmpiricalInput {
  kind: EmpiricalMemoryKind
  status: EmpiricalMemoryStatus
  statement: string
  evidencePaths: string[]
  planRunId?: string
}

function validateEvidencePathsStrict(rawPaths: unknown): string[] {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new Error('Empirical memory requires at least one project-relative evidencePath.')
  }
  const normalizedPaths: string[] = []
  const seen = new Set<string>()
  for (const rawPath of rawPaths) {
    const normalized = normalizeEmpiricalEvidencePath(rawPath)
    if (!normalized) {
      throw new Error(`Invalid project-relative evidencePath: ${String(rawPath)}`)
    }
    if (!seen.has(normalized)) {
      seen.add(normalized)
      normalizedPaths.push(normalized)
    }
  }
  return normalizedPaths
}

function validateSaveEmpiricalInput(input: SaveEmpiricalMemoryInput): ValidatedSaveEmpiricalInput {
  if (!input || typeof input !== 'object') {
    throw new Error('Invalid empirical memory input.')
  }
  if (!isEmpiricalMemoryKind(input.kind)) {
    throw new Error(`Invalid empirical memory kind: ${String(input.kind)}`)
  }
  const status: EmpiricalMemoryStatus = input.status === undefined ? 'exploratory' : input.status
  if (!isEmpiricalMemoryStatus(status)) {
    throw new Error(`Invalid empirical memory status: ${String(input.status)}`)
  }
  if (typeof input.statement !== 'string') {
    throw new Error('Empirical memory statement must be a non-empty string.')
  }
  const statement = redactEmpiricalStatement(input.statement)
  if (!statement) {
    throw new Error('Empirical memory statement is empty after redaction.')
  }
  const evidencePaths = validateEvidencePathsStrict(input.evidencePaths)
  const planRunId =
    typeof input.planRunId === 'string' && input.planRunId.trim()
      ? input.planRunId.trim()
      : undefined
  return { kind: input.kind, status, statement, evidencePaths, ...(planRunId ? { planRunId } : {}) }
}

async function computeArtifactHashes(
  workspaceRoot: string | undefined,
  evidencePaths: string[]
): Promise<Record<string, string> | undefined> {
  const workspaceReal = resolveRealWorkspaceRoot(workspaceRoot)
  if (!workspaceReal) return undefined
  const hashes: Record<string, string> = {}
  for (const evidencePath of evidencePaths) {
    const digest = await hashWorkspaceArtifact(workspaceReal, evidencePath)
    if (digest) hashes[evidencePath] = digest
  }
  return Object.keys(hashes).length > 0 ? hashes : undefined
}

function findMatchingEntryIndex(
  entries: EmpiricalMemoryEntry[],
  kind: EmpiricalMemoryKind,
  statementKey: string,
  planRunId?: string
): number {
  return entries.findIndex((item) => {
    if (normalizeStatementKey(item.statement) !== statementKey) return false
    if (item.kind === kind) return true
    return Boolean(planRunId && item.planRunId && item.planRunId === planRunId)
  })
}

export async function readEmpiricalMemory(
  root: string,
  workspaceRoot?: string
): Promise<EmpiricalMemoryEntry[]> {
  const entries = await readPersistedEntries(root)
  const workspaceReal = resolveRealWorkspaceRoot(workspaceRoot)
  if (!workspaceReal) return entries

  const perPassHashMemo = new Map<string, Promise<string | null>>()
  const getHash = (evidencePath: string): Promise<string | null> => {
    let pending = perPassHashMemo.get(evidencePath)
    if (!pending) {
      pending = hashWorkspaceArtifact(workspaceReal, evidencePath)
      perPassHashMemo.set(evidencePath, pending)
    }
    return pending
  }

  const annotated: EmpiricalMemoryEntry[] = []
  for (const entry of entries) {
    if (!entry.artifactSha256) {
      annotated.push(entry)
      continue
    }
    const stalePaths: string[] = []
    for (const [evidencePath, expectedSha256] of Object.entries(entry.artifactSha256)) {
      const currentSha256 = await getHash(evidencePath)
      if (!currentSha256 || currentSha256 !== expectedSha256) {
        stalePaths.push(evidencePath)
      }
    }
    annotated.push(stalePaths.length > 0 ? { ...entry, stalePaths } : entry)
  }
  return annotated
}

export async function saveEmpiricalMemory(
  root: string,
  input: SaveEmpiricalMemoryInput,
  workspaceRoot?: string
): Promise<{ entry: EmpiricalMemoryEntry; stored: number }> {
  const validated = validateSaveEmpiricalInput(input)
  const artifactSha256 = await computeArtifactHashes(workspaceRoot, validated.evidencePaths)

  const existing = await readPersistedEntries(root)
  const matchIndex = findMatchingEntryIndex(
    existing,
    validated.kind,
    normalizeStatementKey(validated.statement),
    validated.planRunId
  )
  const matched = matchIndex >= 0 ? existing[matchIndex] : undefined
  const mergedPlanRunId = validated.planRunId ?? matched?.planRunId

  const entry: EmpiricalMemoryEntry = {
    id: matched?.id ?? randomUUID(),
    kind: validated.kind,
    statement: validated.statement,
    evidencePaths: validated.evidencePaths,
    ...(artifactSha256 ? { artifactSha256 } : {}),
    ...(mergedPlanRunId ? { planRunId: mergedPlanRunId } : {}),
    status: validated.status,
    updatedAt: new Date().toISOString()
  }

  const remaining =
    matchIndex >= 0
      ? [...existing.slice(0, matchIndex), ...existing.slice(matchIndex + 1)]
      : existing
  const next = [entry, ...remaining].slice(0, MAX_EMPIRICAL_ENTRIES)
  await writePersistedEntries(root, next)
  return { entry, stored: 1 }
}

export async function deleteEmpiricalMemory(root: string, id: string): Promise<void> {
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('Invalid empirical memory id.')
  }
  const targetId = id.trim()
  const existing = await readPersistedEntries(root)
  const index = existing.findIndex((entry) => entry.id === targetId)
  if (index < 0) {
    throw new Error(`Empirical memory entry not found: ${targetId}`)
  }
  const next = [...existing.slice(0, index), ...existing.slice(index + 1)]
  await writePersistedEntries(root, next)
}

function mapHypothesisVerdict(verdict: string): EmpiricalMemoryStatus | null {
  const normalized = verdict.trim().toLowerCase()
  if (normalized === 'verified' || normalized === 'supported' || normalized === 'confirmed') {
    return 'verified'
  }
  if (normalized === 'refuted' || normalized === 'rejected' || normalized === 'falsified') {
    return 'refuted'
  }
  return null
}

function collectUniqueNormalizedPaths(rawPaths: Array<string | undefined>): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const rawPath of rawPaths) {
    const normalized = normalizeEmpiricalEvidencePath(rawPath)
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized)
      result.push(normalized)
    }
  }
  return result
}

function upsertCandidate(
  candidates: Map<string, SaveEmpiricalMemoryInput>,
  candidate: SaveEmpiricalMemoryInput
): void {
  const key = `${candidate.kind}:${normalizeStatementKey(candidate.statement)}`
  const previous = candidates.get(key)
  if (!previous) {
    candidates.set(key, candidate)
    return
  }
  for (const path of candidate.evidencePaths) {
    if (!previous.evidencePaths.includes(path)) previous.evidencePaths.push(path)
  }
}

function appendHypothesisCandidates(
  candidates: Map<string, SaveEmpiricalMemoryInput>,
  hypotheses: ProvenanceEmpiricalBundle['hypotheses'],
  evidencePaths: string[],
  planRunId?: string
): void {
  if (evidencePaths.length === 0) return
  for (const hypothesis of hypotheses) {
    const status = mapHypothesisVerdict(hypothesis?.verdict ?? '')
    const statement = typeof hypothesis?.statement === 'string' ? hypothesis.statement.trim() : ''
    if (!status || !statement) continue
    upsertCandidate(candidates, {
      kind: 'hypothesis_verdict',
      statement,
      evidencePaths: [...evidencePaths],
      ...(planRunId ? { planRunId } : {}),
      status
    })
  }
}

function appendMetricCandidates(
  candidates: Map<string, SaveEmpiricalMemoryInput>,
  metrics: ProvenanceEmpiricalBundle['keyMetrics'],
  planRunId?: string
): void {
  for (const metric of metrics) {
    const name = typeof metric?.name === 'string' ? metric.name.trim() : ''
    const value = metric?.value
    const sourcePath = normalizeEmpiricalEvidencePath(metric?.sourcePath)
    if (!name || typeof value !== 'number' || !Number.isFinite(value) || !sourcePath) continue
    upsertCandidate(candidates, {
      kind: 'finding',
      statement: `${name} = ${value}`,
      evidencePaths: [sourcePath],
      ...(planRunId ? { planRunId } : {}),
      status: 'verified'
    })
  }
}

/**
 * Pure helper converting verified/refuted hypothesis verdicts and key metrics from a
 * provenance bundle into deduplicated empirical memory candidates.
 */
export function buildEmpiricalCandidatesFromProvenance(
  bundle: ProvenanceEmpiricalBundle
): SaveEmpiricalMemoryInput[] {
  const planRunId =
    typeof bundle.runId === 'string' && bundle.runId.trim() ? bundle.runId.trim() : undefined
  const artifactPaths = collectUniqueNormalizedPaths((bundle.artifacts ?? []).map((a) => a?.path))
  const metricPaths = collectUniqueNormalizedPaths(
    (bundle.keyMetrics ?? []).map((m) => m?.sourcePath)
  )
  const fallbackHypothesisEvidence = artifactPaths.length > 0 ? artifactPaths : metricPaths

  const candidates = new Map<string, SaveEmpiricalMemoryInput>()
  appendHypothesisCandidates(
    candidates,
    bundle.hypotheses ?? [],
    fallbackHypothesisEvidence,
    planRunId
  )
  appendMetricCandidates(candidates, bundle.keyMetrics ?? [], planRunId)
  return [...candidates.values()]
}
