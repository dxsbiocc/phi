import type { EnvHandle } from '../envs'
import { computeEnvId } from '../envs'
import { createBuildProgressSampler, tryEstimateBuild } from '../envs/estimate'
import type {
  EnvironmentBuild,
  EnvironmentBuildEstimate,
  EnvironmentBuildLogEntry,
  EnvironmentBuildProgress
} from '../../../shared/environmentBuildTypes'
import { buildEnvironment, type EnvironmentDescriptor } from './environment-refs'

import { errorMessage } from '../../../shared/errorCodes'

const FINISHED_LIMIT = 20
const SAMPLE_MS = 1000
const MAX_BUILD_LOG_ENTRIES = 50
const POST_CREATE_PHASES = new Set([
  'source-packages',
  'application',
  'activation',
  'finalize',
  'done'
])

export interface EnvironmentBuildStartOptions {
  ref: string
  requestedBy?: { skill?: string; agent?: string; wrapper?: string; plugin?: string; mcp?: string }
}

export interface EnvironmentBuilds {
  start(
    descriptor: EnvironmentDescriptor,
    options: EnvironmentBuildStartOptions
  ): Promise<EnvHandle>
  list(): EnvironmentBuild[]
  cancel(envId: string): void
}

interface ActiveBuild {
  controller: AbortController
  record: EnvironmentBuild
  promise: Promise<EnvHandle>
  timer?: ReturnType<typeof setInterval>
  sampleProgress?: () => EnvironmentBuildProgress
}

function cloneBuild(record: EnvironmentBuild): EnvironmentBuild {
  return {
    ...record,
    estimate: { ...record.estimate },
    progress: { ...record.progress },
    ...(record.entries ? { entries: record.entries.map((entry) => ({ ...entry })) } : {})
  }
}

function appendBuildEntry(
  entries: EnvironmentBuildLogEntry[] | undefined,
  nextEntry: EnvironmentBuildLogEntry,
  settlePreviousAs: 'completed' | 'cancelled' = 'completed'
): EnvironmentBuildLogEntry[] {
  const next = (entries ?? []).map((entry) =>
    entry.status === 'running' ? { ...entry, status: settlePreviousAs } : { ...entry }
  )
  const last = next.at(-1)
  if (last && last.phase === nextEntry.phase && last.message === nextEntry.message) {
    next[next.length - 1] = { ...last, at: nextEntry.at, status: nextEntry.status }
    return next
  }
  next.push(nextEntry)
  return next.length > MAX_BUILD_LOG_ENTRIES ? next.slice(-MAX_BUILD_LOG_ENTRIES) : next
}

function progressFrom(estimate: EnvironmentBuildEstimate): EnvironmentBuildProgress {
  const progress: EnvironmentBuildProgress = {
    packagesDone: estimate.cachedPackages,
    packages: estimate.packages
  }
  if (estimate.downloadBytes !== undefined && estimate.remainingBytes !== undefined) {
    progress.bytesTotal = estimate.downloadBytes
    progress.bytesDone = estimate.downloadBytes - estimate.remainingBytes
  }
  return progress
}

function completedProgress(current: EnvironmentBuildProgress): EnvironmentBuildProgress {
  return current.bytesTotal !== undefined
    ? {
        packagesDone: current.packages,
        packages: current.packages,
        bytesDone: current.bytesTotal,
        bytesTotal: current.bytesTotal
      }
    : {
        packagesDone: current.packages,
        packages: current.packages
      }
}

function sameProgress(left: EnvironmentBuildProgress, right: EnvironmentBuildProgress): boolean {
  return (
    left.packagesDone === right.packagesDone &&
    left.packages === right.packages &&
    left.bytesDone === right.bytesDone &&
    left.bytesTotal === right.bytesTotal
  )
}

export function createEnvironmentBuilds({
  root,
  build = buildEnvironment,
  onChange
}: {
  root: string
  build?: typeof buildEnvironment
  onChange?: (build: EnvironmentBuild) => void
}): EnvironmentBuilds {
  const records = new Map<string, ActiveBuild>()
  const order: string[] = []

  function publish(active: ActiveBuild): void {
    onChange?.(cloneBuild(active.record))
  }

  function markPackagesComplete(active: ActiveBuild): boolean {
    const completed = completedProgress(active.record.progress)
    if (sameProgress(active.record.progress, completed)) return false
    active.record.progress = completed
    return true
  }

  function stopSampling(active: ActiveBuild): void {
    if (!active.timer) return
    clearInterval(active.timer)
    active.timer = undefined
  }

  function startSampling(active: ActiveBuild, lockText: string): void {
    if (active.timer) return
    if (!active.sampleProgress) {
      try {
        active.sampleProgress = createBuildProgressSampler(
          root,
          active.record.envId,
          lockText,
          active.record.progress
        )
      } catch {
        return
      }
    }
    const sample = active.sampleProgress
    const timer = setInterval(() => {
      if (active.record.state !== 'building' || active.record.phase !== 'create') {
        stopSampling(active)
        return
      }
      let progress: EnvironmentBuildProgress
      try {
        progress = sample()
      } catch {
        // The cache can change under a running build; skip this sample rather than
        // throwing from a timer in the main process.
        return
      }
      if (sameProgress(active.record.progress, progress)) return
      active.record.progress = progress
      publish(active)
    }, SAMPLE_MS)
    timer.unref()
    active.timer = timer
  }

  function remember(envId: string): void {
    const index = order.indexOf(envId)
    if (index !== -1) order.splice(index, 1)
    order.unshift(envId)
    let finished = 0
    for (let cursor = 0; cursor < order.length;) {
      const id = order[cursor]
      const active = id === undefined ? undefined : records.get(id)
      if (!id || !active) {
        order.splice(cursor, 1)
        continue
      }
      if (active.record.state === 'building') {
        cursor += 1
        continue
      }
      finished += 1
      if (finished <= FINISHED_LIMIT) {
        cursor += 1
        continue
      }
      stopSampling(active)
      records.delete(id)
      order.splice(cursor, 1)
    }
  }

  function finish(
    active: ActiveBuild,
    state: 'ready' | 'failed' | 'cancelled',
    error?: unknown
  ): void {
    if (active.record.state !== 'building') return
    stopSampling(active)
    active.record.state = state
    active.record.finishedAt = new Date().toISOString()
    if (state === 'ready') {
      active.record.phase = 'done'
      markPackagesComplete(active)
      if (!active.record.message) active.record.message = `${active.record.envId} is ready`
    } else {
      const message = error ? errorMessage(error) : state
      active.record.error = message
      if (state === 'cancelled') {
        active.record.phase = 'cancelled'
        active.record.message = message
      } else if (active.record.phase !== 'failed') {
        active.record.phase = 'failed'
        active.record.message = message
      }
    }
    active.record.entries = appendBuildEntry(
      active.record.entries,
      {
        at: active.record.finishedAt,
        phase: active.record.phase,
        message: active.record.message || state,
        status: state === 'ready' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'failed'
      },
      state === 'cancelled' ? 'cancelled' : 'completed'
    )
    remember(active.record.envId)
    publish(active)
  }

  function applyProgress(
    active: ActiveBuild,
    descriptor: EnvironmentDescriptor,
    event: { phase: string; message: string }
  ): void {
    if (active.record.state !== 'building') return
    let changed = active.record.phase !== event.phase || active.record.message !== event.message
    active.record.phase = event.phase
    active.record.message = event.message
    if (changed) {
      active.record.entries = appendBuildEntry(active.record.entries, {
        at: new Date().toISOString(),
        phase: event.phase,
        message: event.message,
        status: 'running'
      })
    }
    if (event.phase === 'create' && descriptor.runtime !== 'wsl2') {
      startSampling(active, descriptor.lockText)
    } else {
      stopSampling(active)
      if (POST_CREATE_PHASES.has(event.phase) && markPackagesComplete(active)) {
        changed = true
      }
    }
    if (changed) publish(active)
  }

  async function execute(
    active: ActiveBuild,
    descriptor: EnvironmentDescriptor
  ): Promise<EnvHandle> {
    await Promise.resolve()
    try {
      const handle = await build(root, descriptor, {
        signal: active.controller.signal,
        onProgress: (event) => applyProgress(active, descriptor, event)
      })
      if (active.record.state === 'cancelled') {
        throw new Error(active.record.error ?? 'environment build cancelled')
      }
      finish(active, 'ready')
      return handle
    } catch (error) {
      if (active.record.state === 'building') {
        finish(active, active.controller.signal.aborted ? 'cancelled' : 'failed', error)
      }
      throw error instanceof Error ? error : new Error(errorMessage(error))
    }
  }

  return {
    start(descriptor, options) {
      const envId = computeEnvId({
        scope: descriptor.scope,
        owner: descriptor.owner,
        name: descriptor.spec.name,
        platform: descriptor.platform,
        lockText: descriptor.lockText,
        sourcePackages: descriptor.spec.sourcePackages,
        installation: descriptor.spec.installation
      })
      const existing = records.get(envId)
      if (existing?.record.state === 'building') return existing.promise

      const estimate = tryEstimateBuild(root, descriptor.lockText, descriptor.runtime)
      const startedAt = new Date().toISOString()
      const record: EnvironmentBuild = {
        envId,
        ref: options.ref,
        state: 'building',
        phase: 'check',
        message: 'preparing',
        startedAt,
        estimate,
        progress: progressFrom(estimate),
        entries: [{ at: startedAt, phase: 'check', message: 'preparing', status: 'running' }]
      }
      const placeholder = Promise.reject(new Error('environment build was not started'))
      void placeholder.catch(() => undefined)
      const active: ActiveBuild = {
        controller: new AbortController(),
        record,
        promise: placeholder
      }
      active.promise = execute(active, descriptor)
      records.set(envId, active)
      remember(envId)
      publish(active)
      return active.promise
    },

    list() {
      return order.flatMap((id) => {
        const active = records.get(id)
        return active ? [cloneBuild(active.record)] : []
      })
    },

    cancel(envId) {
      const active = records.get(envId)
      if (!active || active.record.state !== 'building') return
      active.controller.abort()
      finish(active, 'cancelled', new Error('environment build cancelled'))
    }
  }
}
