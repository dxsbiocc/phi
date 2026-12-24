import { useCallback, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Collapse,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Divider,
  IconButton,
  Paper,
  Stack,
  Tooltip,
  Typography
} from '@mui/material'
import { GoChevronDown, GoChevronUp, GoSync, GoTrash } from 'react-icons/go'

import type {
  RemoteManagedEnvironmentEntry,
  RemoteManagedEnvironmentSnapshot
} from '../../../../../shared/remoteEnvironmentTypes'
import { ConfirmationDialog } from '../../../components/ConfirmationDialog'
import { showAppSnackbar } from '../../../lib/appSnackbar'
import { useUiLanguage } from '../../../lib/i18n'
import {
  invalidateRemoteHostEnvironmentCache,
  updateRemoteHostEnvironmentCache
} from '../../../lib/remoteEnvironmentCache'
import { formatUserFacingError } from '../../../lib/userFacingError'
import type { RemoteHostProfile } from '../../../types'
import { remoteSetupCopy } from '../lib/remoteSetupCopy'

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`
}

function backendBadgeLabel(entry: RemoteManagedEnvironmentEntry): string {
  if (entry.backend === 'uv') return entry.pythonVersion ? `uv · Py ${entry.pythonVersion}` : 'uv'
  if (entry.backend === 'r-yaml') return 'r.yaml'
  return 'conda'
}

type PendingAction =
  { kind: 'remove'; entry: RemoteManagedEnvironmentEntry } | { kind: 'trim-cache' }

export function RemoteManagedEnvironmentsSection({
  host,
  disabled = false
}: {
  host: RemoteHostProfile
  disabled?: boolean
}): React.JSX.Element {
  useUiLanguage()
  const [snapshot, setSnapshot] = useState<RemoteManagedEnvironmentSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expandedEnvId, setExpandedEnvId] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null)
  const [mutating, setMutating] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const result = await window.api.listRemoteManagedEnvironments(host.id)
      setSnapshot(result)
      updateRemoteHostEnvironmentCache(
        host.id,
        host.label || host.hostAlias || host.id,
        result.environments
      )
    } catch (cause) {
      setError(formatUserFacingError(cause))
    } finally {
      setLoading(false)
    }
  }, [host.hostAlias, host.id, host.label])

  const confirmAction = async (): Promise<void> => {
    if (!pendingAction) return
    setMutating(true)
    try {
      if (pendingAction.kind === 'remove') {
        const res = await window.api.removeRemoteManagedEnvironment(
          host.id,
          pendingAction.entry.envId
        )
        if (res.removed) invalidateRemoteHostEnvironmentCache(host.id)
        showAppSnackbar(
          res.removed
            ? remoteSetupCopy.remoteEnvRemoved(pendingAction.entry.ref, formatBytes(res.bytesFreed))
            : remoteSetupCopy.remoteEnvNotRemoved,
          res.removed ? 'success' : 'warning'
        )
      } else {
        const res = await window.api.trimRemoteManagedEnvironmentCache(host.id)
        showAppSnackbar(remoteSetupCopy.remoteCacheTrimmed(formatBytes(res.bytesFreed)), 'success')
      }
      setPendingAction(null)
      await load()
    } catch (cause) {
      showAppSnackbar(formatUserFacingError(cause), 'error')
      setPendingAction(null)
    } finally {
      setMutating(false)
    }
  }

  const totalEnvBytes = snapshot
    ? snapshot.environments.reduce((sum, item) => sum + item.sizeBytes, 0)
    : 0

  return (
    <Stack spacing={1.5} data-phi-remote-managed-environments={host.id}>
      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        spacing={1}
        sx={{ alignItems: { sm: 'center' }, justifyContent: 'space-between' }}
      >
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
            {remoteSetupCopy.remoteManagedEnvironments}
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {remoteSetupCopy.remoteManagedEnvironmentsHelp}
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} sx={{ flexShrink: 0 }}>
          {snapshot && snapshot.cacheBytes > 0 && (
            <Button
              size="small"
              variant="outlined"
              disabled={disabled || loading || mutating}
              onClick={() => setPendingAction({ kind: 'trim-cache' })}
              data-testid="remote-env-trim-cache"
            >
              {remoteSetupCopy.trimRemoteCache} ({formatBytes(snapshot.cacheBytes)})
            </Button>
          )}
          <Button
            size="small"
            variant={snapshot ? 'outlined' : 'contained'}
            disabled={disabled || loading || mutating}
            onClick={() => void load()}
            startIcon={
              loading ? (
                <CircularProgress size={14} color="inherit" />
              ) : (
                <GoSync size={14} aria-hidden="true" />
              )
            }
            data-testid="remote-env-refresh"
          >
            {snapshot
              ? remoteSetupCopy.refreshRemoteEnvironments
              : remoteSetupCopy.loadRemoteEnvironments}
          </Button>
        </Stack>
      </Stack>

      {error && <Alert severity="error">{error}</Alert>}

      {!snapshot && !loading && !error && (
        <Paper variant="outlined" sx={{ p: 2, borderRadius: 1 }}>
          <Typography variant="body2" color="text.secondary">
            {remoteSetupCopy.remoteEnvNotLoadedYet}
          </Typography>
        </Paper>
      )}

      {snapshot && (
        <Stack spacing={1.25}>
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ fontFamily: 'var(--font-mono)' }}
          >
            {snapshot.runtimeRoot} ·{' '}
            {remoteSetupCopy.remoteEnvSummary(
              snapshot.environments.length,
              formatBytes(totalEnvBytes),
              formatBytes(snapshot.cacheBytes)
            )}
          </Typography>

          {snapshot.environments.length === 0 ? (
            <Paper variant="outlined" sx={{ p: 2, borderRadius: 1 }}>
              <Typography variant="body2" color="text.secondary">
                {remoteSetupCopy.remoteEnvEmpty}
              </Typography>
            </Paper>
          ) : (
            <Stack spacing={1}>
              {snapshot.environments.map((entry) => {
                const expanded = expandedEnvId === entry.envId
                return (
                  <Paper
                    key={entry.envId}
                    variant="outlined"
                    data-phi-remote-env-row={entry.envId}
                    sx={{ p: 1.5, borderRadius: 1 }}
                  >
                    <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                      <Box sx={{ flex: 1, minWidth: 0 }}>
                        <Stack
                          direction="row"
                          spacing={0.75}
                          sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                          useFlexGap
                        >
                          <Typography variant="subtitle2" sx={{ fontWeight: 650 }} noWrap>
                            {entry.ref}
                          </Typography>
                          <Chip size="small" variant="outlined" label={backendBadgeLabel(entry)} />
                          <Chip
                            size="small"
                            variant="outlined"
                            label={entry.runtimeKind === 'r' ? 'R' : 'Python'}
                          />
                          <Chip
                            size="small"
                            color={entry.state === 'ready' ? 'success' : 'warning'}
                            variant="outlined"
                            label={
                              entry.state === 'ready'
                                ? remoteSetupCopy.remoteEnvReady
                                : remoteSetupCopy.remoteEnvIncomplete
                            }
                          />
                          <Typography variant="caption" color="text.secondary">
                            {formatBytes(entry.sizeBytes)}
                          </Typography>
                        </Stack>
                      </Box>
                      <Stack direction="row" spacing={0.5} sx={{ flexShrink: 0 }}>
                        <Button
                          size="small"
                          color="inherit"
                          endIcon={
                            expanded ? <GoChevronUp size={14} /> : <GoChevronDown size={14} />
                          }
                          onClick={() => setExpandedEnvId(expanded ? null : entry.envId)}
                        >
                          {expanded
                            ? remoteSetupCopy.remoteEnvHideDetails
                            : remoteSetupCopy.remoteEnvShowDetails}
                        </Button>
                        <Tooltip title={remoteSetupCopy.deleteItem(entry.ref)} arrow>
                          <span>
                            <IconButton
                              size="small"
                              aria-label={remoteSetupCopy.deleteItem(entry.ref)}
                              disabled={disabled || loading || mutating}
                              onClick={() => setPendingAction({ kind: 'remove', entry })}
                              sx={{ color: 'text.secondary' }}
                            >
                              <GoTrash size={16} aria-hidden="true" />
                            </IconButton>
                          </span>
                        </Tooltip>
                      </Stack>
                    </Stack>

                    <Collapse in={expanded} unmountOnExit>
                      <Divider sx={{ my: 1 }} />
                      <Stack spacing={0.75}>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}
                        >
                          {remoteSetupCopy.remoteEnvPrefix}: {entry.prefix}
                        </Typography>
                        {entry.aliases.length > 0 && (
                          <Typography variant="caption" color="text.secondary">
                            {remoteSetupCopy.remoteEnvAliases}: {entry.aliases.join(', ')}
                          </Typography>
                        )}
                        {entry.packages.length > 0 && (
                          <Typography variant="caption" color="text.secondary">
                            {remoteSetupCopy.remoteEnvPackages}:{' '}
                            {entry.packages.slice(0, 12).join(', ')}
                            {entry.packages.length > 12 ? ` (+${entry.packages.length - 12})` : ''}
                          </Typography>
                        )}
                        {entry.rPackages.length > 0 && (
                          <Typography variant="caption" color="text.secondary">
                            {remoteSetupCopy.remoteEnvRPackages}:{' '}
                            {entry.rPackages.slice(0, 12).join(', ')}
                            {entry.rPackages.length > 12
                              ? ` (+${entry.rPackages.length - 12})`
                              : ''}
                          </Typography>
                        )}
                        {entry.added.length > 0 && (
                          <Typography variant="caption" color="text.secondary">
                            {remoteSetupCopy.remoteEnvAddedPackages}: {entry.added.join(', ')}
                          </Typography>
                        )}
                      </Stack>
                    </Collapse>
                  </Paper>
                )
              })}
            </Stack>
          )}
        </Stack>
      )}

      <ConfirmationDialog
        open={pendingAction !== null}
        onClose={mutating ? undefined : () => setPendingAction(null)}
      >
        <DialogTitle>
          {pendingAction?.kind === 'remove'
            ? remoteSetupCopy.remoteEnvRemoveTitle(pendingAction.entry.ref)
            : pendingAction?.kind === 'trim-cache'
              ? remoteSetupCopy.remoteCacheTrimTitle
              : ''}
        </DialogTitle>
        <DialogContent>
          <DialogContentText>
            {pendingAction?.kind === 'remove'
              ? remoteSetupCopy.remoteEnvRemoveBody(formatBytes(pendingAction.entry.sizeBytes))
              : pendingAction?.kind === 'trim-cache'
                ? remoteSetupCopy.remoteCacheTrimBody(formatBytes(snapshot?.cacheBytes ?? 0))
                : ''}
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button disabled={mutating} onClick={() => setPendingAction(null)}>
            {remoteSetupCopy.remoteEnvCancel}
          </Button>
          <Button
            color="error"
            variant="contained"
            disabled={mutating}
            onClick={() => void confirmAction()}
            startIcon={mutating ? <CircularProgress size={14} color="inherit" /> : undefined}
          >
            {mutating ? remoteSetupCopy.remoteEnvWorking : remoteSetupCopy.remoteEnvConfirm}
          </Button>
        </DialogActions>
      </ConfirmationDialog>
    </Stack>
  )
}
