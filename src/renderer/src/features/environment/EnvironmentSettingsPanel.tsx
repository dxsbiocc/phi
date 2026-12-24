import { environmentUi } from './lib/environmentUi'
import { showAppSnackbar } from '../../lib/appSnackbar'
import { getUiLocale, useUiLanguage } from '../../lib/i18n'
import { useCallback, useEffect, useRef, useState } from 'react'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Chip from '@mui/material/Chip'
import CircularProgress from '@mui/material/CircularProgress'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogContentText from '@mui/material/DialogContentText'
import DialogTitle from '@mui/material/DialogTitle'
import IconButton from '@mui/material/IconButton'
import Paper from '@mui/material/Paper'
import Stack from '@mui/material/Stack'
import Tooltip from '@mui/material/Tooltip'
import Typography from '@mui/material/Typography'

import type {
  EnvironmentSnapshot,
  EnvironmentToolId,
  ManagedEnvironmentCheckResult,
  ManagedEnvironmentEntry
} from '../../../../shared/environmentTypes'
import { formatUserFacingError } from '../../lib/userFacingError'
import type { SnackbarSeverity } from '../../components/AppSnackbarCard'
import { PhiIcons } from '../../icons'
import { EnvironmentBuildConfirmDialog } from '../../components/EnvironmentBuildConfirmDialog'
import { ConfirmationDialog } from '../../components/ConfirmationDialog'
import { useSessionStore } from '../../stores/sessionStore'
import { EnvironmentStorageSection } from './components/EnvironmentStorageSection'
import { WrapperMirrorSettingsSection } from './components/WrapperMirrorSettingsSection'
import { InstalledEnvironmentsSection } from './components/InstalledEnvironmentsSection'
import { ManagedEnvironmentsSection } from './components/ManagedEnvironmentsSection'
import { ManagedEnvironmentDetail } from './components/ManagedEnvironmentDetail'
import {
  buildEnvironmentSections,
  formatEnvironmentSize,
  indexRemoteReadyHostsByRef,
  managedEnvironmentHostResources,
  type RemoteHostEnvironmentSummaryInput
} from './lib/environmentPanel'
import {
  readManagedEnvironmentCache,
  refreshManagedEnvironmentCache
} from './lib/managedEnvironmentApi'

type PendingAction =
  | { kind: 'build'; environment: ManagedEnvironmentEntry }
  | { kind: 'remove'; environment: ManagedEnvironmentEntry }
  | { kind: 'clean' }

type DestructiveAction = Exclude<PendingAction, { kind: 'build' }>

export type EnvironmentSettingsPanelProps = {
  snapshot: EnvironmentSnapshot | null
  loading: boolean
  redetecting: boolean
  onRedetect: () => Promise<void>
  onSavePath: (toolId: EnvironmentToolId, path: string | null) => Promise<void>
  onOpenRemoteSettings?: () => void
  onNotify?: (severity: SnackbarSeverity, message: string) => void
}

type LoadManagedOptions = {
  blocking?: boolean
  force?: boolean
  includeDynamic?: boolean
}

function actionDialogTitle(action: DestructiveAction): string {
  if (action.kind === 'remove')
    return environmentUi.removeValue(action.environment.label ?? action.environment.ref)
  return environmentUi.cleanUpUnreferencedEnvironments
}

function affectedLabels(environment: ManagedEnvironmentEntry): string[] {
  const fromConsumers = environment.consumers.map((item) => item.label || item.name)
  const seen = new Set(fromConsumers)
  for (const ref of environment.referrers) {
    if (!seen.has(ref)) {
      seen.add(ref)
      fromConsumers.push(ref)
    }
  }
  return fromConsumers
}

function DestructiveActionDialog({
  action,
  working,
  onClose,
  onConfirm
}: {
  action: DestructiveAction | null
  working: boolean
  onClose: () => void
  onConfirm: () => void
}): React.JSX.Element {
  useUiLanguage()
  const removeTarget = action?.kind === 'remove' ? action.environment : null
  const affected = removeTarget ? affectedLabels(removeTarget) : []
  const referenceCount = removeTarget
    ? Math.max(removeTarget.referrers.length, removeTarget.consumers.length)
    : 0

  return (
    <ConfirmationDialog open={action !== null} onClose={working ? undefined : onClose}>
      <DialogTitle>{action ? actionDialogTitle(action) : ''}</DialogTitle>
      <DialogContent>
        {removeTarget ? (
          <Stack spacing={1.5}>
            <DialogContentText>
              {environmentUi.thisDeletesTheEnvironmentDirectoryAndFreesLocal}
              {removeTarget.sizeBytes !== undefined
                ? ` (${formatEnvironmentSize(removeTarget.sizeBytes)})`
                : ''}
            </DialogContentText>
            {referenceCount > 0 ? (
              <Paper
                variant="outlined"
                sx={{ p: 1.5, borderRadius: 1, borderColor: 'warning.main' }}
              >
                <Stack spacing={1}>
                  <Typography variant="body2" color="warning.main">
                    {environmentUi.referencedDeleteWarning(referenceCount)}
                  </Typography>
                  {affected.length > 0 ? (
                    <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
                      {affected.map((item) => (
                        <Chip key={item} size="small" variant="outlined" label={item} />
                      ))}
                    </Stack>
                  ) : null}
                </Stack>
              </Paper>
            ) : null}
          </Stack>
        ) : null}
        {action?.kind === 'clean' ? (
          <DialogContentText>
            {environmentUi.phiWillRemoveUnreferencedEnvironmentsAndEligibleLogs}
          </DialogContentText>
        ) : null}
      </DialogContent>
      <DialogActions>
        <Button disabled={working} onClick={onClose}>
          {environmentUi.cancel}
        </Button>
        <Button
          color="error"
          variant="contained"
          disabled={working}
          onClick={onConfirm}
          startIcon={working ? <CircularProgress size={14} color="inherit" /> : undefined}
        >
          {working ? environmentUi.working : environmentUi.confirm}
        </Button>
      </DialogActions>
    </ConfirmationDialog>
  )
}

export function EnvironmentSettingsPanel({
  snapshot,
  loading,
  redetecting,
  onRedetect,
  onSavePath,
  onOpenRemoteSettings,
  onNotify
}: EnvironmentSettingsPanelProps): React.JSX.Element {
  useUiLanguage()
  const projectCwd = useSessionStore((state) =>
    state.activeProjectLocation?.kind === 'local' ? state.activeCwd || undefined : undefined
  )
  const activeRemoteHostId = useSessionStore((state) =>
    state.activeProjectLocation?.kind === 'ssh'
      ? state.activeProjectLocation.hostProfileId
      : undefined
  )
  const cachedManaged = readManagedEnvironmentCache(projectCwd)
  const requestRef = useRef(0)
  const [managed, setManaged] = useState<ManagedEnvironmentEntry[]>(() => [
    ...(cachedManaged ?? [])
  ])
  const [managedLoading, setManagedLoading] = useState(() => !cachedManaged)
  const [managedError, setManagedError] = useState<(() => string) | null>(null)
  const [remoteReadyHostsByRef, setRemoteReadyHostsByRef] = useState<Record<string, string[]>>({})
  const [remoteHostCount, setRemoteHostCount] = useState(0)
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null)
  const [actionWorking, setActionWorking] = useState(false)
  const [busyEnvId, setBusyEnvId] = useState<string | null>(null)
  const [checkingEnvId, setCheckingEnvId] = useState<string | null>(null)
  const [trimmingCache, setTrimmingCache] = useState(false)
  const [checkResults, setCheckResults] = useState<Record<string, ManagedEnvironmentCheckResult>>(
    {}
  )
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<string | null>(null)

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

  const loadManaged = useCallback(
    async ({
      blocking = true,
      force = false,
      includeDynamic = true
    }: LoadManagedOptions = {}): Promise<void> => {
      const request = ++requestRef.current
      if (blocking) setManagedLoading(true)
      setManagedError(null)
      try {
        if (typeof window.api.listManagedEnvironments !== 'function') {
          throw new Error(environmentUi.environmentManagementIsNotLoadedQuitAndReopen)
        }
        const environments = await refreshManagedEnvironmentCache(
          projectCwd,
          () => window.api.listManagedEnvironments(projectCwd, includeDynamic),
          { force, scope: includeDynamic ? 'full' : 'summary' }
        )
        if (request !== requestRef.current) return
        setManaged([...environments])
      } catch (cause) {
        if (request !== requestRef.current) return
        const message = environmentUi.unableToLoadManagedEnvironmentsValue(
          formatUserFacingError(cause)
        )
        setManagedError(
          () => () =>
            environmentUi.unableToLoadManagedEnvironmentsValue(formatUserFacingError(cause))
        )
        if (includeDynamic) notify('error', message)
      } finally {
        if (request === requestRef.current) setManagedLoading(false)
      }
    },
    [notify, projectCwd]
  )

  useEffect(() => {
    const cached = readManagedEnvironmentCache(projectCwd)
    const timer = window.setTimeout(() => {
      void (async () => {
        await loadManaged({ blocking: !cached, includeDynamic: false })
        await loadManaged({ blocking: false, force: true, includeDynamic: true })
      })()
    }, 0)
    return () => {
      window.clearTimeout(timer)
      requestRef.current += 1
    }
  }, [loadManaged, projectCwd])

  // Non-blocking background probe of configured SSH hosts so plugin environments built
  // remotely surface a clear "Remote ready" badge alongside their local status.
  useEffect(() => {
    if (
      typeof window.api.listRemoteHosts !== 'function' ||
      typeof window.api.listRemoteManagedEnvironments !== 'function'
    ) {
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const hosts = await window.api.listRemoteHosts()
        if (cancelled) return
        setRemoteHostCount(hosts.length)
        if (hosts.length === 0) {
          setRemoteReadyHostsByRef({})
          return
        }
        const prioritized = [...hosts]
          .sort((a, b) => {
            if (a.id === activeRemoteHostId) return -1
            if (b.id === activeRemoteHostId) return 1
            return 0
          })
          .slice(0, 3)
        const settled = await Promise.allSettled(
          prioritized.map(async (host): Promise<RemoteHostEnvironmentSummaryInput> => {
            const remoteSnapshot = await window.api.listRemoteManagedEnvironments(host.id)
            return {
              hostLabel: host.label || host.hostAlias || host.id,
              environments: remoteSnapshot.environments
            }
          })
        )
        if (cancelled) return
        const readySnapshots: RemoteHostEnvironmentSummaryInput[] = []
        for (const outcome of settled) {
          if (outcome.status === 'fulfilled') readySnapshots.push(outcome.value)
        }
        setRemoteReadyHostsByRef(indexRemoteReadyHostsByRef(readySnapshots))
      } catch {
        // Remote host discovery is best-effort and must never disrupt local environment management.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [activeRemoteHostId])

  const sections = buildEnvironmentSections(managed)
  const managedEnvironments = sections[0].items
  const selectedEnvironment = selectedEnvironmentId
    ? (managedEnvironments.find((environment) => environment.envId === selectedEnvironmentId) ??
      null)
    : null
  const selectedHostResources = selectedEnvironment
    ? managedEnvironmentHostResources(selectedEnvironment, snapshot)
    : { dependencies: [], tools: [] }

  const refreshAll = async (): Promise<void> => {
    try {
      await onRedetect()
      await loadManaged({ force: true })
    } catch (cause) {
      notify('error', environmentUi.detectionFailedValue(formatUserFacingError(cause)))
    }
  }

  const rebuild = async (environment: ManagedEnvironmentEntry): Promise<void> => {
    setActionWorking(true)
    setBusyEnvId(environment.envId)
    setManagedError(null)
    try {
      await window.api.rebuildManagedEnvironment(environment.envId)
      setCheckResults((prev) => {
        const next = { ...prev }
        delete next[environment.envId]
        return next
      })
      notify('success', environmentUi.rebuiltValue(environment.label ?? environment.ref))
      await loadManaged({ force: true })
    } catch (cause) {
      notify('error', environmentUi.unableToRebuildEnvironmentValue(formatUserFacingError(cause)))
    } finally {
      setBusyEnvId(null)
      setActionWorking(false)
    }
  }

  const checkEnvironment = async (environment: ManagedEnvironmentEntry): Promise<void> => {
    setCheckingEnvId(environment.envId)
    setManagedError(null)
    try {
      const result = await window.api.checkManagedEnvironment(environment.envId)
      setCheckResults((prev) => ({ ...prev, [environment.envId]: result }))
      const label = environment.label ?? environment.ref
      if (result.ok) {
        notify('success', environmentUi.checkPassed(label))
      } else {
        notify('error', environmentUi.checkFailed(label, result.problems.slice(0, 3).join('; ')))
        await loadManaged({ force: true, blocking: false })
      }
    } catch (cause) {
      notify(
        'error',
        environmentUi.valueFailedValue(environmentUi.checkEnvironment, formatUserFacingError(cause))
      )
    } finally {
      setCheckingEnvId(null)
    }
  }

  const trimCache = async (): Promise<void> => {
    setTrimmingCache(true)
    setManagedError(null)
    try {
      const result = await window.api.trimManagedEnvironmentCache()
      notify('success', environmentUi.trimCacheComplete(formatEnvironmentSize(result.bytesFreed)))
      await loadManaged({ force: true, blocking: false })
    } catch (cause) {
      notify(
        'error',
        environmentUi.valueFailedValue(environmentUi.trimCache, formatUserFacingError(cause))
      )
    } finally {
      setTrimmingCache(false)
    }
  }

  const executePendingAction = async (action: PendingAction): Promise<void> => {
    if (action.kind === 'build') {
      await window.api.buildManagedEnvironment(
        action.environment.ref,
        projectCwd,
        action.environment.pluginId
      )
      notify(
        'info',
        environmentUi.startedBuildingValueViewProgressInBackgroundJobs(
          action.environment.label ?? action.environment.ref
        )
      )
      return
    }
    if (action.kind === 'remove') {
      const force = action.environment.referrers.length > 0 ? { force: true } : undefined
      const result = await window.api.removeManagedEnvironment(action.environment.envId, force)
      setCheckResults((prev) => {
        const next = { ...prev }
        delete next[action.environment.envId]
        return next
      })
      notify(
        result.removed ? 'success' : 'warning',
        result.removed
          ? environmentUi.removedValue(action.environment.label ?? action.environment.ref)
          : environmentUi.theEnvironmentWasNotRemoved
      )
      return
    }
    const result = await window.api.cleanManagedEnvironments()
    notify(
      'success',
      environmentUi.cleanupComplete(
        result.removed.length,
        formatEnvironmentSize(result.bytesFreed),
        result.skipped.length
      )
    )
  }

  const confirmAction = async (): Promise<void> => {
    const action = pendingAction
    if (!action) return
    setActionWorking(true)
    setManagedError(null)
    if ('environment' in action) setBusyEnvId(action.environment.envId)
    try {
      await executePendingAction(action)
      setPendingAction(null)
      await loadManaged({ force: true })
    } catch (cause) {
      const verb =
        action.kind === 'build'
          ? environmentUi.build
          : action.kind === 'remove'
            ? environmentUi.remove
            : environmentUi.cleanUp
      notify('error', environmentUi.valueFailedValue(verb, formatUserFacingError(cause)))
      setPendingAction(null)
    } finally {
      setBusyEnvId(null)
      setActionWorking(false)
    }
  }

  if (selectedEnvironment) {
    return (
      <Stack spacing={2.5}>
        <ManagedEnvironmentDetail
          environment={selectedEnvironment}
          hostResources={selectedHostResources}
          hostBusy={loading || redetecting}
          busy={actionWorking || busyEnvId === selectedEnvironment.envId}
          checking={checkingEnvId === selectedEnvironment.envId}
          checkResult={checkResults[selectedEnvironment.envId]}
          error={managedError?.() ?? null}
          onBack={() => setSelectedEnvironmentId(null)}
          onBuild={() => setPendingAction({ kind: 'build', environment: selectedEnvironment })}
          onRebuild={() => void rebuild(selectedEnvironment)}
          onCheck={() => void checkEnvironment(selectedEnvironment)}
          onRemove={() => setPendingAction({ kind: 'remove', environment: selectedEnvironment })}
          onSaveHostPath={onSavePath}
        />
        <EnvironmentBuildConfirmDialog
          environment={pendingAction?.kind === 'build' ? pendingAction.environment : null}
          working={actionWorking}
          onClose={() => setPendingAction(null)}
          onConfirm={() => void confirmAction()}
        />
        <DestructiveActionDialog
          action={pendingAction?.kind === 'build' ? null : pendingAction}
          working={actionWorking}
          onClose={() => setPendingAction(null)}
          onConfirm={() => void confirmAction()}
        />
      </Stack>
    )
  }

  return (
    <Stack spacing={2.5}>
      <Box
        sx={{
          display: 'flex',
          alignItems: { xs: 'flex-start', md: 'center' },
          justifyContent: 'space-between',
          gap: 2,
          flexDirection: { xs: 'column', md: 'row' }
        }}
      >
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="h5">{environmentUi.environments}</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            {environmentUi.manageReproduciblePhiEnvironmentsJupyterNextflowAndContainer}
          </Typography>
          {snapshot?.scannedAt ? (
            <Typography variant="caption" color="text.secondary">
              {environmentUi.lastChecked}{' '}
              {new Date(snapshot.scannedAt).toLocaleString(getUiLocale())}
            </Typography>
          ) : null}
        </Box>
        <Tooltip title={environmentUi.detectAgain}>
          <span style={{ display: 'inline-flex', flexShrink: 0 }}>
            <IconButton
              aria-label={environmentUi.detectAgain}
              aria-busy={redetecting}
              disabled={loading || redetecting || managedLoading || actionWorking}
              data-phi-environment-redetect-button="true"
              data-phi-environment-redetect-spinning={redetecting ? 'true' : 'false'}
              onClick={() => void refreshAll()}
              sx={{
                width: 40,
                height: 40,
                color: redetecting ? 'primary.main' : 'text.secondary',
                '&.Mui-disabled': {
                  color: redetecting ? 'primary.main' : 'action.disabled',
                  opacity: redetecting ? 0.88 : undefined
                },
                '@keyframes phi-env-refresh-spin': {
                  from: { transform: 'rotate(0deg)' },
                  to: { transform: 'rotate(360deg)' }
                },
                '& svg': {
                  animation: redetecting ? 'phi-env-refresh-spin 0.9s linear infinite' : 'none'
                }
              }}
            >
              <PhiIcons.action.refresh size={20} aria-hidden />
            </IconButton>
          </span>
        </Tooltip>
      </Box>

      <EnvironmentStorageSection
        onStorageChanged={() => void loadManaged({ force: true })}
        onNotify={notify}
      />

      <WrapperMirrorSettingsSection onNotify={notify} />

      <ManagedEnvironmentsSection
        environments={managedEnvironments}
        snapshot={snapshot}
        loading={managedLoading || actionWorking}
        error={managedError?.() ?? null}
        busyEnvId={busyEnvId}
        onRetry={() => void loadManaged({ force: true })}
        onBuild={(environment) => setPendingAction({ kind: 'build', environment })}
        onRebuild={(environment) => void rebuild(environment)}
        onRemove={(environment) => setPendingAction({ kind: 'remove', environment })}
        onClean={() => setPendingAction({ kind: 'clean' })}
        onOpen={(environment) => setSelectedEnvironmentId(environment.envId)}
      />

      <InstalledEnvironmentsSection
        environments={managedEnvironments}
        loading={managedLoading || actionWorking}
        busyEnvId={busyEnvId}
        checkingEnvId={checkingEnvId}
        trimmingCache={trimmingCache}
        checkResults={checkResults}
        remoteReadyHostsByRef={remoteReadyHostsByRef}
        remoteHostCount={remoteHostCount}
        onOpenRemoteSettings={onOpenRemoteSettings}
        onBuild={(environment) => setPendingAction({ kind: 'build', environment })}
        onCheck={(environment) => void checkEnvironment(environment)}
        onRebuild={(environment) => void rebuild(environment)}
        onRemove={(environment) => setPendingAction({ kind: 'remove', environment })}
        onOpen={(environment) => setSelectedEnvironmentId(environment.envId)}
        onClean={() => setPendingAction({ kind: 'clean' })}
        onTrimCache={() => void trimCache()}
      />

      <EnvironmentBuildConfirmDialog
        environment={pendingAction?.kind === 'build' ? pendingAction.environment : null}
        working={actionWorking}
        onClose={() => setPendingAction(null)}
        onConfirm={() => void confirmAction()}
      />
      <DestructiveActionDialog
        action={pendingAction?.kind === 'build' ? null : pendingAction}
        working={actionWorking}
        onClose={() => setPendingAction(null)}
        onConfirm={() => void confirmAction()}
      />
    </Stack>
  )
}
