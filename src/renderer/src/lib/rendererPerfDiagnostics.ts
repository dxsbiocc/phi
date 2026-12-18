import { sharedWallClockTicker } from './wallClockTicker'
import { showAppSnackbar } from './appSnackbar'

export interface MainProcessPerfStats {
  sessionLifecycles: number
  mountedSessions: number
  reapedIdleSessions: number
  activePromptRuns: number
  rssMb: number
  heapUsedMb: number
}

export interface RendererPerfSnapshot {
  capturedAt: string
  elapsedMs: number
  projectRefresh: {
    targetedBumps: number
    globalBumps: number
    skippedNonProjectBumps: number
    targetedProjectsTouched: number
  }
  sidebarIpc: {
    listProjectSessionsCalls: number
    cacheHits: number
    inFlight: number
    totalDurationMs: number
    maxDurationMs: number
    avgDurationMs: number
  }
  agentEvents: {
    batches: number
    singleEvents: number
    activeEvents: number
    backgroundEvents: number
    activeReduceMs: number
    backgroundReduceMs: number
    maxBatchMs: number
    maxBatchSize: number
  }
  renders: {
    appShellRenders: number
    projectRowRenders: number
  }
  longTasks: {
    supported: boolean
    count: number
    totalBlockingMs: number
    maxTaskMs: number
  }
  liveState: {
    wallClockSubscribers: number
    cachedSessionAgentStates: number
    cachedSessionRuntimeStates: number
    jsHeapUsedMb: number | null
  }
}

export interface RendererPerfHandle {
  snapshot: () => RendererPerfSnapshot
  reset: () => void
  summary: () => string
  copyReport: () => Promise<string>
  startWatch: (intervalMs?: number) => void
  stopWatch: () => void
}

type LiveStateProvider = () => {
  cachedSessionAgentStates: number
  cachedSessionRuntimeStates: number
}

interface PerfCounters {
  startedAtMs: number
  targetedBumps: number
  globalBumps: number
  skippedNonProjectBumps: number
  targetedProjectsTouched: number
  listProjectSessionsCalls: number
  cacheHits: number
  inFlight: number
  totalIpcDurationMs: number
  maxIpcDurationMs: number
  agentEventBatches: number
  agentSingleEvents: number
  activeAgentEvents: number
  backgroundAgentEvents: number
  activeReduceMs: number
  backgroundReduceMs: number
  maxBatchMs: number
  maxBatchSize: number
  appShellRenders: number
  projectRowRenders: number
  longTaskCount: number
  longTaskBlockingMs: number
  maxLongTaskMs: number
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function createInitialCounters(): PerfCounters {
  return {
    startedAtMs: nowMs(),
    targetedBumps: 0,
    globalBumps: 0,
    skippedNonProjectBumps: 0,
    targetedProjectsTouched: 0,
    listProjectSessionsCalls: 0,
    cacheHits: 0,
    inFlight: 0,
    totalIpcDurationMs: 0,
    maxIpcDurationMs: 0,
    agentEventBatches: 0,
    agentSingleEvents: 0,
    activeAgentEvents: 0,
    backgroundAgentEvents: 0,
    activeReduceMs: 0,
    backgroundReduceMs: 0,
    maxBatchMs: 0,
    maxBatchSize: 0,
    appShellRenders: 0,
    projectRowRenders: 0,
    longTaskCount: 0,
    longTaskBlockingMs: 0,
    maxLongTaskMs: 0
  }
}

const counters: PerfCounters = createInitialCounters()
let liveStateProvider: LiveStateProvider | null = null
let longTaskObserver: PerformanceObserver | null = null
let longTaskSupported = false
let watchTimer: ReturnType<typeof globalThis.setInterval> | null = null
let periodicLogTimer: ReturnType<typeof globalThis.setInterval> | null = null
let lastLoggedActivityStamp = ''
let shortcutListenerInstalled = false

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function readJsHeapUsedMb(): number | null {
  if (typeof performance === 'undefined') return null
  const perfWithMemory = performance as Performance & {
    memory?: { usedJSHeapSize?: number }
  }
  const bytes = perfWithMemory.memory?.usedJSHeapSize
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return null
  return round2(bytes / (1024 * 1024))
}

export function registerRendererPerfLiveStateProvider(provider: LiveStateProvider): void {
  liveStateProvider = provider
}

export function recordAppShellRender(): void {
  counters.appShellRenders += 1
}

export function recordProjectRowRender(): void {
  counters.projectRowRenders += 1
}

export function recordProjectRefreshBump(
  kind: 'targeted' | 'global' | 'skipped',
  touchedProjectCount = 0
): void {
  if (kind === 'targeted') {
    counters.targetedBumps += 1
    counters.targetedProjectsTouched += touchedProjectCount
  } else if (kind === 'global') {
    counters.globalBumps += 1
  } else {
    counters.skippedNonProjectBumps += 1
  }
}

export function recordProjectSessionsCacheHit(): void {
  counters.cacheHits += 1
}

export function recordProjectSessionsFetchStart(): () => void {
  counters.listProjectSessionsCalls += 1
  counters.inFlight += 1
  const startedAt = nowMs()
  let finished = false
  return () => {
    if (finished) return
    finished = true
    counters.inFlight = Math.max(0, counters.inFlight - 1)
    const duration = Math.max(0, nowMs() - startedAt)
    counters.totalIpcDurationMs += duration
    if (duration > counters.maxIpcDurationMs) {
      counters.maxIpcDurationMs = duration
    }
  }
}

export function recordAgentEventProcessing(input: {
  mode: 'batch' | 'single'
  eventCount: number
  belongsToActiveSession: boolean
  durationMs: number
}): void {
  const duration = Math.max(0, input.durationMs)
  if (input.mode === 'batch') {
    counters.agentEventBatches += 1
    if (duration > counters.maxBatchMs) counters.maxBatchMs = duration
    if (input.eventCount > counters.maxBatchSize) counters.maxBatchSize = input.eventCount
  } else {
    counters.agentSingleEvents += 1
  }
  if (input.belongsToActiveSession) {
    counters.activeAgentEvents += input.eventCount
    counters.activeReduceMs += duration
  } else {
    counters.backgroundAgentEvents += input.eventCount
    counters.backgroundReduceMs += duration
  }
}

export function getRendererPerfSnapshot(): RendererPerfSnapshot {
  const elapsedMs = Math.max(0, nowMs() - counters.startedAtMs)
  const live = liveStateProvider?.() ?? {
    cachedSessionAgentStates: 0,
    cachedSessionRuntimeStates: 0
  }
  const avgDurationMs =
    counters.listProjectSessionsCalls > 0
      ? counters.totalIpcDurationMs / counters.listProjectSessionsCalls
      : 0

  return {
    capturedAt: new Date().toISOString(),
    elapsedMs: round2(elapsedMs),
    projectRefresh: {
      targetedBumps: counters.targetedBumps,
      globalBumps: counters.globalBumps,
      skippedNonProjectBumps: counters.skippedNonProjectBumps,
      targetedProjectsTouched: counters.targetedProjectsTouched
    },
    sidebarIpc: {
      listProjectSessionsCalls: counters.listProjectSessionsCalls,
      cacheHits: counters.cacheHits,
      inFlight: counters.inFlight,
      totalDurationMs: round2(counters.totalIpcDurationMs),
      maxDurationMs: round2(counters.maxIpcDurationMs),
      avgDurationMs: round2(avgDurationMs)
    },
    agentEvents: {
      batches: counters.agentEventBatches,
      singleEvents: counters.agentSingleEvents,
      activeEvents: counters.activeAgentEvents,
      backgroundEvents: counters.backgroundAgentEvents,
      activeReduceMs: round2(counters.activeReduceMs),
      backgroundReduceMs: round2(counters.backgroundReduceMs),
      maxBatchMs: round2(counters.maxBatchMs),
      maxBatchSize: counters.maxBatchSize
    },
    renders: {
      appShellRenders: counters.appShellRenders,
      projectRowRenders: counters.projectRowRenders
    },
    longTasks: {
      supported: longTaskSupported,
      count: counters.longTaskCount,
      totalBlockingMs: round2(counters.longTaskBlockingMs),
      maxTaskMs: round2(counters.maxLongTaskMs)
    },
    liveState: {
      wallClockSubscribers: sharedWallClockTicker.subscriberCount(),
      cachedSessionAgentStates: live.cachedSessionAgentStates,
      cachedSessionRuntimeStates: live.cachedSessionRuntimeStates,
      jsHeapUsedMb: readJsHeapUsedMb()
    }
  }
}

export function formatRendererPerfSummary(
  snapshot: RendererPerfSnapshot = getRendererPerfSnapshot(),
  mainStats?: MainProcessPerfStats | null
): string {
  const seconds = (snapshot.elapsedMs / 1000).toFixed(1)
  const heap =
    snapshot.liveState.jsHeapUsedMb !== null ? `${snapshot.liveState.jsHeapUsedMb}MB` : 'n/a'
  const lines = [
    `[Phi Perf] window=${seconds}s heap=${heap}`,
    `  refresh: targeted=${snapshot.projectRefresh.targetedBumps} (touched=${snapshot.projectRefresh.targetedProjectsTouched}) global=${snapshot.projectRefresh.globalBumps} skipped=${snapshot.projectRefresh.skippedNonProjectBumps}`,
    `  sidebarIPC: calls=${snapshot.sidebarIpc.listProjectSessionsCalls} cacheHits=${snapshot.sidebarIpc.cacheHits} inFlight=${snapshot.sidebarIpc.inFlight} total=${snapshot.sidebarIpc.totalDurationMs}ms max=${snapshot.sidebarIpc.maxDurationMs}ms avg=${snapshot.sidebarIpc.avgDurationMs}ms`,
    `  events: batches=${snapshot.agentEvents.batches} single=${snapshot.agentEvents.singleEvents} active=${snapshot.agentEvents.activeEvents}(${snapshot.agentEvents.activeReduceMs}ms) bg=${snapshot.agentEvents.backgroundEvents}(${snapshot.agentEvents.backgroundReduceMs}ms) maxBatch=${snapshot.agentEvents.maxBatchMs}ms/${snapshot.agentEvents.maxBatchSize}ev`,
    `  renders: App=${snapshot.renders.appShellRenders} ProjectRow=${snapshot.renders.projectRowRenders} wallClockSubs=${snapshot.liveState.wallClockSubscribers}`,
    `  longTasks: count=${snapshot.longTasks.count} blocking=${snapshot.longTasks.totalBlockingMs}ms max=${snapshot.longTasks.maxTaskMs}ms supported=${snapshot.longTasks.supported}`,
    `  caches: agentStates=${snapshot.liveState.cachedSessionAgentStates} runtimeStates=${snapshot.liveState.cachedSessionRuntimeStates}`
  ]
  if (mainStats) {
    lines.push(
      `  main: mounted=${mainStats.mountedSessions}/${mainStats.sessionLifecycles} reaped=${mainStats.reapedIdleSessions} activeRuns=${mainStats.activePromptRuns} rss=${mainStats.rssMb}MB heap=${mainStats.heapUsedMb}MB`
    )
  }
  return lines.join('\n')
}

export function resetRendererPerfDiagnostics(): void {
  Object.assign(counters, createInitialCounters())
}

function ensureLongTaskObserver(): void {
  if (longTaskObserver !== null) return
  if (typeof PerformanceObserver === 'undefined') return
  const supportedTypes = PerformanceObserver.supportedEntryTypes
  if (Array.isArray(supportedTypes) && !supportedTypes.includes('longtask')) return
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const duration = entry.duration
        if (typeof duration !== 'number' || !Number.isFinite(duration)) continue
        counters.longTaskCount += 1
        counters.longTaskBlockingMs += Math.max(0, duration - 50)
        if (duration > counters.maxLongTaskMs) {
          counters.maxLongTaskMs = duration
        }
      }
    })
    observer.observe({ entryTypes: ['longtask'] })
    longTaskObserver = observer
    longTaskSupported = true
  } catch {
    longTaskSupported = false
  }
}

function activityStamp(snapshot: RendererPerfSnapshot): string {
  return [
    snapshot.projectRefresh.targetedBumps,
    snapshot.projectRefresh.globalBumps,
    snapshot.sidebarIpc.listProjectSessionsCalls,
    snapshot.agentEvents.activeEvents,
    snapshot.agentEvents.backgroundEvents,
    snapshot.renders.appShellRenders,
    snapshot.renders.projectRowRenders,
    snapshot.longTasks.count
  ].join(':')
}

async function flushPerfSnapshotToMain(
  snapshot: RendererPerfSnapshot
): Promise<MainProcessPerfStats | null> {
  if (typeof window === 'undefined') return null
  const api = (
    window as Window & {
      api?: {
        recordPerfSnapshot?: (
          payload: Record<string, unknown>
        ) => Promise<MainProcessPerfStats | null>
      }
    }
  ).api
  if (!api?.recordPerfSnapshot) return null
  try {
    return await api.recordPerfSnapshot(snapshot as unknown as Record<string, unknown>)
  } catch {
    return null
  }
}

export function installRendererPerfDiagnostics(): RendererPerfHandle {
  ensureLongTaskObserver()
  const copyReport = async (): Promise<string> => {
    const snap = getRendererPerfSnapshot()
    const mainStats = await flushPerfSnapshotToMain(snap)
    const text = formatRendererPerfSummary(snap, mainStats)
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text).catch(() => undefined)
    }
    return text
  }

  const handle: RendererPerfHandle = {
    snapshot: () => getRendererPerfSnapshot(),
    reset: () => resetRendererPerfDiagnostics(),
    summary: () => {
      const text = formatRendererPerfSummary()
      console.info(text)
      return text
    },
    copyReport,
    startWatch: (intervalMs = 5000) => {
      handle.stopWatch()
      const period = Math.max(1000, Math.floor(intervalMs))
      watchTimer = globalThis.setInterval(() => {
        console.info(formatRendererPerfSummary())
      }, period)
    },
    stopWatch: () => {
      if (watchTimer !== null) {
        globalThis.clearInterval(watchTimer)
        watchTimer = null
      }
    }
  }

  if (typeof window !== 'undefined') {
    ;(window as Window & { __PHI_PERF__?: RendererPerfHandle }).__PHI_PERF__ = handle

    // Shortcut (Cmd+Option+Shift+P on macOS, Ctrl+Alt+Shift+P elsewhere) copies
    // the quantitative report to clipboard and writes a snapshot to ~/.phi/logs/.
    if (!shortcutListenerInstalled) {
      shortcutListenerInstalled = true
      window.addEventListener('keydown', (event) => {
        if (
          (event.metaKey || event.ctrlKey) &&
          event.altKey &&
          event.shiftKey &&
          event.code === 'KeyP'
        ) {
          event.preventDefault()
          void copyReport().then(() => {
            showAppSnackbar('Phi Perf report copied to clipboard & logged to ~/.phi/logs/', 'info')
          })
        }
      })
    }

    // Periodically log active snapshots (every 15s) to ~/.phi/logs/ so packaged
    // builds without DevTools still produce quantitative bottleneck telemetry.
    if (periodicLogTimer === null) {
      periodicLogTimer = globalThis.setInterval(() => {
        const snap = getRendererPerfSnapshot()
        const stamp = activityStamp(snap)
        if (stamp === lastLoggedActivityStamp) return
        lastLoggedActivityStamp = stamp
        void flushPerfSnapshotToMain(snap)
      }, 15_000)
    }
  }

  return handle
}
