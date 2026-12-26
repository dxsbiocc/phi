import { useUiLanguage } from '../../../lib/i18n'
import { showAppSnackbar } from '../../../lib/appSnackbar'
import { clearRemoteReadyHostsCache } from '../../../lib/remoteEnvironmentCache'
import { localizeRemoteSetupMessage, remoteSetupCopy } from '../lib/remoteSetupCopy'
import { Box, Stack, Typography } from '@mui/material'
import { useCallback, useEffect, useState } from 'react'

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

export interface RemoteHostSettingsSectionProps {
  onNotify?: (severity: SnackbarSeverity, message: string) => void
}

/** SSH servers are global; project execution targets are chosen in the Wrapper flow. */
export function RemoteHostSettingsSection({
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

  async function reloadOpenSshHosts(clearChecks = true): Promise<void> {
    setConfigLoading(true)
    try {
      const [profiles, discovered, resourceHosts] = await Promise.allSettled([
        window.api.listRemoteHosts(),
        window.api.listOpenSshHosts(),
        typeof window.api.sharedResourcesListHosts === 'function'
          ? window.api.sharedResourcesListHosts()
          : Promise.resolve([])
      ])
      const nextHosts = profiles.status === 'fulfilled' ? profiles.value : hosts
      const nextDiscovered = discovered.status === 'fulfilled' ? discovered.value : openSshHosts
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
      if (failure) notify('warning', formatUserFacingError(failure))
      if (clearChecks) {
        remoteHostProbeStore.probeAllHosts(nextHosts, nextDiscovered)
      } else {
        remoteHostProbeStore.ensureSilentProbe(nextHosts, nextDiscovered)
      }
    } finally {
      setConfigLoading(false)
    }
  }

  async function saveHost(): Promise<void> {
    setHostBusy(true)
    try {
      const rawPort = hostDraft.port.trim()
      if (rawPort && !/^\d+$/.test(rawPort)) throw new Error(remoteSetupCopy.sshPortError)
      const connectionFields = {
        ...(hostDraft.user.trim() ? { user: hostDraft.user.trim() } : {}),
        ...(rawPort ? { port: Number(rawPort) } : {}),
        ...(hostDraft.identityFile.trim() ? { identityFile: hostDraft.identityFile.trim() } : {})
      }
      if (hostDraft.source === 'ssh-config') {
        await window.api.saveOpenSshHost({
          ...(hostDraft.id ? { originalAlias: hostDraft.hostAlias } : {}),
          alias: hostDraft.hostAlias,
          hostname: hostDraft.hostname,
          ...connectionFields
        })
        if (hostDraft.id) remoteHostProbeStore.invalidateHost(hostDraft.id)
        clearRemoteReadyHostsCache()
        await reloadOpenSshHosts(false)
      } else {
        const profile = await window.api.saveRemoteHost({
          id: hostDraft.id,
          label: hostDraft.label,
          hostAlias: hostDraft.hostAlias,
          ...connectionFields
        })
        if (hostDraft.id) remoteHostProbeStore.invalidateHost(hostDraft.id)
        clearRemoteReadyHostsCache()
        setHosts((previous) => [...previous.filter((item) => item.id !== profile.id), profile])
        remoteHostProbeStore.ensureSilentProbe([profile], [])
      }
      setHostDraft(EMPTY_HOST_DRAFT)
      setHostDialogOpen(false)
    } catch (error) {
      notify('error', localizeRemoteSetupMessage(formatUserFacingError(error)))
    } finally {
      setHostBusy(false)
    }
  }

  async function removeHost(id: string): Promise<void> {
    setHostBusy(true)
    try {
      await window.api.deleteRemoteHost(id)
      setHosts((previous) => previous.filter((item) => item.id !== id))
      remoteHostProbeStore.invalidateHost(id)
      clearRemoteReadyHostsCache()
    } catch (error) {
      notify('error', localizeRemoteSetupMessage(formatUserFacingError(error)))
    } finally {
      setHostBusy(false)
    }
  }

  async function saveEnvironment(
    host: RemoteHostProfile,
    input: RemoteEnvironmentSettingInput,
    resourceConfig?: HostResourceStoreConfig
  ): Promise<void> {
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
      notify('success', remoteSetupCopy.environmentSettingsSaved)
    } catch (error) {
      if (savedProfile) {
        remoteHostProbeStore.invalidateHost(host.id)
        remoteHostProbeStore.ensureSilentProbe([savedProfile], [])
      }
      notify('error', localizeRemoteSetupMessage(formatUserFacingError(error)))
    } finally {
      setHostBusy(false)
    }
  }

  async function discoverTools(
    host: RemoteHostProfile
  ): Promise<RemoteToolDiscoveryResult | undefined> {
    if (typeof window.api.discoverRemoteTools !== 'function') return undefined
    try {
      const result = await window.api.discoverRemoteTools(host.id)
      setHosts((previous) => [
        ...previous.filter((item) => item.id !== result.profile.id),
        result.profile
      ])
      const addedCount = Object.keys(result.added).length
      notify(
        'success',
        addedCount > 0
          ? remoteSetupCopy.toolsDetectedAdded(addedCount)
          : remoteSetupCopy.toolsDetectedNone
      )
      return result
    } catch (error) {
      notify('error', localizeRemoteSetupMessage(formatUserFacingError(error)))
      return undefined
    }
  }

  function openEditHost(host: RemoteHostProfile): void {
    const configured = openSshHosts.find((item) => item.alias === host.hostAlias)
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
  }

  function openPasswordBootstrap(): void {
    try {
      const rawPort = hostDraft.port.trim()
      if (rawPort && !/^\d+$/.test(rawPort)) throw new Error(remoteSetupCopy.sshPortError)
      const port = rawPort ? Number(rawPort) : 22
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error(remoteSetupCopy.sshPortError)
      }
      const alias = hostDraft.hostAlias.trim()
      const hostname = hostDraft.hostname.trim()
      const user = hostDraft.user.trim()
      if (!alias || !hostname || !user) throw new Error(remoteSetupCopy.sshDetailsRequired)
      setBootstrapResult(null)
      setBootstrapTarget({ alias, hostname, user, port })
      setHostDialogOpen(false)
    } catch (error) {
      notify('error', localizeRemoteSetupMessage(formatUserFacingError(error)))
    }
  }

  return (
    <Stack spacing={3} sx={{ flex: 1, minHeight: 0 }}>
      <Box sx={{ flexShrink: 0 }}>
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
        onOpenAdd={() => {
          setHostDraft(EMPTY_HOST_DRAFT)
          setHostDialogOpen(true)
        }}
        onOpenEdit={openEditHost}
        onCloseDialog={() => {
          if (hostBusy) return
          setHostDialogOpen(false)
        }}
        onReloadConfig={() => void reloadOpenSshHosts()}
        onSave={() => void saveHost()}
        onPasswordBootstrap={openPasswordBootstrap}
        onDelete={(id) => void removeHost(id)}
        onTest={(host) => void remoteHostProbeStore.probeHost(host)}
        onEnvironmentSave={(host, input, resourceConfig) =>
          void saveEnvironment(host, input, resourceConfig)
        }
        onDiscoverTools={(host) => discoverTools(host)}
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
}

export default RemoteHostSettingsSection
