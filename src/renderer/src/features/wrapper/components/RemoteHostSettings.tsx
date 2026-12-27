import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Box, Stack, Typography } from '@mui/material'
import { useUiLanguage } from '../../../lib/i18n'
import { showAppSnackbar } from '../../../lib/appSnackbar'
import { clearRemoteReadyHostsCache } from '../../../lib/remoteEnvironmentCache'
import { localizeRemoteSetupMessage, remoteSetupCopy } from '../lib/remoteSetupCopy'

import type { OpenSshHost, RemoteHostProfile } from '../../../types'
import type { SnackbarSeverity } from '../../../components/AppSnackbarCard'
import type {
  RemoteEnvironmentSettingInput,
  RemoteToolDiscoveryResult
} from '../../../../../shared/remoteEnvironmentTypes'
import type { HostResourceStoreConfig } from '../../../../../shared/sharedReferenceTypes'
import { formatUserFacingError } from '../../../lib/userFacingError'
import type {
  SshBootstrapFinalResult,
  SshBootstrapTarget
} from '../../../../../shared/sshBootstrapTypes'
import { remoteHostProbeStore, useRemoteHostProbeSnapshot } from '../lib/remoteHostProbeStore'
import { RemoteHostProfilesPanel, type RemoteHostDraft } from './RemoteHostProfilesPanel'
import { RemoteHostPasswordBootstrapDialog } from './RemoteHostPasswordBootstrapDialog'

const EMPTY_HOST_DRAFT: RemoteHostDraft = {
  id: '',
  label: '',
  hostAlias: '',
  hostname: '',
  user: '',
  port: '22',
  identityFile: '',
  source: 'ssh-config',
  authMode: 'passwordless'
}

const ROOT_STACK_SX = { flex: 1, minHeight: 0 } as const
const HEADER_BOX_SX = { flexShrink: 0 } as const

export interface RemoteHostSettingsSectionProps {
  onNotify?: (severity: SnackbarSeverity, message: string) => void
}

/** SSH servers are global; project execution targets are chosen in the Wrapper flow. */
export const RemoteHostSettingsSection = memo(function RemoteHostSettingsSection({
  onNotify
}: RemoteHostSettingsSectionProps = {}): React.JSX.Element {
  useUiLanguage()
  const [hosts, setHosts] = useState<RemoteHostProfile[]>([])
  const [openSshHosts, setOpenSshHosts] = useState<OpenSshHost[]>([])
  const [resourceConfigs, setResourceConfigs] = useState<Record<string, HostResourceStoreConfig>>(
    {}
  )
  const [configLoading, setConfigLoading] = useState(true)
  const [hostDraft, setHostDraft] = useState<RemoteHostDraft>(EMPTY_HOST_DRAFT)
  const [hostDialogOpen, setHostDialogOpen] = useState(false)
  const [hostBusy, setHostBusy] = useState(false)
  const [environmentResetKey, setEnvironmentResetKey] = useState(0)
  const [bootstrapTarget, setBootstrapTarget] = useState<SshBootstrapTarget | null>(null)
  const [bootstrapResult, setBootstrapResult] = useState<SshBootstrapFinalResult | null>(null)
  const { hostDoctorStates, savedAvailability } = useRemoteHostProbeSnapshot()

  const openSshHostByAlias = useMemo(() => {
    const map = new Map<string, OpenSshHost>()
    for (const item of openSshHosts) {
      map.set(item.alias, item)
    }
    return map
  }, [openSshHosts])

  const notify = useCallback(
    (severity: SnackbarSeverity, message: string): void => {
      if (onNotify) {
        onNotify(severity, message)
        return
      }
      showAppSnackbar(message, severity)
    },
    [onNotify]
  )

  const stateRef = useRef({
    hosts,
    openSshHosts,
    openSshHostByAlias,
    hostDraft,
    hostBusy,
    notify
  })
  useEffect(() => {
    stateRef.current = {
      hosts,
      openSshHosts,
      openSshHostByAlias,
      hostDraft,
      hostBusy,
      notify
    }
  }, [hostBusy, hostDraft, hosts, notify, openSshHostByAlias, openSshHosts])

  useEffect(() => {
    let cancelled = false
    void Promise.allSettled([
      window.api.listRemoteHosts(),
      window.api.listOpenSshHosts(),
      window.api.listSshHostAvailability(),
      typeof window.api.sharedResourcesListHosts === 'function'
        ? window.api.sharedResourcesListHosts()
        : Promise.resolve([])
    ])
      .then(([profiles, discovered, saved, resourceHosts]) => {
        if (cancelled) return
        const nextHosts = profiles.status === 'fulfilled' ? profiles.value : []
        const nextDiscovered = discovered.status === 'fulfilled' ? discovered.value : []
        if (profiles.status === 'fulfilled') setHosts(nextHosts)
        if (discovered.status === 'fulfilled') setOpenSshHosts(nextDiscovered)
        if (saved.status === 'fulfilled') {
          remoteHostProbeStore.hydrateAvailability(saved.value)
        }
        if (resourceHosts.status === 'fulfilled') {
          const nextResourceConfigs: Record<string, HostResourceStoreConfig> = {}
          for (const item of resourceHosts.value) {
            if (item.remote && item.config) nextResourceConfigs[item.hostProfileId] = item.config
          }
          setResourceConfigs(nextResourceConfigs)
        }
        const failure =
          profiles.status === 'rejected'
            ? profiles.reason
            : discovered.status === 'rejected'
              ? discovered.reason
              : null
        if (failure) notify('warning', formatUserFacingError(failure))
        if (profiles.status === 'fulfilled' || discovered.status === 'fulfilled') {
          remoteHostProbeStore.ensureSilentProbe(nextHosts, nextDiscovered)
        }
      })
      .finally(() => {
        if (!cancelled) setConfigLoading(false)
      })
    return (): void => {
      cancelled = true
    }
  }, [notify])

  const reloadOpenSshHosts = useCallback(async (clearChecks = true): Promise<void> => {
    setConfigLoading(true)
    try {
      const [profiles, discovered, resourceHosts] = await Promise.allSettled([
        window.api.listRemoteHosts(),
        window.api.listOpenSshHosts(),
        typeof window.api.sharedResourcesListHosts === 'function'
          ? window.api.sharedResourcesListHosts()
          : Promise.resolve([])
      ])
      const { hosts: fallbackHosts, openSshHosts: fallbackOpenSsh, notify: emit } = stateRef.current
      const nextHosts = profiles.status === 'fulfilled' ? profiles.value : fallbackHosts
      const nextDiscovered = discovered.status === 'fulfilled' ? discovered.value : fallbackOpenSsh
      if (profiles.status === 'fulfilled') setHosts(nextHosts)
      if (discovered.status === 'fulfilled') setOpenSshHosts(nextDiscovered)
      if (resourceHosts.status === 'fulfilled') {
        const next: Record<string, HostResourceStoreConfig> = {}
        for (const item of resourceHosts.value) {
          if (item.config) next[item.hostProfileId] = item.config
        }
        setResourceConfigs(next)
      }
      const failure =
        profiles.status === 'rejected'
          ? profiles.reason
          : discovered.status === 'rejected'
            ? discovered.reason
            : null
      if (failure) emit('warning', formatUserFacingError(failure))
      if (clearChecks) {
        remoteHostProbeStore.probeAllHosts(nextHosts, nextDiscovered)
      } else {
        remoteHostProbeStore.ensureSilentProbe(nextHosts, nextDiscovered)
      }
    } finally {
      setConfigLoading(false)
    }
  }, [])

  const saveHost = useCallback(async (): Promise<void> => {
    const { hostDraft: draft, notify: emit } = stateRef.current
    setHostBusy(true)
    try {
      const rawPort = draft.port.trim()
      if (rawPort && !/^\d+$/.test(rawPort)) throw new Error(remoteSetupCopy.sshPortError)
      const connectionFields = {
        ...(draft.user.trim() ? { user: draft.user.trim() } : {}),
        ...(rawPort ? { port: Number(rawPort) } : {}),
        ...(draft.identityFile.trim() ? { identityFile: draft.identityFile.trim() } : {})
      }
      if (draft.source === 'ssh-config') {
        await window.api.saveOpenSshHost({
          ...(draft.id ? { originalAlias: draft.hostAlias } : {}),
          alias: draft.hostAlias,
          hostname: draft.hostname,
          ...connectionFields
        })
        if (draft.id) remoteHostProbeStore.invalidateHost(draft.id)
        clearRemoteReadyHostsCache()
        await reloadOpenSshHosts(false)
      } else {
        const profile = await window.api.saveRemoteHost({
          id: draft.id,
          label: draft.label,
          hostAlias: draft.hostAlias,
          ...connectionFields
        })
        if (draft.id) remoteHostProbeStore.invalidateHost(draft.id)
        clearRemoteReadyHostsCache()
        setHosts((previous) => [...previous.filter((item) => item.id !== profile.id), profile])
        remoteHostProbeStore.ensureSilentProbe([profile], [])
      }
      setHostDraft(EMPTY_HOST_DRAFT)
      setHostDialogOpen(false)
    } catch (error) {
      emit('error', localizeRemoteSetupMessage(formatUserFacingError(error)))
    } finally {
      setHostBusy(false)
    }
  }, [reloadOpenSshHosts])

  const removeHost = useCallback(async (id: string): Promise<void> => {
    setHostBusy(true)
    try {
      await window.api.deleteRemoteHost(id)
      setHosts((previous) => previous.filter((item) => item.id !== id))
      remoteHostProbeStore.invalidateHost(id)
      clearRemoteReadyHostsCache()
    } catch (error) {
      stateRef.current.notify('error', localizeRemoteSetupMessage(formatUserFacingError(error)))
    } finally {
      setHostBusy(false)
    }
  }, [])

  const saveEnvironment = useCallback(
    async (
      host: RemoteHostProfile,
      input: RemoteEnvironmentSettingInput,
      resourceConfig?: HostResourceStoreConfig
    ): Promise<void> => {
      setHostBusy(true)
      let savedProfile: RemoteHostProfile | null = null
      try {
        savedProfile = await window.api.saveRemoteEnvironment(host.id, input)
        if (resourceConfig && typeof window.api.sharedResourcesSaveConfig === 'function') {
          const savedResourceConfig = await window.api.sharedResourcesSaveConfig(
            host.id,
            resourceConfig
          )
          setResourceConfigs((previous) => ({ ...previous, [host.id]: savedResourceConfig }))
        }
        setHosts((previous) => [
          ...previous.filter((item) => item.id !== savedProfile!.id),
          savedProfile!
        ])
        setEnvironmentResetKey((version) => version + 1)
        remoteHostProbeStore.invalidateHost(host.id)
        remoteHostProbeStore.ensureSilentProbe([savedProfile!], [])
        stateRef.current.notify('success', remoteSetupCopy.environmentSettingsSaved)
      } catch (error) {
        if (savedProfile) {
          remoteHostProbeStore.invalidateHost(host.id)
          remoteHostProbeStore.ensureSilentProbe([savedProfile], [])
        }
        stateRef.current.notify('error', localizeRemoteSetupMessage(formatUserFacingError(error)))
      } finally {
        setHostBusy(false)
      }
    },
    []
  )

  const discoverTools = useCallback(
    async (host: RemoteHostProfile): Promise<RemoteToolDiscoveryResult | undefined> => {
      if (typeof window.api.discoverRemoteTools !== 'function') return undefined
      try {
        const result = await window.api.discoverRemoteTools(host.id)
        setHosts((previous) => [
          ...previous.filter((item) => item.id !== result.profile.id),
          result.profile
        ])
        const addedCount = Object.keys(result.added).length
        stateRef.current.notify(
          'success',
          addedCount > 0
            ? remoteSetupCopy.toolsDetectedAdded(addedCount)
            : remoteSetupCopy.toolsDetectedNone
        )
        return result
      } catch (error) {
        stateRef.current.notify('error', localizeRemoteSetupMessage(formatUserFacingError(error)))
        return undefined
      }
    },
    []
  )

  const handleOpenAdd = useCallback((): void => {
    setHostDraft(EMPTY_HOST_DRAFT)
    setHostDialogOpen(true)
  }, [])

  const openEditHost = useCallback((host: RemoteHostProfile): void => {
    const configured = stateRef.current.openSshHostByAlias.get(host.hostAlias)
    setHostDraft({
      id: host.id,
      label: host.label,
      hostAlias: host.hostAlias,
      hostname: configured?.hostname ?? host.hostAlias,
      user: host.user ?? configured?.user ?? '',
      port: host.port === undefined ? String(configured?.port ?? '') : String(host.port),
      identityFile: host.identityFile ?? configured?.identityFiles[0] ?? '',
      source: host.source === 'ssh-config' ? 'ssh-config' : 'phi',
      authMode: 'existing-key'
    })
    setHostDialogOpen(true)
  }, [])

  const handleCloseDialog = useCallback((): void => {
    if (stateRef.current.hostBusy) return
    setHostDialogOpen(false)
  }, [])

  const openPasswordBootstrap = useCallback((): void => {
    const { hostDraft: draft, notify: emit } = stateRef.current
    try {
      const rawPort = draft.port.trim()
      if (rawPort && !/^\d+$/.test(rawPort)) throw new Error(remoteSetupCopy.sshPortError)
      const port = rawPort ? Number(rawPort) : 22
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error(remoteSetupCopy.sshPortError)
      }
      const alias = draft.hostAlias.trim()
      const hostname = draft.hostname.trim()
      const user = draft.user.trim()
      if (!alias || !hostname || !user) throw new Error(remoteSetupCopy.sshDetailsRequired)
      setBootstrapResult(null)
      setBootstrapTarget({ alias, hostname, user, port })
      setHostDialogOpen(false)
    } catch (error) {
      emit('error', localizeRemoteSetupMessage(formatUserFacingError(error)))
    }
  }, [])

  const handleReloadConfig = useCallback((): void => {
    void reloadOpenSshHosts()
  }, [reloadOpenSshHosts])

  const handleSaveHost = useCallback((): void => {
    void saveHost()
  }, [saveHost])

  const handleDeleteHost = useCallback(
    (id: string): void => {
      void removeHost(id)
    },
    [removeHost]
  )

  const handleProbeHost = useCallback((host: RemoteHostProfile): void => {
    void remoteHostProbeStore.probeHost(host)
  }, [])

  const handleEnvironmentSave = useCallback(
    (
      host: RemoteHostProfile,
      input: RemoteEnvironmentSettingInput,
      resourceConfig?: HostResourceStoreConfig
    ): void => {
      void saveEnvironment(host, input, resourceConfig)
    },
    [saveEnvironment]
  )

  return (
    <Stack spacing={3} sx={ROOT_STACK_SX}>
      <Box sx={HEADER_BOX_SX}>
        <Typography variant="h5">{remoteSetupCopy.remote}</Typography>
      </Box>
      <RemoteHostProfilesPanel
        hosts={hosts}
        openSshHosts={openSshHosts}
        configLoading={configLoading}
        configError={null}
        dialogOpen={hostDialogOpen}
        draft={hostDraft}
        busy={hostBusy}
        error={null}
        hostDoctorStates={hostDoctorStates}
        savedAvailability={savedAvailability}
        resourceConfigs={resourceConfigs}
        onDraftChange={setHostDraft}
        onOpenAdd={handleOpenAdd}
        onOpenEdit={openEditHost}
        onCloseDialog={handleCloseDialog}
        onReloadConfig={handleReloadConfig}
        onSave={handleSaveHost}
        onPasswordBootstrap={openPasswordBootstrap}
        onDelete={handleDeleteHost}
        onTest={handleProbeHost}
        onEnvironmentSave={handleEnvironmentSave}
        onDiscoverTools={discoverTools}
        environmentResetKey={environmentResetKey}
      />
      {bootstrapTarget && (
        <RemoteHostPasswordBootstrapDialog
          open
          target={bootstrapTarget}
          client={window.api.sshBootstrap}
          onCompleted={(result) => {
            setBootstrapResult(result)
            if (result.configured) void reloadOpenSshHosts(false)
          }}
          onClose={() => {
            setBootstrapTarget(null)
            if (!bootstrapResult?.configured) setHostDialogOpen(true)
            else setHostDraft(EMPTY_HOST_DRAFT)
            setBootstrapResult(null)
          }}
        />
      )}
    </Stack>
  )
})

export default RemoteHostSettingsSection
