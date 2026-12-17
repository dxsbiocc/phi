import { useSyncExternalStore } from 'react'

import type {
  SshHostAvailabilityRecord,
  SshHostAvailabilityStatus
} from '../../../../../shared/sshHostAvailability'
import type { OpenSshHost, RemoteHostProfile } from '../../../types'
import {
  createRemoteHostDoctorUiController,
  remoteHostDoctorTarget,
  sshHostAvailabilityFromDoctor,
  type RemoteDoctorRequest,
  type RemoteDoctorUiState
} from './remoteDoctorUi'
import { remoteHostProbeTargets } from './remoteHostRows'

export interface RemoteHostProbeApi {
  listRemoteHosts: () => Promise<RemoteHostProfile[]>
  listOpenSshHosts: () => Promise<OpenSshHost[]>
  listSshHostAvailability: () => Promise<SshHostAvailabilityRecord[]>
  saveSshHostAvailability: (
    input: SshHostAvailabilityRecord
  ) => Promise<SshHostAvailabilityRecord[]>
  remoteDoctor: RemoteDoctorRequest
}

export interface RemoteHostProbeSnapshot {
  hostDoctorStates: Record<string, RemoteDoctorUiState>
  savedAvailability: Record<string, SshHostAvailabilityStatus>
}

export interface RemoteHostProbeStore {
  getSnapshot(): RemoteHostProbeSnapshot
  subscribe(listener: () => void): () => void
  hydrateAvailability(records: SshHostAvailabilityRecord[]): void
  recordAvailability(
    hostId: string,
    status: SshHostAvailabilityStatus,
    options?: { persist?: boolean; checkedAt?: string }
  ): void
  ensureSilentProbe(hosts: RemoteHostProfile[], openSshHosts: OpenSshHost[]): void
  startSilentBackgroundProbe(): Promise<void>
  probeHost(host: Pick<RemoteHostProfile, 'id' | 'hostAlias'>): Promise<void>
  probeAllHosts(hosts: RemoteHostProfile[], openSshHosts: OpenSshHost[]): void
  invalidateHost(hostId: string): void
  invalidateAll(): void
  dispose(): void
}

function defaultRemoteHostProbeApi(): RemoteHostProbeApi | null {
  if (typeof window === 'undefined' || !window.api) return null
  return {
    listRemoteHosts: () => window.api.listRemoteHosts(),
    listOpenSshHosts: () => window.api.listOpenSshHosts(),
    listSshHostAvailability: () => window.api.listSshHostAvailability(),
    saveSshHostAvailability: (input) => window.api.saveSshHostAvailability(input),
    remoteDoctor: (hostProfileId, remotePath, options) =>
      window.api.remoteDoctor(hostProfileId, remotePath, options)
  }
}

/**
 * App-level store for silent background SSH host probing and cached availability.
 * Mirrors local `useEnvironmentSettings`: probes silently in the background without
 * startup popups or error toasts, exposes live checking state and cached results in
 * Settings → Remote, and avoids redundant re-probes when Settings opens or closes.
 */
export function createRemoteHostProbeStore(
  resolveApi: () => RemoteHostProbeApi | null = defaultRemoteHostProbeApi
): RemoteHostProbeStore {
  let snapshot: RemoteHostProbeSnapshot = {
    hostDoctorStates: {},
    savedAvailability: {}
  }
  const listeners = new Set<() => void>()
  let startupProbePromise: Promise<void> | null = null
  let storeGeneration = 0
  const invalidatedHosts = new Set<string>()

  const emit = (): void => {
    for (const listener of listeners) listener()
  }

  const updateSnapshot = (next: RemoteHostProbeSnapshot): void => {
    snapshot = next
    emit()
  }

  const persistAvailability = (
    hostId: string,
    status: SshHostAvailabilityStatus,
    checkedAt: string
  ): void => {
    const api = resolveApi()
    if (!api || typeof api.saveSshHostAvailability !== 'function') return
    void api.saveSshHostAvailability({ hostId, status, checkedAt }).catch(() => undefined)
  }

  const doctorController = createRemoteHostDoctorUiController(
    (hostProfileId, remotePath, options) => {
      const api = resolveApi()
      if (!api || typeof api.remoteDoctor !== 'function') {
        return Promise.reject(new Error('Remote host doctor API unavailable'))
      }
      return api.remoteDoctor(hostProfileId, remotePath, options)
    },
    (hostId, state) => {
      invalidatedHosts.delete(hostId)
      const nextDoctorStates = { ...snapshot.hostDoctorStates }
      if (state.phase === 'idle') delete nextDoctorStates[hostId]
      else nextDoctorStates[hostId] = state

      const status = sshHostAvailabilityFromDoctor(state)
      const nextAvailability = status
        ? { ...snapshot.savedAvailability, [hostId]: status }
        : snapshot.savedAvailability

      updateSnapshot({
        hostDoctorStates: nextDoctorStates,
        savedAvailability: nextAvailability
      })

      if (status) {
        const checkedAt = state.phase === 'done' ? state.report.checkedAt : new Date().toISOString()
        persistAvailability(hostId, status, checkedAt)
      }
    }
  )

  const hydrateAvailability = (records: SshHostAvailabilityRecord[]): void => {
    if (records.length === 0) return
    let changed = false
    const nextAvailability = { ...snapshot.savedAvailability }
    for (const record of records) {
      if (invalidatedHosts.has(record.hostId)) continue
      if (record.hostId in nextAvailability) continue
      if (snapshot.hostDoctorStates[record.hostId]) continue
      nextAvailability[record.hostId] = record.status
      changed = true
    }
    if (changed) {
      updateSnapshot({ ...snapshot, savedAvailability: nextAvailability })
    }
  }

  const recordAvailability = (
    hostId: string,
    status: SshHostAvailabilityStatus,
    options?: { persist?: boolean; checkedAt?: string }
  ): void => {
    invalidatedHosts.delete(hostId)
    if (snapshot.savedAvailability[hostId] !== status) {
      updateSnapshot({
        ...snapshot,
        savedAvailability: { ...snapshot.savedAvailability, [hostId]: status }
      })
    }
    if (options?.persist) {
      persistAvailability(hostId, status, options.checkedAt ?? new Date().toISOString())
    }
  }

  const ensureSilentProbe = (hosts: RemoteHostProfile[], openSshHosts: OpenSshHost[]): void => {
    for (const target of remoteHostProbeTargets(hosts, openSshHosts)) {
      const hostId = target.hostProfileId
      const currentState = snapshot.hostDoctorStates[hostId]
      if (currentState && currentState.phase !== 'idle') continue
      if (snapshot.savedAvailability[hostId]) continue
      void doctorController.check(target)
    }
  }

  const startSilentBackgroundProbe = (): Promise<void> => {
    if (startupProbePromise) return startupProbePromise
    const api = resolveApi()
    if (
      !api ||
      typeof api.listRemoteHosts !== 'function' ||
      typeof api.listOpenSshHosts !== 'function' ||
      typeof api.listSshHostAvailability !== 'function'
    ) {
      return Promise.resolve()
    }
    const generation = storeGeneration
    startupProbePromise = Promise.allSettled([
      api.listRemoteHosts(),
      api.listOpenSshHosts(),
      api.listSshHostAvailability()
    ])
      .then(([profiles, discovered, saved]) => {
        if (generation !== storeGeneration) return
        if (
          profiles.status === 'rejected' &&
          discovered.status === 'rejected' &&
          saved.status === 'rejected'
        ) {
          startupProbePromise = null
          return
        }
        if (saved.status === 'fulfilled') hydrateAvailability(saved.value)
        const nextHosts = profiles.status === 'fulfilled' ? profiles.value : []
        const nextDiscovered = discovered.status === 'fulfilled' ? discovered.value : []
        if (profiles.status === 'fulfilled' || discovered.status === 'fulfilled') {
          ensureSilentProbe(nextHosts, nextDiscovered)
        }
      })
      .catch(() => {
        if (generation === storeGeneration) startupProbePromise = null
        // Silent background detection never interrupts startup with a toast.
      })
    return startupProbePromise
  }

  const probeHost = (host: Pick<RemoteHostProfile, 'id' | 'hostAlias'>): Promise<void> => {
    invalidatedHosts.delete(host.id)
    return doctorController.check(remoteHostDoctorTarget(host.id, host.hostAlias))
  }

  const probeAllHosts = (hosts: RemoteHostProfile[], openSshHosts: OpenSshHost[]): void => {
    invalidatedHosts.clear()
    doctorController.invalidate()
    updateSnapshot({ ...snapshot, hostDoctorStates: {} })
    for (const target of remoteHostProbeTargets(hosts, openSshHosts)) {
      void doctorController.check(target)
    }
  }

  const invalidateHost = (hostId: string): void => {
    invalidatedHosts.add(hostId)
    doctorController.invalidate(hostId)
    const nextDoctorStates = { ...snapshot.hostDoctorStates }
    const nextAvailability = { ...snapshot.savedAvailability }
    const hadDoctor = hostId in nextDoctorStates
    const hadSaved = hostId in nextAvailability
    delete nextDoctorStates[hostId]
    delete nextAvailability[hostId]
    if (hadDoctor || hadSaved) {
      updateSnapshot({
        hostDoctorStates: nextDoctorStates,
        savedAvailability: nextAvailability
      })
    }
  }

  const invalidateAll = (): void => {
    storeGeneration += 1
    startupProbePromise = null
    invalidatedHosts.clear()
    doctorController.invalidate()
    updateSnapshot({ ...snapshot, hostDoctorStates: {} })
  }

  const dispose = (): void => {
    storeGeneration += 1
    doctorController.dispose()
    startupProbePromise = null
    invalidatedHosts.clear()
    listeners.clear()
    snapshot = { hostDoctorStates: {}, savedAvailability: {} }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    hydrateAvailability,
    recordAvailability,
    ensureSilentProbe,
    startSilentBackgroundProbe,
    probeHost,
    probeAllHosts,
    invalidateHost,
    invalidateAll,
    dispose
  }
}

export const remoteHostProbeStore = createRemoteHostProbeStore()

export function useRemoteHostProbeSnapshot(): RemoteHostProbeSnapshot {
  return useSyncExternalStore(
    remoteHostProbeStore.subscribe,
    remoteHostProbeStore.getSnapshot,
    remoteHostProbeStore.getSnapshot
  )
}
