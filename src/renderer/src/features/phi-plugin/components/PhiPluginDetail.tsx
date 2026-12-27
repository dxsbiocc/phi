import { getUiLocale, useUiLanguage } from '../../../lib/i18n'
import { useAppSnackbarMessage } from '../../../lib/appSnackbar'
import { resourceUi } from '../../../lib/resourceUi'
import { pluginCopy } from '../lib/pluginCopy'
import { VisualizationPanel } from '../../visualization/VisualizationPanel'
import { VisualizationViewSwitch } from '../../visualization/components/VisualizationViewSwitch'
import { memo, useCallback, useMemo, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Divider,
  IconButton,
  Stack,
  Switch,
  Tooltip,
  Typography
} from '@mui/material'
import { alpha } from '@mui/material/styles'
import { GoSync } from 'react-icons/go'

import { ConfirmationDialog } from '../../../components/ConfirmationDialog'
import { EnvironmentBuildConfirmDialog } from '../../../components/EnvironmentBuildConfirmDialog'
import { PhiIcons } from '../../../icons'
import { ResourceIcon } from '../../../components/ResourceIcon'
import type { PhiPluginDisplayItem, PhiPluginEnvironmentStatus } from '../hooks/usePhiPlugins'
import { formatUserFacingError } from '../../../lib/userFacingError'
import { refreshBackgroundJobs } from '../../jobs/hooks/useBackgroundJobsData'
import { requestPhiPluginEnvironmentBuild } from '../lib/environmentBuild'
import type { PhiPluginCatalogAction, PhiPluginCatalogEntry } from '../lib/phiPluginCatalog'
import { PhiPluginCatalogPreview, PluginSummary } from './PhiPluginCatalogPreview'
import { PhiPluginComponentDetails } from './PhiPluginComponentDetails'
import {
  PhiPluginEnvironmentDetails,
  type PhiPluginEnvironmentBusyState
} from './PhiPluginEnvironmentDetails'

export type PhiPluginDetailProps = {
  plugin: PhiPluginDisplayItem | null
  busyPluginId: string | null
  busyPluginIds?: ReadonlySet<string>
  error: string | null
  notice: string | null
  onClearError: () => void
  onClearNotice: () => void
  onRefresh: () => Promise<void>
  onSetEnabled: (plugin: PhiPluginDisplayItem, enabled: boolean) => Promise<boolean>
  onUninstall: (plugin: PhiPluginDisplayItem) => Promise<boolean>
  /** Catalog preview when the plugin is not installed yet (or only registry metadata exists). */
  catalogEntry?: PhiPluginCatalogEntry | null
  catalogAction?: PhiPluginCatalogAction
  installBusy?: boolean
  onInstall?: () => void
}

type ActiveEnvironmentBusyEntry = PhiPluginEnvironmentBusyState & {
  token: number
  pluginId: string
}

let nextEnvironmentBusyToken = 1

function matchesEnvironmentBusyEntry(
  entry: PhiPluginEnvironmentBusyState,
  environment: PhiPluginEnvironmentStatus
): boolean {
  return (
    (environment.envId !== undefined && entry.envId === environment.envId) ||
    entry.envId === environment.ref ||
    entry.ref === environment.ref
  )
}

const PhiPluginInstalledHeader = memo(function PhiPluginInstalledHeader({
  plugin,
  busy,
  segment,
  onSegmentChange,
  catalogAction,
  installBusy,
  onInstall,
  onSetEnabled,
  setPendingUninstall
}: {
  plugin: PhiPluginDisplayItem
  busy: boolean
  segment: 'overview' | 'templates'
  onSegmentChange: (next: 'overview' | 'templates') => void
  catalogAction: PhiPluginCatalogAction
  installBusy: boolean
  onInstall?: () => void
  onSetEnabled: (plugin: PhiPluginDisplayItem, enabled: boolean) => Promise<boolean>
  setPendingUninstall: (plugin: PhiPluginDisplayItem) => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Box>
      <Box
        data-phi-plugin-header="true"
        sx={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          columnGap: 2,
          rowGap: 1.5
        }}
      >
        <Stack
          direction="row"
          spacing={2}
          data-phi-plugin-header-identity="true"
          sx={{ flex: '1 1 280px', minWidth: 0, alignItems: 'flex-start' }}
        >
          <Box
            sx={{
              width: 58,
              height: 58,
              flexShrink: 0,
              borderRadius: 2,
              display: 'grid',
              placeItems: 'center',
              color: plugin.enabled ? 'primary.main' : 'text.disabled',
              bgcolor: (theme) =>
                alpha(
                  plugin.enabled ? theme.palette.primary.main : theme.palette.text.disabled,
                  theme.palette.mode === 'dark' ? 0.18 : 0.09
                )
            }}
          >
            <ResourceIcon icon={plugin.icon} kind="plugin" size={58} fallbackSize={30} />
          </Box>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant="h4" sx={{ fontWeight: 750, overflowWrap: 'break-word' }}>
              {plugin.title}
            </Typography>
            <Typography
              variant="body2"
              color="text.secondary"
              sx={{ mt: 0.25, fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' }}
            >
              {plugin.id} · v{plugin.version}
            </Typography>
          </Box>
        </Stack>
        <Box
          data-phi-plugin-header-actions="true"
          sx={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            columnGap: 1.5,
            rowGap: 1,
            maxWidth: '100%'
          }}
        >
          {plugin.id === 'visualization' ? (
            <>
              <VisualizationViewSwitch segment={segment} onChange={onSegmentChange} />
              <Divider orientation="vertical" flexItem sx={{ my: 0.5 }} />
            </>
          ) : null}
          <Box
            sx={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              columnGap: 1.5,
              rowGap: 1
            }}
          >
            {catalogAction === 'update' && onInstall ? (
              <IconButton
                aria-label={pluginCopy.updateNamed(plugin.title)}
                title={pluginCopy.updateNamed(plugin.title)}
                size="small"
                disabled={installBusy || busy}
                onClick={onInstall}
                sx={{
                  width: 34,
                  height: 34,
                  p: 0,
                  display: 'grid',
                  placeItems: 'center',
                  flexShrink: 0,
                  border: '1px solid',
                  borderColor: 'divider',
                  borderRadius: 1.5
                }}
              >
                {installBusy ? (
                  <CircularProgress size={18} />
                ) : (
                  <GoSync size={18} aria-hidden="true" />
                )}
              </IconButton>
            ) : null}
            <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', flexShrink: 0 }}>
              <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: 'nowrap' }}>
                {resourceUi.enable}
              </Typography>
              <Tooltip title={plugin.enabled ? pluginCopy.disablePlugin : pluginCopy.enablePlugin}>
                <span>
                  <Switch
                    checked={plugin.enabled}
                    disabled={busy}
                    slotProps={{
                      input: {
                        'aria-label': `${plugin.enabled ? resourceUi.disable : resourceUi.enable} ${plugin.title}`
                      }
                    }}
                    onChange={(_event, checked) => void onSetEnabled(plugin, checked)}
                  />
                </span>
              </Tooltip>
            </Stack>
            <Button
              color="error"
              variant="text"
              disabled={busy}
              startIcon={
                busy ? (
                  <CircularProgress size={14} color="inherit" />
                ) : (
                  <PhiIcons.action.delete size={16} />
                )
              }
              sx={{ whiteSpace: 'nowrap', flexShrink: 0 }}
              onClick={() => setPendingUninstall(plugin)}
            >
              {resourceUi.uninstall}
            </Button>
          </Box>
        </Box>
      </Box>
      <PluginSummary text={plugin.summary} />
    </Box>
  )
})

const PhiPluginUninstallDialog = memo(function PhiPluginUninstallDialog({
  pendingUninstall,
  onClose,
  onConfirm
}: {
  pendingUninstall: PhiPluginDisplayItem | null
  onClose: () => void
  onConfirm: () => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <ConfirmationDialog
      open={pendingUninstall !== null}
      onClose={onClose}
      data-phi-plugin-uninstall-dialog="true"
    >
      <DialogTitle>
        {pluginCopy.uninstallTitle(pendingUninstall?.title ?? resourceUi.plugin)}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={1.5}>
          <DialogContentText>{pluginCopy.uninstallDescription}</DialogContentText>
          {pendingUninstall ? <PluginUninstallImpactSummary plugin={pendingUninstall} /> : null}
          {pendingUninstall?.source === 'bundled' ? (
            <Alert severity="warning" variant="outlined">
              {pluginCopy.bundledUninstallNotice}
            </Alert>
          ) : null}
          <Typography variant="caption" color="text.secondary">
            {pluginCopy.uninstallBackgroundHint}
          </Typography>
          <Typography component="code" variant="caption" sx={{ fontFamily: 'var(--font-mono)' }}>
            {pendingUninstall?.id} · v{pendingUninstall?.version}
          </Typography>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{resourceUi.cancel}</Button>
        <Button color="error" variant="contained" onClick={onConfirm}>
          {pluginCopy.confirmUninstall}
        </Button>
      </DialogActions>
    </ConfirmationDialog>
  )
})

const PhiPluginRemoveEnvironmentDialog = memo(function PhiPluginRemoveEnvironmentDialog({
  pendingRemove,
  isRemovingPending,
  setPendingRemove,
  onConfirm
}: {
  pendingRemove: PhiPluginEnvironmentStatus | null
  isRemovingPending: boolean
  setPendingRemove: (next: null) => void
  onConfirm: () => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <ConfirmationDialog
      open={pendingRemove !== null}
      onClose={isRemovingPending ? undefined : () => setPendingRemove(null)}
      data-phi-plugin-environment-remove-dialog="true"
    >
      <DialogTitle>
        {pluginCopy.removeEnvironmentTitle(pendingRemove?.name ?? pendingRemove?.ref ?? '')}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={1}>
          <DialogContentText>{pluginCopy.removeEnvironmentDescription}</DialogContentText>
          {pendingRemove ? (
            <Typography component="code" variant="caption" sx={{ fontFamily: 'var(--font-mono)' }}>
              {pendingRemove.ref}
            </Typography>
          ) : null}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button disabled={isRemovingPending} onClick={() => setPendingRemove(null)}>
          {resourceUi.cancel}
        </Button>
        <Button
          color="error"
          variant="contained"
          disabled={isRemovingPending}
          startIcon={isRemovingPending ? <CircularProgress size={14} color="inherit" /> : undefined}
          onClick={onConfirm}
        >
          {isRemovingPending ? pluginCopy.removing : pluginCopy.deleteEnvironment}
        </Button>
      </DialogActions>
    </ConfirmationDialog>
  )
})

export const PhiPluginDetail = memo(function PhiPluginDetail({
  plugin,
  busyPluginId,
  busyPluginIds,
  error,
  notice,
  onClearError,
  onClearNotice,
  onRefresh,
  onSetEnabled,
  onUninstall,
  catalogEntry = null,
  catalogAction = 'install',
  installBusy = false,
  onInstall
}: PhiPluginDetailProps): React.JSX.Element {
  useUiLanguage()

  const [pendingUninstall, setPendingUninstall] = useState<PhiPluginDisplayItem | null>(null)
  const [segment, setSegment] = useState<'overview' | 'templates'>('overview')
  const showTemplates = plugin?.id === 'visualization' && segment === 'templates'
  const [pendingBuildState, setPendingBuild] = useState<{
    pluginId: string
    environment: PhiPluginEnvironmentStatus
  } | null>(null)
  const [pendingRemoveState, setPendingRemove] = useState<{
    pluginId: string
    environment: PhiPluginEnvironmentStatus
  } | null>(null)
  const [busyEnvironmentsState, setBusyEnvironments] = useState<ActiveEnvironmentBusyEntry[]>([])
  const [environmentErrorState, setEnvironmentActionError] = useState<{
    pluginId: string
    message: string
  } | null>(null)

  const busy =
    plugin !== null && (busyPluginId === plugin.id || (busyPluginIds?.has(plugin.id) ?? false))
  const pendingBuild =
    pendingBuildState && pendingBuildState.pluginId === plugin?.id
      ? pendingBuildState.environment
      : null
  const pendingRemove =
    pendingRemoveState && pendingRemoveState.pluginId === plugin?.id
      ? pendingRemoveState.environment
      : null
  const pluginBusyEnvironments = useMemo(
    () => (plugin ? busyEnvironmentsState.filter((entry) => entry.pluginId === plugin.id) : []),
    [busyEnvironmentsState, plugin]
  )
  const isBuildingPending =
    pendingBuild !== null &&
    pluginBusyEnvironments.some(
      (entry) => entry.kind === 'build' && matchesEnvironmentBusyEntry(entry, pendingBuild)
    )
  const isRemovingPending =
    pendingRemove !== null &&
    pluginBusyEnvironments.some(
      (entry) => entry.kind === 'remove' && matchesEnvironmentBusyEntry(entry, pendingRemove)
    )
  const environmentActionError =
    environmentErrorState && environmentErrorState.pluginId === plugin?.id
      ? environmentErrorState.message
      : null
  const catalogPreview = plugin === null && catalogEntry !== null

  const confirmUninstall = useCallback((): void => {
    if (!pendingUninstall) return
    const target = pendingUninstall
    setPendingUninstall(null)
    void Promise.resolve(onUninstall(target)).finally(() => {
      void refreshBackgroundJobs().catch(() => undefined)
    })
    void refreshBackgroundJobs().catch(() => undefined)
  }, [onUninstall, pendingUninstall])

  async function confirmBuild(): Promise<void> {
    if (!plugin || !pendingBuild) return
    const targetPluginId = plugin.id
    const targetEnv = pendingBuild
    const token = nextEnvironmentBusyToken++
    setEnvironmentActionError(null)
    setBusyEnvironments((list) => [
      ...list,
      {
        token,
        pluginId: targetPluginId,
        envId: targetEnv.envId ?? targetEnv.ref,
        ref: targetEnv.ref,
        kind: 'build'
      }
    ])
    try {
      const result = await requestPhiPluginEnvironmentBuild(window.api, targetPluginId, targetEnv)
      setBusyEnvironments((list) =>
        list.map((entry) => (entry.token === token ? { ...entry, envId: result.envId } : entry))
      )
      setPendingBuild((current) =>
        current?.pluginId === targetPluginId && current.environment.ref === targetEnv.ref
          ? null
          : current
      )
      await onRefresh()
    } catch (cause) {
      setEnvironmentActionError({
        pluginId: targetPluginId,
        message: pluginCopy.buildFailed(formatUserFacingError(cause))
      })
      setPendingBuild((current) =>
        current?.pluginId === targetPluginId && current.environment.ref === targetEnv.ref
          ? null
          : current
      )
    } finally {
      setBusyEnvironments((list) => list.filter((entry) => entry.token !== token))
    }
  }

  async function rebuildEnvironment(environment: PhiPluginEnvironmentStatus): Promise<void> {
    if (!environment.envId || !plugin) return
    setEnvironmentActionError(null)
    const targetPluginId = plugin.id
    const token = nextEnvironmentBusyToken++
    setBusyEnvironments((list) => [
      ...list,
      {
        token,
        pluginId: targetPluginId,
        envId: environment.envId!,
        ref: environment.ref,
        kind: 'rebuild'
      }
    ])
    try {
      await window.api.rebuildManagedEnvironment(environment.envId)
      await onRefresh()
    } catch (cause) {
      setEnvironmentActionError({
        pluginId: targetPluginId,
        message: pluginCopy.rebuildFailed(formatUserFacingError(cause))
      })
    } finally {
      setBusyEnvironments((list) => list.filter((entry) => entry.token !== token))
    }
  }

  const confirmRemoveEnvironment = useCallback(async (): Promise<void> => {
    const envId = pendingRemove?.envId
    if (!plugin || !pendingRemove || !envId) return
    const targetPluginId = plugin.id
    const targetRef = pendingRemove.ref
    const token = nextEnvironmentBusyToken++
    setEnvironmentActionError(null)
    setBusyEnvironments((list) => [
      ...list,
      { token, pluginId: targetPluginId, envId, ref: targetRef, kind: 'remove' }
    ])
    try {
      await window.api.removeManagedEnvironment(envId, { force: true })
      setPendingRemove((current) =>
        current?.pluginId === targetPluginId && current.environment.ref === targetRef
          ? null
          : current
      )
      await onRefresh()
    } catch (cause) {
      setEnvironmentActionError({
        pluginId: targetPluginId,
        message: pluginCopy.removeFailed(formatUserFacingError(cause))
      })
      setPendingRemove((current) =>
        current?.pluginId === targetPluginId && current.environment.ref === targetRef
          ? null
          : current
      )
    } finally {
      setBusyEnvironments((list) => list.filter((entry) => entry.token !== token))
    }
  }, [onRefresh, pendingRemove, plugin])

  const handleCloseUninstall = useCallback(() => setPendingUninstall(null), [])
  const handleCloseBuild = useCallback(() => setPendingBuild(null), [])
  const handleDismissEnvError = useCallback(() => setEnvironmentActionError(null), [])
  const handleRequestBuild = useCallback(
    (environment: PhiPluginEnvironmentStatus) => {
      if (plugin) setPendingBuild({ pluginId: plugin.id, environment })
    },
    [plugin]
  )
  const handleRequestRebuild = useCallback(
    (environment: PhiPluginEnvironmentStatus) => {
      void rebuildEnvironment(environment)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onRefresh, plugin]
  )
  const handleRequestRemoveEnv = useCallback(
    (environment: PhiPluginEnvironmentStatus) => {
      if (plugin) setPendingRemove({ pluginId: plugin.id, environment })
    },
    [plugin]
  )

  useAppSnackbarMessage(error, 'error', onClearError)
  useAppSnackbarMessage(notice, 'success', onClearNotice)

  return (
    <Box
      component="main"
      data-phi-plugin-detail="true"
      data-phi-plugin-detail-mode={catalogPreview ? 'catalog' : plugin ? 'installed' : 'empty'}
      sx={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        overflow: showTemplates ? 'hidden' : 'auto'
      }}
    >
      <Box
        sx={{
          width: '100%',
          maxWidth: 940,
          mx: 'auto',
          px: { xs: 2.5, md: 4 },
          pt: 3.5,
          pb: showTemplates ? 2 : 3.5,
          flexShrink: 0
        }}
      >
        <Stack spacing={2.5}>
          {plugin ? (
            <>
              <PhiPluginInstalledHeader
                plugin={plugin}
                busy={busy}
                segment={segment}
                onSegmentChange={setSegment}
                catalogAction={catalogAction}
                installBusy={installBusy}
                onInstall={onInstall}
                onSetEnabled={onSetEnabled}
                setPendingUninstall={setPendingUninstall}
              />

              {showTemplates ? null : (
                <>
                  <Divider />
                  <PhiPluginComponentDetails plugin={plugin} />

                  <Divider />
                  <PhiPluginEnvironmentDetails
                    environments={plugin.environmentStatuses}
                    busyEnvironment={pluginBusyEnvironments[0] ?? null}
                    busyEnvironments={pluginBusyEnvironments}
                    busyPluginId={busy ? plugin.id : null}
                    actionError={environmentActionError}
                    onDismissError={handleDismissEnvError}
                    onBuild={handleRequestBuild}
                    onRebuild={handleRequestRebuild}
                    onRemove={handleRequestRemoveEnv}
                  />

                  <Divider />
                  <Stack spacing={0.75}>
                    <Typography variant="body2" color="text.secondary">
                      {pluginCopy.installedAt(
                        new Date(plugin.installedAt).toLocaleString(getUiLocale())
                      )}
                    </Typography>
                    <Typography
                      component="code"
                      variant="caption"
                      color="text.secondary"
                      sx={{ fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' }}
                    >
                      {plugin.directory}
                    </Typography>
                  </Stack>
                </>
              )}
            </>
          ) : catalogPreview && catalogEntry ? (
            <PhiPluginCatalogPreview
              entry={catalogEntry}
              action={catalogAction}
              installBusy={installBusy}
              onInstall={onInstall}
            />
          ) : (
            <Stack spacing={1} sx={{ alignItems: 'center', textAlign: 'center', py: 12 }}>
              <PhiIcons.entity.plugin color="disabled" sx={{ fontSize: 42 }} />
              <Typography variant="h6">{pluginCopy.selectPlugin}</Typography>
              <Typography variant="body2" color="text.secondary">
                {pluginCopy.legacyTab}
              </Typography>
            </Stack>
          )}
        </Stack>
      </Box>
      {showTemplates ? <VisualizationPanel /> : null}

      <PhiPluginUninstallDialog
        pendingUninstall={pendingUninstall}
        onClose={handleCloseUninstall}
        onConfirm={confirmUninstall}
      />
      <EnvironmentBuildConfirmDialog
        environment={
          pendingBuild
            ? { ref: pendingBuild.ref, label: pendingBuild.name, estimate: pendingBuild.estimate }
            : null
        }
        working={isBuildingPending}
        onClose={handleCloseBuild}
        onConfirm={() => void confirmBuild()}
      />
      <PhiPluginRemoveEnvironmentDialog
        pendingRemove={pendingRemove}
        isRemovingPending={isRemovingPending}
        setPendingRemove={setPendingRemove}
        onConfirm={() => void confirmRemoveEnvironment()}
      />
    </Box>
  )
})

function cleanEntryName(raw: string): string {
  return raw.split('/').pop()?.replace(/\.md$/i, '') || raw
}

const PluginUninstallImpactSummary = memo(function PluginUninstallImpactSummary({
  plugin
}: {
  plugin: PhiPluginDisplayItem
}): React.JSX.Element | null {
  const agents = plugin.agentDetails?.map((item) => item.name) ?? plugin.agents.map(cleanEntryName)
  const skills = plugin.skillDetails?.map((item) => item.name) ?? plugin.skills.map(cleanEntryName)
  const scripts =
    plugin.scriptToolDetails?.map((item) => item.name) ?? plugin.scriptTools.map(cleanEntryName)
  const privateEnvs = plugin.environmentStatuses
    .filter((env) => env.scope === 'private')
    .map((env) => env.name || env.ref)
  const sharedEnvs = plugin.environmentStatuses
    .filter((env) => env.scope !== 'private')
    .map((env) => env.name || env.ref)
  const rows = [
    agents.length > 0
      ? `${pluginCopy.componentSections.agent} (${agents.length})：${agents.join('、')}`
      : null,
    skills.length > 0
      ? `${pluginCopy.componentSections.skill} (${skills.length})：${skills.join('、')}`
      : null,
    scripts.length > 0
      ? `${pluginCopy.componentSections.script} (${scripts.length})：${scripts.join('、')}`
      : null,
    privateEnvs.length > 0
      ? `${pluginCopy.uninstallPrivateEnvironments}：${privateEnvs.join('、')}`
      : null,
    sharedEnvs.length > 0
      ? `${pluginCopy.uninstallSharedEnvironments}：${sharedEnvs.join('、')}`
      : null
  ].filter((row): row is string => row !== null)

  if (rows.length === 0) return null
  return (
    <Box
      data-phi-plugin-uninstall-impact="true"
      sx={{
        p: 1.5,
        borderRadius: 1.5,
        bgcolor: 'action.hover',
        border: '1px solid',
        borderColor: 'divider'
      }}
    >
      <Typography variant="caption" sx={{ display: 'block', fontWeight: 700, mb: 0.5 }}>
        {pluginCopy.uninstallClearedHeading}
      </Typography>
      <Stack spacing={0.5}>
        {rows.map((row) => (
          <Typography key={row} variant="body2" color="text.secondary" sx={{ fontSize: '0.82rem' }}>
            • {row}
          </Typography>
        ))}
      </Stack>
    </Box>
  )
})
