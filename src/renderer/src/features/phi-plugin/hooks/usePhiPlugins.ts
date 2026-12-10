import { pluginCopy } from '../lib/pluginCopy'
import { useCallback, useEffect, useRef, useState } from 'react'

import type {
  EnvironmentBuild,
  EnvironmentBuildEstimate
} from '../../../../../shared/environmentBuildTypes'
import type {
  ManagedEnvironmentEntry,
  ManagedEnvironmentState
} from '../../../../../shared/environmentTypes'
import type { InstalledPackageView, PackageTrust } from '../../../../../shared/packageManagerTypes'
import type {
  PhiPluginListItem,
  PhiPluginMutationResult,
  PhiPluginUsedEnvironment
} from '../../../../../shared/phiPluginTypes'
import type { PhiPluginDependencyManifest } from '../../../../../shared/phiPluginDetailTypes'
import { errorMessage } from '../../../../../shared/errorCodes'
import { refreshBackgroundJobs } from '../../jobs/hooks/useBackgroundJobsData'
import { formatPhiPluginProblems, phiPluginDisplayTitle } from '../lib/phiPlugins'

type PhiPluginWithComponents = PhiPluginListItem

export type PhiPluginEnvironmentStatus = {
  name: string
  ref: string
  description?: string
  scope: PhiPluginUsedEnvironment['scope']
  skillNames: string[]
  agentNames: string[]
  channels?: string[]
  sharedNote?: string
  dependencyManifest?: PhiPluginDependencyManifest
  warnings: string[]
  envId?: string
  state?: ManagedEnvironmentState
  estimate?: EnvironmentBuildEstimate
  build?: EnvironmentBuild
  error?: string
}

export type PhiPluginDisplayItem = PhiPluginWithComponents & {
  distribution: 'bundled' | 'registry' | 'local'
  trust: PackageTrust
  environmentStatuses: PhiPluginEnvironmentStatus[]
}

export type PhiPluginsState = {
  plugins: PhiPluginDisplayItem[]
  loading: boolean
  busyPluginId: string | null
  busyPluginIds: ReadonlySet<string>
  error: string | null
  notice: string | null
  refresh: () => Promise<void>
  refreshForNavigation: () => Promise<void>
  installFromDirectory: (path: string, description: string, pluginId?: string) => Promise<boolean>
  setEnabled: (plugin: PhiPluginDisplayItem, enabled: boolean) => Promise<boolean>
  uninstall: (plugin: PhiPluginDisplayItem) => Promise<boolean>
  showError: (message: string) => void
  clearError: () => void
  clearNotice: () => void
}

function ownsPluginEnvironment(environment: ManagedEnvironmentEntry, pluginId: string): boolean {
  return (
    environment.pluginId === pluginId ||
    environment.consumers.some(
      (consumer) => consumer.kind === 'plugin' && consumer.name === pluginId
    )
  )
}

function managedEntryForUsage(
  usage: PhiPluginUsedEnvironment,
  pluginId: string,
  environments: readonly ManagedEnvironmentEntry[]
): ManagedEnvironmentEntry | undefined {
  const candidates = environments.filter((environment) => environment.ref === usage.ref)
  if (usage.scope === 'builtin') {
    return candidates.find((entry) => entry.source === 'official')
  }
  if (usage.scope === 'project') {
    return candidates.find((entry) => entry.source === 'project')
  }
  if (usage.scope === 'private') {
    return candidates.find(
      (entry) => entry.source === 'plugin' && ownsPluginEnvironment(entry, pluginId)
    )
  }
  return undefined
}

function environmentUsagesForPlugin(
  plugin: PhiPluginWithComponents,
  environments: readonly ManagedEnvironmentEntry[]
): PhiPluginUsedEnvironment[] {
  const usages = [...(plugin.usedEnvironments ?? [])]
  for (const declaration of plugin.environments ?? []) {
    if (usages.some((usage) => usage.ref === declaration.ref)) continue
    usages.push({ ...declaration, scope: 'private', skillNames: [], agentNames: [] })
  }
  if (plugin.usedEnvironments !== undefined) return usages
  for (const entry of environments) {
    if (entry.source !== 'plugin' || !ownsPluginEnvironment(entry, plugin.id)) continue
    if (usages.some((usage) => usage.ref === entry.ref)) continue
    usages.push({
      ref: entry.ref,
      name: entry.label?.trim() || entry.ref.replace(/^plugin:/, ''),
      scope: 'private',
      skillNames: [],
      agentNames: []
    })
  }
  return usages
}

function environmentStatus(
  usage: PhiPluginUsedEnvironment,
  pluginId: string,
  environments: readonly ManagedEnvironmentEntry[],
  builds: readonly EnvironmentBuild[]
): PhiPluginEnvironmentStatus {
  const managed = managedEntryForUsage(usage, pluginId, environments)
  const build = builds.find((candidate) => candidate.envId === managed?.envId)
  return {
    name: managed?.label?.trim() || usage.name,
    ref: usage.ref,
    ...(managed?.description?.trim() || usage.description
      ? { description: managed?.description?.trim() || usage.description }
      : {}),
    scope: usage.scope,
    skillNames: usage.skillNames,
    agentNames: usage.agentNames,
    channels: usage.channels ?? [],
    ...(usage.sharedNote ? { sharedNote: usage.sharedNote } : {}),
    ...(usage.dependencyManifest ? { dependencyManifest: usage.dependencyManifest } : {}),
    warnings: usage.warnings ?? [],
    ...(managed?.envId ? { envId: managed.envId } : {}),
    ...(managed?.state ? { state: managed.state } : {}),
    ...(managed?.estimate || build?.estimate
      ? { estimate: managed?.estimate ?? build?.estimate }
      : {}),
    ...(build ? { build } : {}),
    ...(managed?.error ? { error: managed.error } : {})
  }
}

export function managedEnvironmentsForPlugin(
  plugin: PhiPluginWithComponents,
  environments: readonly ManagedEnvironmentEntry[],
  builds: readonly EnvironmentBuild[]
): PhiPluginEnvironmentStatus[] {
  return environmentUsagesForPlugin(plugin, environments).map((usage) =>
    environmentStatus(usage, plugin.id, environments, builds)
  )
}

function withEnvironmentStatuses(
  plugins: readonly PhiPluginListItem[],
  environments: readonly ManagedEnvironmentEntry[],
  packages: readonly InstalledPackageView[],
  builds: readonly EnvironmentBuild[]
): PhiPluginDisplayItem[] {
  const registryPlugins = new Map(
    packages.filter((item) => item.type === 'plugin').map((item) => [item.id, item])
  )
  return plugins.map((plugin) => {
    const enriched = plugin as PhiPluginWithComponents
    const installedPackage = registryPlugins.get(plugin.id)
    return {
      ...enriched,
      title: phiPluginDisplayTitle(plugin),
      distribution:
        plugin.source === 'bundled' ? 'bundled' : installedPackage ? 'registry' : 'local',
      trust: plugin.source === 'bundled' ? 'builtin' : (installedPackage?.trust ?? 'imported'),
      environmentStatuses: managedEnvironmentsForPlugin(enriched, environments, builds)
    }
  })
}

export function applyEnvironmentBuildToPlugins(
  plugins: readonly PhiPluginDisplayItem[],
  build: EnvironmentBuild
): PhiPluginDisplayItem[] {
  const state: ManagedEnvironmentState = build.state === 'cancelled' ? 'failed' : build.state
  return plugins.map((plugin) => {
    let changed = false
    const environmentStatuses = plugin.environmentStatuses.map((environment) => {
      if (environment.envId !== build.envId) return environment
      changed = true
      const next: PhiPluginEnvironmentStatus = {
        ...environment,
        state,
        estimate: build.estimate,
        build
      }
      if (state === 'failed') next.error = build.error ?? build.message
      else delete next.error
      return next
    })
    return changed ? { ...plugin, environmentStatuses } : plugin
  })
}

const EMPTY_BUSY_PLUGIN_IDS: ReadonlySet<string> = new Set()

export function usePhiPlugins(): PhiPluginsState {
  const [plugins, setPlugins] = useState<PhiPluginDisplayItem[]>([])
  const [loading, setLoading] = useState(true)
  const [busyPluginIds, setBusyPluginIds] = useState<ReadonlySet<string>>(EMPTY_BUSY_PLUGIN_IDS)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const requestRef = useRef(0)
  const readRef = useRef<{ request: number; promise: Promise<void> } | null>(null)
  const busyCountsRef = useRef<Map<string, number>>(new Map())
  const inFlightMutationIdsRef = useRef<Set<string>>(new Set())

  const load = useCallback((clearFeedback: boolean, force = false): Promise<void> => {
    setLoading(true)
    if (clearFeedback) {
      setError(null)
      setNotice(null)
    }
    if (!force && readRef.current) return readRef.current.promise
    const request = ++requestRef.current
    const promise = Promise.resolve().then(async () => {
      try {
        const installedMetadata = Promise.all([
          window.api.listPhiPlugins(),
          window.api.listInstalledPackages().catch((): InstalledPackageView[] => [])
        ])
        const environmentMetadata = Promise.all([
          window.api.listManagedEnvironments().catch((): ManagedEnvironmentEntry[] => []),
          typeof window.api.listEnvironmentBuilds === 'function'
            ? window.api.listEnvironmentBuilds().catch((): EnvironmentBuild[] => [])
            : Promise.resolve([] as EnvironmentBuild[])
        ])
        const [installed, packages] = await installedMetadata
        if (request !== requestRef.current) return
        // Installed names and trust do not depend on the agent runtime's environment scan.
        // Until it returns, environment state stays unknown and build actions remain hidden.
        setPlugins(withEnvironmentStatuses(installed, [], packages, []))
        setLoading(false)
        void environmentMetadata
          .then(([environments, builds]) => {
            if (request !== requestRef.current) return
            setPlugins(withEnvironmentStatuses(installed, environments, packages, builds))
          })
          .catch((cause) => {
            if (request === requestRef.current) setError(pluginCopy.loadFailed(errorMessage(cause)))
          })
      } catch (cause) {
        if (request !== requestRef.current) return
        setError(pluginCopy.loadFailed(errorMessage(cause)))
      } finally {
        if (readRef.current?.request === request) readRef.current = null
        if (request === requestRef.current) setLoading(false)
      }
    })
    readRef.current = { request, promise }
    return promise
  }, [])

  const refresh = useCallback(() => load(true, true), [load])
  const refreshForNavigation = useCallback(() => load(true), [load])

  useEffect(() => {
    const timer = window.setTimeout(() => void load(false), 0)
    return () => {
      window.clearTimeout(timer)
      requestRef.current += 1
      readRef.current = null
    }
  }, [load])

  useEffect(() => {
    if (typeof window.api.onEnvironmentBuildsChanged !== 'function') return undefined
    return window.api.onEnvironmentBuildsChanged((build) => {
      setPlugins((current) => applyEnvironmentBuildToPlugins(current, build))
    })
  }, [])

  useEffect(() => {
    if (typeof window.api.onPackageResourcesChanged !== 'function') return undefined
    return window.api.onPackageResourcesChanged(() => {
      void load(false, true)
    })
  }, [load])

  const beginBusy = useCallback((id: string): void => {
    const nextCount = (busyCountsRef.current.get(id) ?? 0) + 1
    busyCountsRef.current.set(id, nextCount)
    setBusyPluginIds(new Set(busyCountsRef.current.keys()))
  }, [])

  const endBusy = useCallback((id: string): void => {
    const current = busyCountsRef.current.get(id) ?? 0
    if (current <= 1) busyCountsRef.current.delete(id)
    else busyCountsRef.current.set(id, current - 1)
    setBusyPluginIds(new Set(busyCountsRef.current.keys()))
  }, [])

  const runMutation = useCallback(
    async ({
      busyId,
      action,
      failurePrefix,
      successMessage
    }: {
      busyId: string
      action: () => Promise<PhiPluginMutationResult>
      failurePrefix: string
      successMessage: string
    }): Promise<boolean> => {
      if (inFlightMutationIdsRef.current.has(busyId)) return false
      inFlightMutationIdsRef.current.add(busyId)
      beginBusy(busyId)
      setError(null)
      setNotice(null)
      let succeeded = false
      try {
        const result = await action()
        if (!result.ok) {
          setError(`${failurePrefix}: ${formatPhiPluginProblems(result.problems)}`)
        } else {
          succeeded = true
          const warning = result.problems.length
            ? `\n${formatPhiPluginProblems(result.problems)}`
            : ''
          setNotice(`${successMessage}${warning}`)
        }
      } catch (cause) {
        setError(`${failurePrefix}: ${errorMessage(cause)}`)
      } finally {
        await load(false, true)
        inFlightMutationIdsRef.current.delete(busyId)
        endBusy(busyId)
      }
      return succeeded
    },
    [beginBusy, endBusy, load]
  )

  const installFromDirectory = useCallback(
    (path: string, description: string, pluginId?: string) =>
      runMutation({
        busyId: pluginId?.trim() || '__install__',
        action: () => window.api.installPhiPluginFromDirectory(path),
        failurePrefix: pluginCopy.installFailed,
        successMessage: pluginCopy.actionCompleted(description)
      }),
    [runMutation]
  )

  const setEnabled = useCallback(
    (plugin: PhiPluginDisplayItem, enabled: boolean) =>
      runMutation({
        busyId: plugin.id,
        action: () => window.api.setPhiPluginEnabled(plugin.id, enabled),
        failurePrefix: enabled ? pluginCopy.enableFailed : pluginCopy.disableFailed,
        successMessage: pluginCopy.enableCompleted(plugin.title, enabled)
      }),
    [runMutation]
  )

  const uninstall = useCallback(
    (plugin: PhiPluginDisplayItem) =>
      runMutation({
        busyId: plugin.id,
        action: async () => {
          const timer = window.setTimeout(() => {
            void refreshBackgroundJobs().catch(() => undefined)
          }, 0)
          try {
            return await window.api.uninstallPhiPlugin(plugin.id)
          } finally {
            window.clearTimeout(timer)
            void refreshBackgroundJobs().catch(() => undefined)
          }
        },
        failurePrefix: pluginCopy.uninstallFailed,
        successMessage: pluginCopy.uninstallCompleted(plugin.title)
      }),
    [runMutation]
  )

  const showError = useCallback((message: string): void => {
    setNotice(null)
    setError(message)
  }, [])

  const busyPluginId = [...busyPluginIds][0] ?? null

  return {
    plugins,
    loading,
    busyPluginId,
    busyPluginIds,
    error,
    notice,
    refresh,
    refreshForNavigation,
    installFromDirectory,
    setEnabled,
    uninstall,
    showError,
    clearError: () => setError(null),
    clearNotice: () => setNotice(null)
  }
}
