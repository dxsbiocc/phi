import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  TextField,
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
import {
  formatInlineRemoteEnvSummary,
  isOrphanedRemoteEnvironment,
  matchesRemoteEnvironmentQuery
} from '../lib/remoteManagedEnvironments'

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
  | { kind: 'remove'; entry: RemoteManagedEnvironmentEntry }
  | { kind: 'trim-cache' }
  | { kind: 'clean-orphaned'; entries: RemoteManagedEnvironmentEntry[] }

const BATCH_ORPHAN_REMOVE_CONCURRENCY = 3

async function runBatchOrphanCleanup(
  hostId: string,
  entries: readonly RemoteManagedEnvironmentEntry[]
): Promise<{
  removedCount: number
  failedCount: number
  totalFreed: number
  firstError: string | null
}> {
  let removedCount = 0
  let failedCount = 0
  let totalFreed = 0
  let firstError: string | null = null
  let nextIndex = 0
  const workerCount = Math.min(BATCH_ORPHAN_REMOVE_CONCURRENCY, entries.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < entries.length) {
        const entry = entries[nextIndex]
        nextIndex += 1
        try {
          const res = await window.api.removeRemoteManagedEnvironment(hostId, entry.envId)
          if (res.removed) {
            removedCount += 1
            totalFreed += res.bytesFreed
          }
        } catch (cause) {
          failedCount += 1
          if (!firstError) firstError = formatUserFacingError(cause)
        }
      }
    })
  )
  return { removedCount, failedCount, totalFreed, firstError }
}

function showOrphanCleanupOutcome(outcome: {
  removedCount: number
  failedCount: number
  totalFreed: number
  firstError: string | null
}): void {
  const { removedCount, failedCount, totalFreed, firstError } = outcome
  if (failedCount > 0 && removedCount > 0) {
    showAppSnackbar(
      remoteSetupCopy.cleanOrphanedRemoteEnvsPartial(
        removedCount,
        failedCount,
        formatBytes(totalFreed)
      ),
      'warning'
    )
    return
  }
  if (failedCount > 0) {
    showAppSnackbar(firstError ?? remoteSetupCopy.remoteEnvNotRemoved, 'error')
    return
  }
  showAppSnackbar(
    removedCount > 0
      ? remoteSetupCopy.cleanOrphanedRemoteEnvsDone(removedCount, formatBytes(totalFreed))
      : remoteSetupCopy.remoteEnvNotRemoved,
    removedCount > 0 ? 'success' : 'warning'
  )
}

export function RemoteManagedEnvironmentsSection({
  host,
  disabled = false
}: {
  host: RemoteHostProfile
  disabled?: boolean
}): React.JSX.Element {
  useUiLanguage()
  const [prevHostId, setPrevHostId] = useState(host.id)
  const [snapshot, setSnapshot] = useState<RemoteManagedEnvironmentSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expandedEnvId, setExpandedEnvId] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null)
  const [mutating, setMutating] = useState(false)
  const loadSeqRef = useRef(0)
  const mutationSeqRef = useRef(0)
  const activeHostIdRef = useRef(host.id)

  useEffect(() => {
    loadSeqRef.current += 1
    mutationSeqRef.current += 1
    activeHostIdRef.current = host.id
    return () => {
      loadSeqRef.current += 1
      mutationSeqRef.current += 1
    }
  }, [host.id])

  if (prevHostId !== host.id) {
    setPrevHostId(host.id)
    setSnapshot(null)
    setLoading(false)
    setMutating(false)
    setError(null)
    setExpandedEnvId(null)
    setSearchQuery('')
    setPendingAction(null)
  }

  const load = useCallback(async () => {
    const targetHostId = host.id
    const targetHostLabel = host.label || host.hostAlias || host.id
    const seq = ++loadSeqRef.current
    activeHostIdRef.current = targetHostId
    setLoading(true)
    setError(null)
    try {
      const result = await window.api.listRemoteManagedEnvironments(targetHostId)
      if (seq !== loadSeqRef.current || activeHostIdRef.current !== targetHostId) return
      setSnapshot(result)
      updateRemoteHostEnvironmentCache(targetHostId, targetHostLabel, result.environments)
    } catch (cause) {
      if (seq !== loadSeqRef.current || activeHostIdRef.current !== targetHostId) return
      setError(formatUserFacingError(cause))
    } finally {
      if (seq === loadSeqRef.current && activeHostIdRef.current === targetHostId) {
        setLoading(false)
      }
    }
  }, [host.hostAlias, host.id, host.label])

  const confirmAction = async (): Promise<void> => {
    if (!pendingAction) return
    const action = pendingAction
    const targetHostId = host.id
    const actionSeq = ++mutationSeqRef.current
    setMutating(true)
    try {
      if (action.kind === 'remove') {
        const res = await window.api.removeRemoteManagedEnvironment(
          targetHostId,
          action.entry.envId
        )
        if (res.removed) invalidateRemoteHostEnvironmentCache(targetHostId)
        showAppSnackbar(
          res.removed
            ? remoteSetupCopy.remoteEnvRemoved(action.entry.ref, formatBytes(res.bytesFreed))
            : remoteSetupCopy.remoteEnvNotRemoved,
          res.removed ? 'success' : 'warning'
        )
      } else if (action.kind === 'clean-orphaned') {
        const outcome = await runBatchOrphanCleanup(targetHostId, action.entries)
        if (outcome.removedCount > 0) invalidateRemoteHostEnvironmentCache(targetHostId)
        showOrphanCleanupOutcome(outcome)
      } else {
        const res = await window.api.trimRemoteManagedEnvironmentCache(targetHostId)
        showAppSnackbar(remoteSetupCopy.remoteCacheTrimmed(formatBytes(res.bytesFreed)), 'success')
      }
      if (activeHostIdRef.current === targetHostId && mutationSeqRef.current === actionSeq) {
        setPendingAction(null)
        await load()
      }
    } catch (cause) {
      showAppSnackbar(formatUserFacingError(cause), 'error')
      if (activeHostIdRef.current === targetHostId && mutationSeqRef.current === actionSeq) {
        setPendingAction(null)
      }
    } finally {
      if (activeHostIdRef.current === targetHostId && mutationSeqRef.current === actionSeq) {
        setMutating(false)
      }
    }
  }

  const totalEnvBytes = useMemo(
    () => (snapshot ? snapshot.environments.reduce((sum, item) => sum + item.sizeBytes, 0) : 0),
    [snapshot]
  )
  const orphanedEnvs = useMemo(
    () => (snapshot ? snapshot.environments.filter(isOrphanedRemoteEnvironment) : []),
    [snapshot]
  )
  const visibleEnvs = useMemo(
    () =>
      snapshot
        ? snapshot.environments.filter((entry) => matchesRemoteEnvironmentQuery(entry, searchQuery))
        : [],
    [snapshot, searchQuery]
  )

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
        <Stack direction="row" spacing={1} sx={{ flexShrink: 0, flexWrap: 'wrap' }} useFlexGap>
          {orphanedEnvs.length > 0 && (
            <Button
              size="small"
              variant="outlined"
              color="warning"
              disabled={disabled || loading || mutating}
              onClick={() => setPendingAction({ kind: 'clean-orphaned', entries: orphanedEnvs })}
              data-testid="remote-env-clean-orphaned"
            >
              {remoteSetupCopy.cleanOrphanedRemoteEnvs(orphanedEnvs.length)}
            </Button>
          )}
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
        <Paper variant="outlined" sx={{ p: 2, borderRadius: 1.5 }}>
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
            <Paper variant="outlined" sx={{ p: 2, borderRadius: 1.5 }}>
              <Typography variant="body2" color="text.secondary">
                {remoteSetupCopy.remoteEnvEmpty}
              </Typography>
            </Paper>
          ) : (
            <Stack spacing={1}>
              <TextField
                size="small"
                fullWidth
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={remoteSetupCopy.remoteEnvSearchPlaceholder}
                data-testid="remote-env-search"
              />
              {visibleEnvs.length === 0 ? (
                <Paper variant="outlined" sx={{ p: 2, borderRadius: 1.5 }}>
                  <Typography variant="body2" color="text.secondary">
                    {remoteSetupCopy.remoteEnvNoMatches}
                  </Typography>
                </Paper>
              ) : (
                visibleEnvs.map((entry) => {
                  const expanded = expandedEnvId === entry.envId
                  const orphaned = isOrphanedRemoteEnvironment(entry)
                  const inlineSummary = formatInlineRemoteEnvSummary(entry)
                  return (
                    <Paper
                      key={entry.envId}
                      variant="outlined"
                      data-phi-remote-env-row={entry.envId}
                      sx={{ p: 1.5, borderRadius: 1.5 }}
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
                            <Chip
                              size="small"
                              variant="outlined"
                              label={backendBadgeLabel(entry)}
                            />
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
                            {orphaned && entry.state === 'ready' && (
                              <Chip
                                size="small"
                                color="warning"
                                variant="outlined"
                                label={remoteSetupCopy.remoteEnvOrphaned}
                              />
                            )}
                            <Typography variant="caption" color="text.secondary">
                              {formatBytes(entry.sizeBytes)}
                            </Typography>
                          </Stack>
                          {inlineSummary && (
                            <Typography
                              variant="caption"
                              color="text.secondary"
                              sx={{ display: 'block', mt: 0.35 }}
                              noWrap
                            >
                              {inlineSummary}
                            </Typography>
                          )}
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
                              {entry.packages.length > 12
                                ? ` (+${entry.packages.length - 12})`
                                : ''}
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
                })
              )}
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
            : pendingAction?.kind === 'clean-orphaned'
              ? remoteSetupCopy.cleanOrphanedRemoteEnvsTitle(pendingAction.entries.length)
              : pendingAction?.kind === 'trim-cache'
                ? remoteSetupCopy.remoteCacheTrimTitle
                : ''}
        </DialogTitle>
        <DialogContent>
          <DialogContentText>
            {pendingAction?.kind === 'remove'
              ? remoteSetupCopy.remoteEnvRemoveBody(formatBytes(pendingAction.entry.sizeBytes))
              : pendingAction?.kind === 'clean-orphaned'
                ? remoteSetupCopy.cleanOrphanedRemoteEnvsBody(
                    pendingAction.entries.length,
                    formatBytes(
                      pendingAction.entries.reduce((sum, item) => sum + item.sizeBytes, 0)
                    )
                  )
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
