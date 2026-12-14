import {
  alpha,
  Box,
  Button,
  Chip,
  CircularProgress,
  LinearProgress,
  Stack,
  Typography
} from '@mui/material'

import type { AppUpdateDownloadState } from '../../../../../shared/appUpdateTypes'
import { SidePanelIconTile } from '../../../components/SidePanelIconTile'
import { PhiIcons } from '../../../icons'
import { appUpdateCopy, localizeAppUpdateError } from '../../../lib/appUpdateCopy'
import { formatAppUpdateBytesPair } from '../../../lib/appUpdateStore'
import { useUiLanguage } from '../../../lib/i18n'
import { jobRowStateSx } from './BackgroundJobRow'

const APP_UPDATE_ICON_BG = '#7958D4'

function stageStatusInfo(state: AppUpdateDownloadState): { label: string; color: string } {
  switch (state.stage) {
    case 'downloading':
      return {
        label: appUpdateCopy.downloadingProgress(state.percent),
        color: 'primary.main'
      }
    case 'verifying':
      return { label: appUpdateCopy.verifyingShort, color: 'primary.main' }
    case 'downloaded':
      return { label: appUpdateCopy.readyToInstall, color: 'success.main' }
    case 'installing':
      return { label: appUpdateCopy.installingShort, color: 'primary.main' }
    case 'error':
      return { label: appUpdateCopy.updateFailed, color: 'error.main' }
    case 'idle':
      return { label: '', color: 'text.secondary' }
  }
}

function DetailsButton({ onClick }: { onClick: () => void }): React.JSX.Element {
  return (
    <Button size="small" variant="text" onClick={onClick} sx={{ minWidth: 0, px: 0.75 }}>
      {appUpdateCopy.viewDetails}
    </Button>
  )
}

function DownloadingJobBody({
  downloadState,
  onOpenDetails,
  onCancel
}: {
  downloadState: AppUpdateDownloadState
  onOpenDetails: () => void
  onCancel: () => void
}): React.JSX.Element {
  const bytesPair = formatAppUpdateBytesPair(downloadState)
  return (
    <Stack spacing={0.75} sx={{ mt: 0.75 }}>
      <LinearProgress
        variant={downloadState.percent !== null ? 'determinate' : 'indeterminate'}
        value={downloadState.percent ?? undefined}
        aria-label={appUpdateCopy.updateProgressAria}
        sx={{ height: 4, borderRadius: 999 }}
      />
      <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
        <Typography
          variant="caption"
          color="text.secondary"
          noWrap
          sx={{ flex: 1, minWidth: 0, fontFamily: 'var(--font-mono)' }}
        >
          {bytesPair || appUpdateCopy.downloadingProgress(downloadState.percent)}
        </Typography>
        <DetailsButton onClick={onOpenDetails} />
        <Button size="small" variant="outlined" onClick={onCancel} sx={{ minWidth: 0, px: 0.9 }}>
          {appUpdateCopy.cancelDownload}
        </Button>
      </Stack>
    </Stack>
  )
}

function DownloadedJobBody({
  downloadState,
  onOpenDetails,
  onInstall
}: {
  downloadState: AppUpdateDownloadState
  onOpenDetails: () => void
  onInstall: () => void
}): React.JSX.Element {
  const installLabel =
    downloadState.installMode === 'auto-replace'
      ? appUpdateCopy.restartAndInstall
      : appUpdateCopy.openInstallerAndQuit
  return (
    <Stack spacing={0.75} sx={{ mt: 0.75 }}>
      <Box>
        <Chip size="small" color="success" label={appUpdateCopy.checksumVerified} />
      </Box>
      <Stack
        direction="row"
        spacing={0.75}
        useFlexGap
        sx={{ alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap' }}
      >
        <DetailsButton onClick={onOpenDetails} />
        <Button size="small" variant="contained" onClick={onInstall}>
          {installLabel}
        </Button>
      </Stack>
    </Stack>
  )
}

function AppUpdateJobBody({
  downloadState,
  onOpenDetails,
  onCancel,
  onInstall,
  onRetry
}: {
  downloadState: AppUpdateDownloadState
  onOpenDetails: () => void
  onCancel: () => void
  onInstall: () => void
  onRetry: () => void
}): React.JSX.Element | null {
  if (downloadState.stage === 'downloading') {
    return (
      <DownloadingJobBody
        downloadState={downloadState}
        onOpenDetails={onOpenDetails}
        onCancel={onCancel}
      />
    )
  }
  if (downloadState.stage === 'verifying') {
    return (
      <Stack spacing={0.75} sx={{ mt: 0.75 }}>
        <LinearProgress
          aria-label={appUpdateCopy.verifyingSha256}
          sx={{ height: 4, borderRadius: 999 }}
        />
        <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
          <Typography variant="caption" color="text.secondary" noWrap sx={{ flex: 1, minWidth: 0 }}>
            {appUpdateCopy.verifyingSha256}
          </Typography>
          <DetailsButton onClick={onOpenDetails} />
        </Stack>
      </Stack>
    )
  }
  if (downloadState.stage === 'downloaded') {
    return (
      <DownloadedJobBody
        downloadState={downloadState}
        onOpenDetails={onOpenDetails}
        onInstall={onInstall}
      />
    )
  }
  if (downloadState.stage === 'installing') {
    return (
      <Stack direction="row" spacing={0.75} sx={{ mt: 0.75, alignItems: 'center' }}>
        <CircularProgress size={14} />
        <Typography variant="caption" color="text.secondary">
          {appUpdateCopy.launchingInstaller}
        </Typography>
      </Stack>
    )
  }
  if (downloadState.stage === 'error') {
    return (
      <Stack spacing={0.75} sx={{ mt: 0.75 }}>
        <Typography variant="caption" color="error.main" sx={{ wordBreak: 'break-word' }}>
          {localizeAppUpdateError(downloadState.error) ?? appUpdateCopy.updateFailed}
        </Typography>
        <Stack direction="row" spacing={0.75} sx={{ justifyContent: 'flex-end' }}>
          <DetailsButton onClick={onOpenDetails} />
          <Button size="small" variant="outlined" onClick={onRetry} sx={{ minWidth: 0, px: 0.9 }}>
            {appUpdateCopy.retry}
          </Button>
        </Stack>
      </Stack>
    )
  }
  return null
}

/** Native Background Jobs card tracking an active, verified, or failed Phi application update. */
export function AppUpdateJobRow({
  downloadState,
  onOpenDetails,
  onCancel,
  onInstall,
  onRetry
}: {
  downloadState: AppUpdateDownloadState
  onOpenDetails: () => void
  onCancel: () => void
  onInstall: () => void
  onRetry: () => void
}): React.JSX.Element | null {
  useUiLanguage()
  if (downloadState.stage === 'idle') return null

  const title = downloadState.version
    ? `Phi v${downloadState.version}`
    : appUpdateCopy.phiUpdateTitle
  const status = stageStatusInfo(downloadState)

  const isActiveStage =
    downloadState.stage === 'downloading' ||
    downloadState.stage === 'verifying' ||
    downloadState.stage === 'installing'
  const cardStateSx = isActiveStage
    ? jobRowStateSx('running')
    : downloadState.stage === 'error'
      ? jobRowStateSx('error')
      : null

  return (
    <Box
      data-phi-app-update-job-row={downloadState.stage}
      sx={[
        (theme) => ({
          borderRadius: 1.25,
          px: 1,
          py: 0.55,
          mb: 0.5,
          bgcolor:
            downloadState.stage === 'downloaded'
              ? alpha(theme.palette.success.main, theme.palette.mode === 'dark' ? 0.14 : 0.07)
              : 'transparent',
          minWidth: 0
        }),
        ...(cardStateSx ? [cardStateSx] : [])
      ]}
    >
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', minWidth: 0 }}>
        <SidePanelIconTile
          data-phi-background-job-icon="app-update"
          backgroundColor={APP_UPDATE_ICON_BG}
          size={24}
        >
          <PhiIcons.state.launching size={14} />
        </SidePanelIconTile>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', minWidth: 0 }}>
            <Typography
              variant="body2"
              noWrap
              sx={{ minWidth: 0, flex: 1, fontSize: '0.82rem', lineHeight: 1.22, fontWeight: 600 }}
              title={title}
            >
              {title}
            </Typography>
            <Typography variant="caption" noWrap sx={{ flexShrink: 0, color: status.color }}>
              {status.label}
            </Typography>
          </Stack>
          {downloadState.assetName ? (
            <Typography
              variant="caption"
              color="text.secondary"
              component="div"
              title={downloadState.assetName}
              noWrap
              sx={{ fontFamily: 'var(--font-mono)', fontSize: '0.7rem', lineHeight: 1.2 }}
            >
              {downloadState.assetName}
            </Typography>
          ) : null}
        </Box>
      </Stack>
      <AppUpdateJobBody
        downloadState={downloadState}
        onOpenDetails={onOpenDetails}
        onCancel={onCancel}
        onInstall={onInstall}
        onRetry={onRetry}
      />
    </Box>
  )
}
