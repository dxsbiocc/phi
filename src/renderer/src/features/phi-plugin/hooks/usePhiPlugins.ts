import { pluginCopy } from '../lib/pluginCopy'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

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
import type { PluginInstallJob } from '../../../../../shared/pluginInstallJobTypes'
import { formatUserFacingError } from '../../../lib/userFacingError'
import {
  refreshBackgroundJobs,
  useActivePluginInstalls
} from '../../jobs/hooks/useBackgroundJobsData'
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
  busyPluginIds: ReadonlySet<string>
  error: string | null
  notice: string | null
  errorForPlugin: (pluginId: string | null) => string | null
  noticeForPlugin: (pluginId: string | null) => string | null
  refresh: () => Promise<void>
  refreshForNavigation: () => Promise<void>
  installFromDirectory: (path: string, description: string, pluginId?: string) => Promise<boolean>
  setEnabled: (plugin: PhiPluginDisplayItem, enabled: boolean) => Promise<boolean>
  uninstall: (plugin: PhiPluginDisplayItem) => Promise<boolean>
  showError: (message: string) => void
  clearError: (pluginId?: string | null) => void
  clearNotice: (pluginId?: string | null) => void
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
const EMPTY_FEEDBACK_BY_ID: Readonly<Record<string, string>> = {}

function withoutFeedbackKey(
  record: Readonly<Record<string, string>>,
  key: string
): Readonly<Record<string, string>> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

function mergeBusySets(
  local: ReadonlySet<string>,
  active: ReadonlyMap<string, PluginInstallJob> | undefined
): ReadonlySet<string> {
  if (!active || active.size === 0) return local
  if (local.size === 0) return new Set(active.keys())
  const merged = new Set(local)
  for (const id of active.keys()) merged.add(id)
  return merged
}

export function usePhiPlugins(): PhiPluginsState {
  const [plugins, setPlugins] = useState<PhiPluginDisplayItem[]>([])
  const [loading, setLoading] = useState(true)
  const [localBusyIds, setLocalBusyIds] = useState<ReadonlySet<string>>(EMPTY_BUSY_PLUGIN_IDS)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [pluginErrors, setPluginErrors] = useState(EMPTY_FEEDBACK_BY_ID)
  const [pluginNotices, setPluginNotices] = useState(EMPTY_FEEDBACK_BY_ID)
  const activeInstalls = useActivePluginInstalls()
  const busyPluginIds = useMemo(
    () => mergeBusySets(localBusyIds, activeInstalls),
    [activeInstalls, localBusyIds]
  )
  const requestRef = useRef(0)
  const readRef = useRef<{ request: number; promise: Promise<void> } | null>(null)
  const inFlightMutationIdsRef = useRef<Set<string>>(new Set())

  const load = useCallback((clearFeedback: boolean, force = false): Promise<void> => {
    setLoading(true)
    if (clearFeedback) {
      setError(null)
      setNotice(null)
      setPluginErrors(EMPTY_FEEDBACK_BY_ID)
      setPluginNotices(EMPTY_FEEDBACK_BY_ID)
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
            if (installed.length === 0 || (environments.length === 0 && builds.length === 0)) return
            setPlugins(withEnvironmentStatuses(installed, environments, packages, builds))
          })
          .catch((cause) => {
            if (request === requestRef.current)
              setError(pluginCopy.loadFailed(formatUserFacingError(cause)))
          })
      } catch (cause) {
        if (request !== requestRef.current) return
        setError(pluginCopy.loadFailed(formatUserFacingError(cause)))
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
    if (typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(() => void load(false), { timeout: 600 })
      return () => {
        window.cancelIdleCallback(handle)
        requestRef.current += 1
        readRef.current = null
      }
    }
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

  const runMutation = useCallback(
    async ({
      busyId,
      publishGlobal = false,
      action,
      failurePrefix,
      successMessage
    }: {
      busyId: string
      publishGlobal?: boolean
      action: () => Promise<PhiPluginMutationResult>
      failurePrefix: string
      successMessage: string
    }): Promise<boolean> => {
      if (inFlightMutationIdsRef.current.has(busyId)) return false
      inFlightMutationIdsRef.current.add(busyId)
      setLocalBusyIds(new Set(inFlightMutationIdsRef.current))
      setPluginErrors((prev) => withoutFeedbackKey(prev, busyId))
      setPluginNotices((prev) => withoutFeedbackKey(prev, busyId))
      if (publishGlobal) {
        setError(null)
        setNotice(null)
      }
      let succeeded = false
      try {
        const result = await action()
        if (!result.ok) {
          const message = `${failurePrefix}: ${formatPhiPluginProblems(result.problems)}`
          setPluginErrors((prev) => ({ ...prev, [busyId]: message }))
          if (publishGlobal) setError(message)
        } else {
          succeeded = true
          const warning = result.problems.length
            ? `\n${formatPhiPluginProblems(result.problems)}`
            : ''
          const message = `${successMessage}${warning}`
          setPluginNotices((prev) => ({ ...prev, [busyId]: message }))
          if (publishGlobal) setNotice(message)
        }
      } catch (cause) {
        const message = `${failurePrefix}: ${formatUserFacingError(cause)}`
        setPluginErrors((prev) => ({ ...prev, [busyId]: message }))
        if (publishGlobal) setError(message)
      } finally {
        await load(false, true)
        inFlightMutationIdsRef.current.delete(busyId)
        setLocalBusyIds(
          inFlightMutationIdsRef.current.size > 0
            ? new Set(inFlightMutationIdsRef.current)
            : EMPTY_BUSY_PLUGIN_IDS
        )
      }
      return succeeded
    },
    [load]
  )

  const installFromDirectory = useCallback(
    (path: string, description: string, pluginId?: string) =>
      runMutation({
        busyId: pluginId?.trim() || '__install__',
        publishGlobal: true,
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

  const errorForPlugin = useCallback(
    (pluginId: string | null): string | null =>
      (pluginId ? pluginErrors[pluginId] : undefined) ?? error,
    [error, pluginErrors]
  )

  const noticeForPlugin = useCallback(
    (pluginId: string | null): string | null =>
      (pluginId ? pluginNotices[pluginId] : undefined) ?? notice,
    [notice, pluginNotices]
  )

  const clearError = useCallback((pluginId?: string | null): void => {
    if (pluginId) setPluginErrors((prev) => withoutFeedbackKey(prev, pluginId))
    setError(null)
  }, [])

  const clearNotice = useCallback((pluginId?: string | null): void => {
    if (pluginId) setPluginNotices((prev) => withoutFeedbackKey(prev, pluginId))
    setNotice(null)
  }, [])

  return {
    plugins,
    loading,
    busyPluginIds,
    error,
    notice,
    errorForPlugin,
    noticeForPlugin,
    refresh,
    refreshForNavigation,
    installFromDirectory,
    setEnabled,
    uninstall,
    showError,
    clearError,
    clearNotice
  }
}
