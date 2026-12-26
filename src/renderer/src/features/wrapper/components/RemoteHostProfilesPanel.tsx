import { useAppSnackbarMessage } from '../../../lib/appSnackbar'
import { useUiLanguage } from '../../../lib/i18n'
import {
  ANIMATED_LIST_VIEWPORT_STYLE,
  ANIMATED_LIST_VIEWPORT_SX,
  useAnimatedList
} from '../../../lib/useAnimatedList'
import { localizeRemoteSetupMessage, remoteSetupCopy } from '../lib/remoteSetupCopy'
import { memo, useMemo, useRef, useState } from 'react'
import {
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  IconButton,
  ListItemButton,
  Paper,
  Stack,
  Tooltip,
  Typography
} from '@mui/material'
import {
  GoAlert,
  GoArrowLeft,
  GoCheckCircle,
  GoChevronRight,
  GoPencil,
  GoPlug,
  GoPlus,
  GoServer,
  GoSync,
  GoTrash,
  GoXCircle
} from 'react-icons/go'

import type { OpenSshHost, RemoteHostProfile } from '../../../types'
import type { SshHostAvailabilityStatus } from '../../../../../shared/sshHostAvailability'
import type {
  RemoteEnvironmentSettingInput,
  RemoteToolDiscoveryResult
} from '../../../../../shared/remoteEnvironmentTypes'
import type { HostResourceStoreConfig } from '../../../../../shared/sharedReferenceTypes'
import {
  remoteDoctorTargetKey,
  remoteHostDoctorTarget,
  remoteHostCheckPresentation,
  type RemoteDoctorUiState
} from '../lib/remoteDoctorUi'
import { remoteHostRows, type RemoteHostRow } from '../lib/remoteHostRows'
import { RemoteHostDialog, type RemoteHostDraft } from './RemoteHostDialog'
import { RemoteHostEnvironmentEditor } from './RemoteHostEnvironmentEditor'
import { RemoteManagedEnvironmentsSection } from './RemoteManagedEnvironmentsSection'

export type { RemoteHostDraft } from './RemoteHostDialog'

interface RemoteHostDetailProps {
  row: RemoteHostRow
  resourceConfig?: HostResourceStoreConfig
  busy: boolean
  error: string | null
  doctorState: RemoteDoctorUiState
  onBack: () => void
  onEdit: (host: RemoteHostProfile) => void
  onDelete: (id: string) => void
  onTest: (host: RemoteHostProfile) => void
  onEnvironmentSave?: (
    host: RemoteHostProfile,
    input: RemoteEnvironmentSettingInput,
    resourceConfig?: HostResourceStoreConfig
  ) => void
  onDiscoverTools?: (host: RemoteHostProfile) => Promise<RemoteToolDiscoveryResult | undefined>
  environmentResetKey?: number
}

function hostSummary(row: RemoteHostRow): string {
  const user = row.saved.user ?? row.discovered?.user
  const address = row.discovered?.hostname ?? row.alias
  const port = row.saved.port ?? row.discovered?.port ?? 22
  return `${user ? `${user}@` : ''}${address}:${port}`
}

function savedConnectionStatus(status: SshHostAvailabilityStatus | undefined): {
  label: string
  color: 'default' | 'success' | 'warning' | 'error'
  icon: React.JSX.Element
} | null {
  if (status === 'available') {
    return {
      label: remoteSetupCopy.connected,
      color: 'success',
      icon: <GoCheckCircle size={18} aria-hidden="true" />
    }
  }
  if (status === 'attention') {
    return {
      label: remoteSetupCopy.attentionRequired,
      color: 'warning',
      icon: <GoAlert size={18} aria-hidden="true" />
    }
  }
  if (status === 'unavailable') {
    return {
      label: remoteSetupCopy.connectionFailed,
      color: 'error',
      icon: <GoXCircle size={18} aria-hidden="true" />
    }
  }
  return null
}

function connectionStatus(
  check: ReturnType<typeof remoteHostCheckPresentation>,
  checking: boolean,
  saved?: SshHostAvailabilityStatus
): {
  label: string
  color: 'default' | 'success' | 'warning' | 'error'
  icon: React.JSX.Element
} {
  if (checking) {
    return {
      label: remoteSetupCopy.checkingStatus,
      color: 'default',
      icon: <CircularProgress size={16} thickness={5} color="inherit" aria-hidden="true" />
    }
  }
  if (check.tone === 'success') {
    return {
      label: remoteSetupCopy.connected,
      color: 'success',
      icon: <GoCheckCircle size={18} aria-hidden="true" />
    }
  }
  if (check.tone === 'warning') {
    return {
      label: remoteSetupCopy.attentionRequired,
      color: 'warning',
      icon: <GoAlert size={18} aria-hidden="true" />
    }
  }
  if (check.tone === 'error') {
    return {
      label: remoteSetupCopy.connectionFailed,
      color: 'error',
      icon: <GoXCircle size={18} aria-hidden="true" />
    }
  }
  return (
    savedConnectionStatus(saved) ?? {
      label: remoteSetupCopy.notChecked,
      color: 'default',
      icon: <GoPlug size={17} aria-hidden="true" />
    }
  )
}

function statusIconColor(
  color: 'default' | 'success' | 'warning' | 'error',
  checking: boolean
): string {
  if (color === 'success') return 'success.main'
  if (color === 'warning') return 'warning.main'
  if (color === 'error') return 'error.main'
  return checking ? 'text.secondary' : 'text.disabled'
}

const statusTooltipSlotProps = {
  tooltip: { sx: { whiteSpace: 'pre-line' } }
} as const

function listStatusTooltip(
  statusLabel: string,
  check: ReturnType<typeof remoteHostCheckPresentation>,
  checking: boolean
): string {
  if (checking) return remoteSetupCopy.testingConnection
  if (check.tone === 'warning' || check.tone === 'error') {
    const detail = localizeRemoteSetupMessage(check.message).trim()
    return detail && detail !== statusLabel ? `${statusLabel}\n${detail}` : statusLabel
  }
  return statusLabel
}

function detailStatusTooltip(
  status: ReturnType<typeof connectionStatus>,
  check: ReturnType<typeof remoteHostCheckPresentation>,
  checking: boolean
): string {
  if (checking) return remoteSetupCopy.testingConnection
  if (check.tone !== 'idle') return localizeRemoteSetupMessage(check.message)
  if (status.color !== 'default') {
    return `${status.label} — ${remoteSetupCopy.testConnection}`
  }
  return remoteSetupCopy.testConnection
}

function detailStatusAriaLabel(
  hostLabel: string,
  status: ReturnType<typeof connectionStatus>,
  checking: boolean
): string {
  if (checking) return remoteSetupCopy.testingHost(hostLabel)
  if (status.color === 'error') return remoteSetupCopy.retestFailedHost(hostLabel)
  if (status.color !== 'default') {
    return `${status.label} — ${remoteSetupCopy.testHost(hostLabel)}`
  }
  return remoteSetupCopy.testHost(hostLabel)
}

function HostIdentity({ row }: { row: RemoteHostRow }): React.JSX.Element {
  useUiLanguage()
  const host = row.saved
  return (
    <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', minWidth: 0 }}>
      <Box
        sx={{
          width: 40,
          height: 40,
          borderRadius: 1,
          display: 'grid',
          placeItems: 'center',
          color: 'primary.main',
          flexShrink: 0
        }}
      >
        <GoServer size={20} aria-hidden="true" />
      </Box>
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography variant="subtitle1" sx={{ fontWeight: 750 }} noWrap>
          {host.label}
        </Typography>
        <Typography
          variant="body2"
          color="text.secondary"
          noWrap
          title={hostSummary(row)}
          sx={{ mt: 0.25, fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }}
        >
          {hostSummary(row)}
        </Typography>
      </Box>
    </Stack>
  )
}

const IDLE_DOCTOR_STATE: RemoteDoctorUiState = { phase: 'idle' }

const RemoteHostListRow = memo(function RemoteHostListRow({
  row,
  doctorState,
  savedStatus,
  onSelect
}: {
  row: RemoteHostRow
  doctorState: RemoteDoctorUiState
  savedStatus?: SshHostAvailabilityStatus
  onSelect: (alias: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const host = row.saved
  const key = remoteDoctorTargetKey(remoteHostDoctorTarget(host.id, host.hostAlias))
  const check = remoteHostCheckPresentation(doctorState, key)
  const checking = doctorState.phase === 'running'
  const status = connectionStatus(check, checking, savedStatus)
  return (
    <Paper
      variant="outlined"
      sx={(theme) => ({
        borderRadius: 1.5,
        width: '100%',
        minWidth: 0,
        overflow: 'hidden',
        transition: 'border-color 160ms ease, background-color 160ms ease',
        '&:hover': {
          borderColor: `color-mix(in srgb, ${theme.palette.primary.main} 45%, transparent)`,
          bgcolor: `color-mix(in srgb, ${theme.palette.primary.main} 8%, transparent)`
        }
      })}
    >
      <ListItemButton
        aria-label={remoteSetupCopy.configureHost(host.label)}
        onClick={() => onSelect(row.alias)}
        sx={{
          px: 1.5,
          py: 1.25,
          minHeight: 72,
          alignItems: 'center',
          borderRadius: 'inherit',
          '&:hover': { bgcolor: 'transparent' }
        }}
      >
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <HostIdentity row={row} />
        </Box>
        <Stack direction="row" spacing={0.75} sx={{ ml: 2, alignItems: 'center', flexShrink: 0 }}>
          {host.source !== 'ssh-config' && (
            <Chip size="small" variant="outlined" label={remoteSetupCopy.legacyPhiProfile} />
          )}
          <Tooltip
            title={listStatusTooltip(status.label, check, checking)}
            slotProps={statusTooltipSlotProps}
            arrow
          >
            <Box
              component="span"
              role="img"
              aria-label={status.label}
              sx={{
                width: 24,
                height: 24,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: statusIconColor(status.color, checking)
              }}
            >
              {status.icon}
            </Box>
          </Tooltip>
          <GoChevronRight size={18} color="var(--mui-palette-action-active)" aria-hidden="true" />
        </Stack>
      </ListItemButton>
    </Paper>
  )
})

function RemoteHostDetail({
  row,
  resourceConfig,
  busy,
  doctorState,
  savedStatus,
  onBack,
  onEdit,
  onDelete,
  onTest,
  onEnvironmentSave,
  onDiscoverTools,
  environmentResetKey = 0
}: RemoteHostDetailProps & { savedStatus?: SshHostAvailabilityStatus }): React.JSX.Element {
  useUiLanguage()
  const host = row.saved
  const key = remoteDoctorTargetKey(remoteHostDoctorTarget(host.id, host.hostAlias))
  const check = remoteHostCheckPresentation(doctorState, key)
  const checking = doctorState.phase === 'running'
  const status = connectionStatus(check, checking, savedStatus)
  return (
    <Stack spacing={2.5}>
      <Box>
        <Button autoFocus startIcon={<GoArrowLeft />} onClick={onBack} sx={{ minHeight: 44 }}>
          {remoteSetupCopy.backToServers}
        </Button>
      </Box>

      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        spacing={1.5}
        sx={{ alignItems: { sm: 'center' } }}
      >
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <HostIdentity row={row} />
        </Box>
        <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', flexShrink: 0 }}>
          {host.source !== 'ssh-config' && (
            <Chip size="small" variant="outlined" label={remoteSetupCopy.legacyPhiProfile} />
          )}
          <Tooltip
            title={detailStatusTooltip(status, check, checking)}
            slotProps={statusTooltipSlotProps}
            arrow
          >
            <span>
              <IconButton
                aria-label={detailStatusAriaLabel(host.label, status, checking)}
                color={status.color}
                disabled={busy || checking}
                onClick={() => onTest(host)}
                sx={{
                  width: 44,
                  height: 44,
                  ...(checking ? { '&.Mui-disabled': { color: 'text.secondary' } } : {})
                }}
              >
                {status.icon}
              </IconButton>
            </span>
          </Tooltip>
          <Tooltip title={remoteSetupCopy.editServer} arrow>
            <span>
              <IconButton
                aria-label={remoteSetupCopy.editItem(host.label)}
                disabled={busy || checking}
                onClick={() => onEdit(host)}
                sx={{ width: 44, height: 44 }}
              >
                <GoPencil size={19} aria-hidden="true" />
              </IconButton>
            </span>
          </Tooltip>
          {host.source !== 'ssh-config' && (
            <Tooltip title={remoteSetupCopy.deleteLegacyProfile} arrow>
              <span>
                <IconButton
                  aria-label={remoteSetupCopy.deleteItem(host.label)}
                  disabled={busy || checking}
                  onClick={() => {
                    onDelete(host.id)
                    onBack()
                  }}
                  sx={{ width: 44, height: 44, color: 'text.secondary' }}
                >
                  <GoTrash size={19} aria-hidden="true" />
                </IconButton>
              </span>
            </Tooltip>
          )}
        </Stack>
      </Stack>

      <Divider />

      {onEnvironmentSave && (
        <RemoteHostEnvironmentEditor
          key={`${host.id}:${environmentResetKey}`}
          host={host}
          resourceConfig={resourceConfig}
          busy={busy || checking}
          onSave={onEnvironmentSave}
          onDiscoverTools={onDiscoverTools}
        />
      )}

      <Divider />

      <RemoteManagedEnvironmentsSection
        key={`envs:${host.id}`}
        host={host}
        disabled={busy || checking}
      />
    </Stack>
  )
}

function RemoteHostListView({
  rows,
  configLoading,
  busy,
  hostDoctorStates,
  savedAvailability,
  onReloadConfig,
  onOpenAdd,
  onSelectHost
}: {
  rows: RemoteHostRow[]
  configLoading: boolean
  busy: boolean
  hostDoctorStates: Record<string, RemoteDoctorUiState>
  savedAvailability: Record<string, SshHostAvailabilityStatus>
  onReloadConfig: () => void
  onOpenAdd: () => void
  onSelectHost: (alias: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const listRef = useRef<HTMLDivElement | null>(null)
  const listTrackRef = useRef<HTMLDivElement | null>(null)
  useAnimatedList(listRef, {
    contentRef: listTrackRef
  })

  return (
    <Stack spacing={2} sx={{ flex: 1, minHeight: 0 }}>
      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        spacing={1.5}
        sx={{ alignItems: { sm: 'center' }, flexShrink: 0 }}
      >
        <Box sx={{ flex: 1 }}>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <Typography variant="h6" sx={{ fontWeight: 750 }}>
              {remoteSetupCopy.sshServer}
            </Typography>
            <Chip size="small" label={remoteSetupCopy.serverCount(rows.length)} />
          </Stack>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            {remoteSetupCopy.serverConfigurationHelp}
          </Typography>
        </Box>
        <Stack direction="row" spacing={0.5}>
          <Tooltip
            title={
              configLoading ? remoteSetupCopy.refreshingServers : remoteSetupCopy.refreshServers
            }
            arrow
          >
            <span>
              <IconButton
                aria-label={remoteSetupCopy.refreshServers}
                disabled={configLoading}
                onClick={onReloadConfig}
                sx={{ width: 44, height: 44 }}
              >
                {configLoading ? (
                  <CircularProgress size={18} />
                ) : (
                  <GoSync size={19} aria-hidden="true" />
                )}
              </IconButton>
            </span>
          </Tooltip>
          <Tooltip title={remoteSetupCopy.addServer}>
            <span>
              <Button
                aria-label={remoteSetupCopy.addServer}
                variant="contained"
                size="small"
                startIcon={<GoPlus aria-hidden="true" />}
                disabled={busy}
                onClick={onOpenAdd}
                sx={{ minHeight: 44, px: 2 }}
              >
                {remoteSetupCopy.add}
              </Button>
            </span>
          </Tooltip>
        </Stack>
      </Stack>

      <Box
        ref={listRef}
        data-phi-animated-list="true"
        data-phi-remote-host-list-viewport="true"
        style={ANIMATED_LIST_VIEWPORT_STYLE}
        sx={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          overflowX: 'hidden',
          overflowY: 'auto',
          py: 0.5,
          px: 0.5,
          mx: -0.5,
          ...ANIMATED_LIST_VIEWPORT_SX
        }}
      >
        <Box ref={listTrackRef}>
          {configLoading && rows.length === 0 && (
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', py: 3 }}>
              <CircularProgress size={18} />
              <Typography variant="body2" color="text.secondary">
                {remoteSetupCopy.readingSshConfiguration}
              </Typography>
            </Stack>
          )}
          {!configLoading && rows.length === 0 && (
            <Box sx={{ py: 5, textAlign: 'center', borderTop: 1, borderColor: 'divider' }}>
              <GoServer size={28} color="var(--mui-palette-text-disabled)" aria-hidden="true" />
              <Typography variant="subtitle2" sx={{ mt: 1 }}>
                {remoteSetupCopy.noSshServers}
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                {remoteSetupCopy.addServerHelp}
              </Typography>
            </Box>
          )}
          {rows.length > 0 && (
            <Stack spacing={1.5} sx={{ minWidth: 0, width: '100%' }}>
              {rows.map((row) => (
                <Box key={row.alias} data-phi-animated-row="true">
                  <RemoteHostListRow
                    row={row}
                    doctorState={hostDoctorStates[row.saved.id] ?? IDLE_DOCTOR_STATE}
                    savedStatus={savedAvailability[row.saved.id]}
                    onSelect={onSelectHost}
                  />
                </Box>
              ))}
            </Stack>
          )}
        </Box>
      </Box>
    </Stack>
  )
}

export function RemoteHostProfilesPanel({
  hosts,
  openSshHosts,
  configLoading,
  configError,
  dialogOpen,
  draft,
  busy,
  error,
  hostDoctorStates,
  savedAvailability = {},
  resourceConfigs = {},
  onDraftChange,
  onOpenAdd,
  onOpenEdit,
  onCloseDialog,
  onReloadConfig,
  onSave,
  onPasswordBootstrap,
  onDelete,
  onTest,
  onEnvironmentSave,
  onDiscoverTools,
  environmentResetKey = 0,
  initialSelectedHostAlias = null
}: {
  hosts: RemoteHostProfile[]
  openSshHosts: OpenSshHost[]
  configLoading: boolean
  configError: string | null
  dialogOpen: boolean
  draft: RemoteHostDraft
  busy: boolean
  error: string | null
  hostDoctorStates: Record<string, RemoteDoctorUiState>
  savedAvailability?: Record<string, SshHostAvailabilityStatus>
  resourceConfigs?: Record<string, HostResourceStoreConfig>
  onDraftChange: (draft: RemoteHostDraft) => void
  onOpenAdd: () => void
  onOpenEdit: (host: RemoteHostProfile) => void
  onCloseDialog: () => void
  onReloadConfig: () => void
  onSave: () => void
  onPasswordBootstrap?: () => void
  onDelete: (id: string) => void
  onTest: (host: RemoteHostProfile) => void
  onEnvironmentSave?: RemoteHostDetailProps['onEnvironmentSave']
  onDiscoverTools?: RemoteHostDetailProps['onDiscoverTools']
  environmentResetKey?: number
  initialSelectedHostAlias?: string | null
}): React.JSX.Element {
  useUiLanguage()
  const rows = useMemo(() => remoteHostRows(hosts, openSshHosts), [hosts, openSshHosts])
  const [selectedHostAlias, setSelectedHostAlias] = useState<string | null>(
    initialSelectedHostAlias
  )
  const selectedRow = rows.find((row) => row.alias === selectedHostAlias)
  useAppSnackbarMessage(configError, 'warning')
  useAppSnackbarMessage(error && !dialogOpen ? localizeRemoteSetupMessage(error) : null, 'error')

  return (
    <Box sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {selectedRow ? (
        <Box sx={{ flex: 1, minHeight: 0, overflowX: 'hidden', overflowY: 'auto', pr: 0.5 }}>
          <RemoteHostDetail
            row={selectedRow}
            resourceConfig={resourceConfigs[selectedRow.saved.id]}
            busy={busy}
            error={error}
            doctorState={hostDoctorStates[selectedRow.saved.id] ?? { phase: 'idle' }}
            savedStatus={savedAvailability[selectedRow.saved.id]}
            onBack={() => setSelectedHostAlias(null)}
            onEdit={onOpenEdit}
            onDelete={onDelete}
            onTest={onTest}
            onEnvironmentSave={onEnvironmentSave}
            onDiscoverTools={onDiscoverTools}
            environmentResetKey={environmentResetKey}
          />
        </Box>
      ) : (
        <RemoteHostListView
          rows={rows}
          configLoading={configLoading}
          busy={busy}
          hostDoctorStates={hostDoctorStates}
          savedAvailability={savedAvailability}
          onReloadConfig={onReloadConfig}
          onOpenAdd={onOpenAdd}
          onSelectHost={setSelectedHostAlias}
        />
      )}

      <RemoteHostDialog
        open={dialogOpen}
        draft={draft}
        busy={busy}
        error={dialogOpen ? error : null}
        onDraftChange={onDraftChange}
        onClose={onCloseDialog}
        onSave={onSave}
        onPasswordBootstrap={onPasswordBootstrap}
      />
    </Box>
  )
}
