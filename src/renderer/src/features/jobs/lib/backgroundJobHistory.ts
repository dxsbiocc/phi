import { getUiLocale } from '../../../lib/i18n'
import { jobsCopy } from './jobsCopy'
import type { LiveBackgroundJob, UnifiedBackgroundJob } from './backgroundJobs'
import {
  jobDetailFields,
  jobSource,
  jobStatus,
  jobTitle,
  type JobDetailField,
  type JobTone
} from './backgroundJobLabels'

export const BACKGROUND_JOB_HISTORY_KEY = 'phi.background-jobs-history.v1'
export const MAX_RETAINED_BACKGROUND_JOBS = 50
const MAX_STORAGE_BYTES = 128 * 1024
const KINDS = new Set([
  'agent',
  'shell',
  'wrapper',
  'environment',
  'connector',
  'upload',
  'jupyter',
  'notebook-ai',
  'plugin',
  'uninstall',
  'older-kernel-wait'
])
const DETAIL_LABELS = new Set([
  '对话',
  '状态',
  '开始时间',
  '结束时间',
  '耗时',
  'Wrapper',
  '运行 ID',
  '输出目录',
  '环境',
  '环境 ID',
  '文件',
  '目标目录',
  '项目',
  '服务器',
  '调度器',
  'Notebook',
  '模型',
  '生成单元',
  '插件',
  'MCP',
  '技能',
  '连接器',
  '资源',
  '版本',
  '操作',
  '旧内核 PID',
  '轮询次数',
  '失败原因',
  'Conversation',
  'Status',
  'Started',
  'Finished',
  'Duration',
  'Run ID',
  'Output directory',
  'Environment',
  'Environment ID',
  'File',
  'Destination directory',
  'Project',
  'Server',
  'Scheduler',
  'Model',
  'Generated cells',
  'Plugin',
  'Skill',
  'Connector',
  'Resource',
  'Version',
  'Action',
  'Older kernel PID',
  'Poll attempts',
  'Polls',
  'Failure'
])

export interface JobHistorySnapshot {
  key: string
  sourceKind: LiveBackgroundJob['kind']
  timestamp: string
  title: string
  source: string
  status: { label: string; tone: Exclude<JobTone, 'running'> }
  fields: JobDetailField[]
  sessionPath?: string
  wrapperId?: string
}

export interface RetainedBackgroundJob {
  kind: 'history'
  key: string
  active: false
  timestamp: string
  snapshot: JobHistorySnapshot
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>
type HistoryState = {
  schema: 1
  records: JobHistorySnapshot[]
  clearedBefore: string | null
  dismissed: Record<string, string>
}

function emptyState(): HistoryState {
  return { schema: 1, records: [], clearedBefore: null, dismissed: {} }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  const redacted = jobsCopy.redacted
  return value
    .slice(0, limit)
    .replaceAll('\0', '')
    .replace(/\bBearer\s+[^\s"']+/gi, `Bearer ${redacted}`)
    .replace(
      /((?:api[_-]?key|access[_-]?token|auth[_-]?token|token|password|passwd|secret|--token)\s*[:=]?\s+|(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|password|passwd|secret|--token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      `$1${redacted}`
    )
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, `$1${redacted}@`)
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, redacted)
    .slice(0, limit)
}

function timestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 40) return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

function safeSessionPath(value: unknown): string | undefined {
  return typeof value === 'string' && /^phi-session:[A-Za-z0-9_-]{1,200}$/.test(value)
    ? value
    : undefined
}

function safeWrapperId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.@/-]{0,255}$/.test(value)
    ? value
    : undefined
}

function checkedSnapshot(value: unknown): JobHistorySnapshot | undefined {
  if (
    !record(value) ||
    !KINDS.has(String(value.sourceKind)) ||
    typeof value.key !== 'string' ||
    value.key.length > 512 ||
    !value.key.startsWith(`${value.sourceKind}:`)
  )
    return undefined
  const at = timestamp(value.timestamp)
  const title = text(value.title, 160)
  if (
    !at ||
    !title ||
    !record(value.status) ||
    !['success', 'error', 'neutral'].includes(String(value.status.tone)) ||
    !Array.isArray(value.fields)
  )
    return undefined
  const statusLabel = text(value.status.label, 32)
  const source = text(value.source, 96)
  if (!statusLabel || !source) return undefined
  const fields = value.fields.slice(0, 8).flatMap((field): JobDetailField[] =>
    record(field) && typeof field.label === 'string' && DETAIL_LABELS.has(field.label)
      ? [
          {
            label: field.label,
            value: text(field.value, 256),
            ...(field.mono === true ? { mono: true } : {})
          }
        ]
      : []
  )
  const sessionPath = safeSessionPath(value.sessionPath)
  const wrapperId = safeWrapperId(value.wrapperId)
  return {
    key: value.key,
    sourceKind: value.sourceKind as LiveBackgroundJob['kind'],
    timestamp: at,
    title,
    source,
    status: {
      label: statusLabel,
      tone: value.status.tone as Exclude<JobTone, 'running'>
    },
    fields,
    ...(sessionPath ? { sessionPath } : {}),
    ...(wrapperId ? { wrapperId } : {})
  }
}

function payloadOf(item: LiveBackgroundJob): object {
  switch (item.kind) {
    case 'environment':
      return item.build
    case 'connector':
      return item.setup
    case 'upload':
      return item.upload
    case 'jupyter':
    case 'notebook-ai':
      return item.job
    case 'plugin':
      return item.install
    case 'uninstall':
      return item.uninstall
    case 'older-kernel-wait':
      return item.wait
    default:
      return item.run
  }
}

const SNAPSHOT_CACHE = new WeakMap<
  object,
  {
    key: string
    timestamp: string
    locale: string
    snapshot: JobHistorySnapshot | undefined
  }
>()

/** Only display metadata is retained: safe command summaries, never raw args, prompts, logs, errors or configs. */
function snapshotOf(item: LiveBackgroundJob): JobHistorySnapshot | undefined {
  if (item.active) return undefined
  const locale = getUiLocale()
  const payload = payloadOf(item)
  const cached = SNAPSHOT_CACHE.get(payload)
  if (
    cached &&
    cached.key === item.key &&
    cached.timestamp === item.timestamp &&
    cached.locale === locale
  ) {
    return cached.snapshot
  }
  const status = jobStatus(item)
  if (status.tone === 'running') return undefined
  const fields = jobDetailFields(item, Date.parse(item.timestamp)).filter((field) =>
    DETAIL_LABELS.has(field.label)
  )
  if (!fields.some((field) => field.label === jobsCopy.status))
    fields.push({ label: jobsCopy.status, value: status.label })
  if (!fields.some((field) => field.label === jobsCopy.finished)) {
    fields.push({
      label: jobsCopy.finished,
      value: new Date(item.timestamp).toLocaleString(locale)
    })
  }
  const snapshot = checkedSnapshot({
    key: item.key,
    sourceKind: item.kind,
    timestamp: item.timestamp,
    title: jobTitle(item),
    source: jobSource(item) || (item.kind === 'agent' ? 'Agent' : jobsCopy.backgroundCommand),
    status,
    fields,
    ...(item.kind === 'agent' || item.kind === 'shell'
      ? { sessionPath: item.run.sessionPath }
      : item.kind === 'older-kernel-wait' && item.wait.sessionPath
        ? { sessionPath: item.wait.sessionPath }
        : {}),
    ...(item.kind === 'wrapper' ? { wrapperId: item.run.wrapper.canonicalId } : {})
  })
  SNAPSHOT_CACHE.set(payload, {
    key: item.key,
    timestamp: item.timestamp,
    locale,
    snapshot
  })
  return snapshot
}

function sameSnapshot(left: JobHistorySnapshot, right: JobHistorySnapshot): boolean {
  if (left === right) return true
  if (
    left.key !== right.key ||
    left.sourceKind !== right.sourceKind ||
    left.timestamp !== right.timestamp ||
    left.title !== right.title ||
    left.source !== right.source ||
    left.sessionPath !== right.sessionPath ||
    left.wrapperId !== right.wrapperId ||
    left.status.label !== right.status.label ||
    left.status.tone !== right.status.tone ||
    left.fields.length !== right.fields.length
  ) {
    return false
  }
  for (let i = 0; i < left.fields.length; i += 1) {
    const a = left.fields[i]!
    const b = right.fields[i]!
    if (a.label !== b.label || a.value !== b.value || Boolean(a.mono) !== Boolean(b.mono)) {
      return false
    }
  }
  return true
}

function newestFirst(left: { timestamp: string }, right: { timestamp: string }): number {
  return right.timestamp > left.timestamp ? 1 : right.timestamp < left.timestamp ? -1 : 0
}

function readDismissedMap(value: unknown): Record<string, string> {
  const dismissed: Record<string, string> = {}
  if (!record(value)) return dismissed
  for (const [key, at] of Object.entries(value).slice(0, MAX_RETAINED_BACKGROUND_JOBS)) {
    const endedAt = timestamp(at)
    if (key.length <= 512 && KINDS.has(key.split(':')[0]) && endedAt) dismissed[key] = endedAt
  }
  return dismissed
}

function readRecordsMap(rawRecords: unknown[]): JobHistorySnapshot[] {
  const records = new Map<string, JobHistorySnapshot>()
  for (const candidate of rawRecords.slice(0, MAX_RETAINED_BACKGROUND_JOBS)) {
    const item = checkedSnapshot(candidate)
    if (item && (!records.has(item.key) || records.get(item.key)!.timestamp < item.timestamp))
      records.set(item.key, item)
  }
  return [...records.values()].sort(newestFirst)
}

function readState(storage: StorageLike | undefined): HistoryState {
  try {
    const raw = storage?.getItem(BACKGROUND_JOB_HISTORY_KEY)
    if (!raw || raw.length > MAX_STORAGE_BYTES) return emptyState()
    const value: unknown = JSON.parse(raw)
    if (!record(value) || value.schema !== 1 || !Array.isArray(value.records)) return emptyState()
    return {
      schema: 1,
      records: readRecordsMap(value.records),
      clearedBefore: timestamp(value.clearedBefore),
      dismissed: readDismissedMap(value.dismissed)
    }
  } catch {
    return emptyState()
  }
}

function sameLiveRecentRefs(
  left: readonly LiveBackgroundJob[],
  right: readonly LiveBackgroundJob[]
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

/** Local display history, independent from the authoritative runtime job registries. */
export class BackgroundJobHistory {
  private state: HistoryState
  private recordsByKey: Map<string, JobHistorySnapshot>
  private retainedByKey: Map<string, RetainedBackgroundJob>
  private historyRevision = 0
  private lastObservedRecentRef: readonly LiveBackgroundJob[] | undefined
  private cachedSelect:
    | {
        revision: number
        liveRecentRef: readonly LiveBackgroundJob[]
        liveRecent: readonly LiveBackgroundJob[]
        activeOverlapSig: string
        recent: UnifiedBackgroundJob[]
      }
    | undefined
  private saved: string

  constructor(private readonly storage?: StorageLike) {
    this.state = readState(storage)
    this.recordsByKey = new Map(this.state.records.map((item) => [item.key, item]))
    this.retainedByKey = new Map()
    this.syncRetainedWrappers()
    this.saved = JSON.stringify(this.state)
  }

  private syncRetainedWrappers(): void {
    const nextRetained = new Map<string, RetainedBackgroundJob>()
    for (let i = 0; i < this.state.records.length; i += 1) {
      const snapshot = this.state.records[i]!
      const prev = this.retainedByKey.get(snapshot.key)
      if (prev && prev.snapshot === snapshot) {
        nextRetained.set(snapshot.key, prev)
      } else {
        nextRetained.set(snapshot.key, {
          kind: 'history',
          key: snapshot.key,
          active: false,
          timestamp: snapshot.timestamp,
          snapshot
        })
      }
    }
    this.retainedByKey = nextRetained
  }

  serialize(): string {
    return this.saved
  }

  mergeSerialized(serialized: string): void {
    const incoming = readState({ getItem: () => serialized, setItem: () => undefined })
    const records = new Map<string, JobHistorySnapshot>()
    for (const item of [...this.state.records, ...incoming.records]) {
      const previous = records.get(item.key)
      if (!previous || previous.timestamp < item.timestamp) records.set(item.key, item)
    }
    const dismissed = { ...this.state.dismissed }
    for (const [key, at] of Object.entries(incoming.dismissed)) {
      if (!dismissed[key] || dismissed[key] < at) dismissed[key] = at
    }
    this.state = {
      schema: 1,
      records: [...records.values()].sort(newestFirst).slice(0, MAX_RETAINED_BACKGROUND_JOBS),
      clearedBefore:
        [this.state.clearedBefore, incoming.clearedBefore]
          .filter((at): at is string => !!at)
          .sort()
          .at(-1) ?? null,
      dismissed: Object.fromEntries(
        Object.entries(dismissed)
          .sort((left, right) => (right[1] > left[1] ? 1 : right[1] < left[1] ? -1 : 0))
          .slice(0, MAX_RETAINED_BACKGROUND_JOBS)
      )
    }
    this.state.records = this.state.records.filter((item) => this.visible(item))
    this.recordsByKey = new Map(this.state.records.map((item) => [item.key, item]))
    this.syncRetainedWrappers()
    this.lastObservedRecentRef = undefined
    this.historyRevision += 1
    this.save()
  }

  /**
   * Fast O(|active|) incremental observation when the partitioned `live.recent`
   * array reference is unchanged across active progress ticks.
   */
  observeLive(
    live: { active: readonly LiveBackgroundJob[]; recent: readonly LiveBackgroundJob[] },
    vanished?: readonly LiveBackgroundJob[]
  ): string {
    const hasVanished = Boolean(vanished && vanished.length > 0)
    if (!hasVanished && this.lastObservedRecentRef === live.recent) {
      let evicted = false
      for (let i = 0; i < live.active.length; i += 1) {
        if (this.recordsByKey.delete(live.active[i]!.key)) {
          evicted = true
        }
      }
      if (!evicted) return this.saved
    }

    const combined: LiveBackgroundJob[] = []
    for (let i = 0; i < live.active.length; i += 1) combined.push(live.active[i]!)
    for (let i = 0; i < live.recent.length; i += 1) combined.push(live.recent[i]!)
    if (vanished) {
      for (let i = 0; i < vanished.length; i += 1) combined.push(vanished[i]!)
    }
    const serialized = this.observe(combined)
    if (!hasVanished) {
      this.lastObservedRecentRef = live.recent
    } else {
      this.lastObservedRecentRef = undefined
    }
    return serialized
  }

  /** Return the same serialized snapshot that local storage receives. */
  observe(items: readonly LiveBackgroundJob[]): string {
    let dirty = false
    // Pass 1: evict terminal snapshots superseded by a newly active attempt first,
    // so the 50-record floor timestamp below reflects the true remaining capacity.
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!
      if (item.active && this.recordsByKey.delete(item.key)) {
        dirty = true
      }
    }

    let floorTimestamp =
      !dirty &&
      this.recordsByKey.size >= MAX_RETAINED_BACKGROUND_JOBS &&
      this.state.records.length >= MAX_RETAINED_BACKGROUND_JOBS
        ? this.state.records[MAX_RETAINED_BACKGROUND_JOBS - 1]!.timestamp
        : undefined

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!
      if (item.active) continue
      const snapshot = snapshotOf(item)
      if (!snapshot || !this.visible(snapshot)) continue
      const prev = this.recordsByKey.get(item.key)
      if (!prev) {
        if (floorTimestamp !== undefined && snapshot.timestamp <= floorTimestamp) {
          continue
        }
        this.recordsByKey.set(item.key, snapshot)
        dirty = true
      } else if (!sameSnapshot(prev, snapshot)) {
        if (snapshot.timestamp < prev.timestamp) {
          floorTimestamp = undefined
        }
        this.recordsByKey.set(item.key, snapshot)
        dirty = true
      }
    }
    if (!dirty) return this.saved

    const sorted: JobHistorySnapshot[] = []
    for (const snapshot of this.recordsByKey.values()) {
      if (this.visible(snapshot)) sorted.push(snapshot)
    }
    sorted.sort(newestFirst)
    if (sorted.length > MAX_RETAINED_BACKGROUND_JOBS) {
      sorted.length = MAX_RETAINED_BACKGROUND_JOBS
    }
    this.state.records = sorted
    this.recordsByKey = new Map(sorted.map((item) => [item.key, item]))
    this.syncRetainedWrappers()
    this.historyRevision += 1
    return this.save()
  }

  select(live: { active: readonly LiveBackgroundJob[]; recent: readonly LiveBackgroundJob[] }): {
    active: UnifiedBackgroundJob[]
    recent: UnifiedBackgroundJob[]
  } {
    let activeOverlapSig = ''
    for (let i = 0; i < live.active.length; i += 1) {
      const key = live.active[i]!.key
      if (this.recordsByKey.has(key)) {
        activeOverlapSig = activeOverlapSig ? `${activeOverlapSig}\n${key}` : key
      }
    }
    if (
      this.cachedSelect &&
      this.cachedSelect.revision === this.historyRevision &&
      this.cachedSelect.activeOverlapSig === activeOverlapSig &&
      (this.cachedSelect.liveRecentRef === live.recent ||
        sameLiveRecentRefs(this.cachedSelect.liveRecent, live.recent))
    ) {
      return {
        active: [...live.active],
        recent: this.cachedSelect.recent
      }
    }

    const liveKeys = new Set<string>()
    for (let i = 0; i < live.active.length; i += 1) liveKeys.add(live.active[i]!.key)
    for (let i = 0; i < live.recent.length; i += 1) liveKeys.add(live.recent[i]!.key)

    const mergedRecent: UnifiedBackgroundJob[] = []
    for (let i = 0; i < live.recent.length; i += 1) {
      const item = live.recent[i]!
      if (this.visible(item)) mergedRecent.push(item)
    }
    for (let i = 0; i < this.state.records.length; i += 1) {
      const snapshot = this.state.records[i]!
      if (!liveKeys.has(snapshot.key) && this.visible(snapshot)) {
        const retained = this.retainedByKey.get(snapshot.key)
        if (retained) mergedRecent.push(retained)
      }
    }
    if (mergedRecent.length > 1) mergedRecent.sort(newestFirst)
    if (mergedRecent.length > MAX_RETAINED_BACKGROUND_JOBS) {
      mergedRecent.length = MAX_RETAINED_BACKGROUND_JOBS
    }

    this.cachedSelect = {
      revision: this.historyRevision,
      liveRecentRef: live.recent,
      liveRecent: live.recent.slice(),
      activeOverlapSig,
      recent: mergedRecent
    }
    return {
      active: [...live.active],
      recent: mergedRecent
    }
  }

  clearCompleted(live: readonly LiveBackgroundJob[], now = new Date().toISOString()): void {
    const cutoff = timestamp(now) ?? new Date().toISOString()
    this.state.clearedBefore =
      this.state.clearedBefore && this.state.clearedBefore > cutoff
        ? this.state.clearedBefore
        : cutoff
    // Timestamp fences permit a later build/connection attempt with the same ID to appear.
    const future = [
      ...Object.entries(this.state.dismissed).map(([key, at]) => ({ key, timestamp: at })),
      ...this.state.records,
      ...live.filter((item) => !item.active)
    ]
      .filter((item) => item.timestamp > this.state.clearedBefore!)
      .sort(newestFirst)
    const dismissed = new Map<string, string>()
    for (const item of future) if (!dismissed.has(item.key)) dismissed.set(item.key, item.timestamp)
    this.state.dismissed = Object.fromEntries([...dismissed].slice(0, MAX_RETAINED_BACKGROUND_JOBS))
    this.state.records = []
    this.recordsByKey.clear()
    this.retainedByKey.clear()
    this.lastObservedRecentRef = undefined
    this.historyRevision += 1
    this.save()
  }

  private visible(item: { key: string; timestamp: string }): boolean {
    return (
      (!this.state.clearedBefore || item.timestamp > this.state.clearedBefore) &&
      (!this.state.dismissed[item.key] || item.timestamp > this.state.dismissed[item.key])
    )
  }

  private save(): string {
    let serialized = JSON.stringify(this.state)
    if (serialized === this.saved) return serialized
    // Max UTF-8 length of a UTF-16 code unit is 3 bytes (or 4 bytes per surrogate pair = 2 bytes/unit).
    if (serialized.length * 3 > MAX_STORAGE_BYTES) {
      let bytes = SHARED_UTF8_ENCODER.encode(serialized).byteLength
      while (bytes > MAX_STORAGE_BYTES && this.state.records.length > 0) {
        const popped = this.state.records.pop()
        if (popped) {
          this.recordsByKey.delete(popped.key)
          this.retainedByKey.delete(popped.key)
        }
        serialized = JSON.stringify(this.state)
        bytes =
          serialized.length * 3 <= MAX_STORAGE_BYTES
            ? serialized.length
            : SHARED_UTF8_ENCODER.encode(serialized).byteLength
      }
      if (serialized === this.saved || bytes > MAX_STORAGE_BYTES) {
        this.saved = serialized
        return serialized
      }
    }
    this.saved = serialized
    try {
      this.storage?.setItem(BACKGROUND_JOB_HISTORY_KEY, serialized)
    } catch {
      /* Storage may be disabled or full; current-window history still works. */
    }
    return serialized
  }
}

const SHARED_UTF8_ENCODER = new TextEncoder()

export function backgroundJobHistoryStorage(): StorageLike | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}
