import {
  Box,
  Button,
  Chip,
  CircularProgress,
  LinearProgress,
  Stack,
  Typography
} from '@mui/material'
import { useEffect, useState } from 'react'

import type {
  AppUpdateCheck,
  AppUpdateDownloadState,
  AppUpdateInstallMode
} from '../../../../../shared/appUpdateTypes'
import { errorMessage } from '../../../../../shared/errorCodes'
import { AppUpdateDialog } from '../../../components/AppUpdateDialog'
import { appUpdateCopy, localizeAppUpdateError } from '../../../lib/appUpdateCopy'
import {
  formatAppUpdateBytesPair,
  getLatestAppUpdateCheck,
  publishAppUpdateCheck,
  resolveAppUpdateDialogData,
  subscribeAppUpdateCheck,
  useAppUpdateDownload
} from '../../../lib/appUpdateStore'
import { useUiLanguage } from '../../../lib/i18n'
import { settingsUi } from '../lib/settingsUi'

function resultText(result: AppUpdateCheck): string {
  if (result.status === 'available') {
    return settingsUi.versionValueIsAvailableYouAreUsingValue(
      result.latestVersion,
      result.currentVersion
    )
  }
  if (result.status === 'up-to-date') return settingsUi.youAreUpToDateValue(result.currentVersion)
  return settingsUi.unableToCheckForUpdatesValue(
    localizeAppUpdateError(result.error) ?? settingsUi.unknownError
  )
}

function resolveInstallButtonLabel(
  downloadState: AppUpdateDownloadState,
  result: AppUpdateCheck | null
): string {
  const mode: AppUpdateInstallMode =
    downloadState.installMode ?? result?.asset?.installMode ?? 'open-installer'
  return mode === 'auto-replace'
    ? appUpdateCopy.restartAndInstall
    : appUpdateCopy.openInstallerAndQuit
}

function hasApplicableDownloadState(
  downloadState: AppUpdateDownloadState,
  result: AppUpdateCheck | null
): boolean {
  if (downloadState.stage === 'idle') return false
  if (!result || result.status !== 'available' || !downloadState.version) return true
  return downloadState.version === result.latestVersion
}

function AppUpdateStageButtons({
  hasDownloadState,
  downloadState,
  result,
  onOpenDialog,
  onCancel,
  onInstall,
  onRetry
}: {
  hasDownloadState: boolean
  downloadState: AppUpdateDownloadState
  result: AppUpdateCheck | null
  onOpenDialog: () => void
  onCancel: () => void
  onInstall: () => void
  onRetry: () => void
}): React.JSX.Element | null {
  if (!hasDownloadState) {
    if (result?.status !== 'available') return null
    return (
      <Button size="small" variant="contained" onClick={onOpenDialog}>
        {settingsUi.download}
      </Button>
    )
  }
  if (downloadState.stage === 'downloaded') {
    return (
      <>
        <Button size="small" variant="contained" onClick={onInstall}>
          {resolveInstallButtonLabel(downloadState, result)}
        </Button>
        <Button size="small" variant="text" onClick={onOpenDialog}>
          {appUpdateCopy.viewDetails}
        </Button>
      </>
    )
  }
  if (downloadState.stage === 'downloading') {
    return (
      <>
        <Button size="small" variant="outlined" onClick={onOpenDialog}>
          {appUpdateCopy.viewProgress}
        </Button>
        <Button size="small" variant="text" onClick={onCancel}>
          {appUpdateCopy.cancelDownload}
        </Button>
      </>
    )
  }
  if (downloadState.stage === 'verifying') {
    return (
      <Button size="small" variant="text" onClick={onOpenDialog}>
        {appUpdateCopy.viewDetails}
      </Button>
    )
  }
  if (downloadState.stage === 'error') {
    return (
      <>
        <Button size="small" variant="contained" onClick={onRetry}>
          {appUpdateCopy.retryDownload}
        </Button>
        <Button size="small" variant="text" onClick={onOpenDialog}>
          {appUpdateCopy.viewDetails}
        </Button>
      </>
    )
  }
  return null
}

function DownloadedStageSummary({
  downloadState,
  fallbackVersion
}: {
  downloadState: AppUpdateDownloadState
  fallbackVersion?: string
}): React.JSX.Element {
  return (
    <Stack spacing={0.75} sx={{ mt: 0.75 }} data-phi-app-update-section-stage="downloaded">
      <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <Chip size="small" color="success" label={appUpdateCopy.checksumVerified} />
        {downloadState.assetName ? (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ fontFamily: 'var(--font-mono)' }}
          >
            {downloadState.assetName}
          </Typography>
        ) : null}
      </Stack>
      <Typography variant="caption" color="text.secondary">
        {appUpdateCopy.readyToInstallVersion(downloadState.version ?? fallbackVersion)}
      </Typography>
    </Stack>
  )
}

function DownloadingStageSummary({
  downloadState
}: {
  downloadState: AppUpdateDownloadState
}): React.JSX.Element {
  const bytesPair = formatAppUpdateBytesPair(downloadState)
  return (
    <Stack spacing={0.75} sx={{ mt: 0.75 }} data-phi-app-update-section-stage="downloading">
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
        <Typography variant="caption" color="info.main" sx={{ fontWeight: 600 }}>
          {appUpdateCopy.downloadingProgress(downloadState.percent)}
        </Typography>
        {bytesPair ? (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ fontFamily: 'var(--font-mono)' }}
          >
            {bytesPair}
          </Typography>
        ) : null}
      </Stack>
      <LinearProgress
        variant={downloadState.percent !== null ? 'determinate' : 'indeterminate'}
        value={downloadState.percent ?? undefined}
        aria-label={appUpdateCopy.updateProgressAria}
        sx={{ height: 4, borderRadius: 999, maxWidth: 360 }}
      />
    </Stack>
  )
}

function AppUpdateStageSummary({
  hasDownloadState,
  downloadState,
  result
}: {
  hasDownloadState: boolean
  downloadState: AppUpdateDownloadState
  result: AppUpdateCheck | null
}): React.JSX.Element {
  if (!hasDownloadState) {
    return (
      <Typography
        variant="caption"
        component="div"
        color={result?.status === 'error' ? 'error.main' : 'text.secondary'}
        sx={{ mt: 0.75 }}
      >
        {result ? resultText(result) : settingsUi.checkGitHubReleasesForNewVersionsDownloadAnd}
      </Typography>
    )
  }
  if (downloadState.stage === 'downloaded') {
    return (
      <DownloadedStageSummary
        downloadState={downloadState}
        fallbackVersion={result?.latestVersion}
      />
    )
  }
  if (downloadState.stage === 'downloading') {
    return <DownloadingStageSummary downloadState={downloadState} />
  }
  if (downloadState.stage === 'verifying') {
    return (
      <Stack spacing={0.75} sx={{ mt: 0.75 }} data-phi-app-update-section-stage="verifying">
        <Typography variant="caption" color="info.main" sx={{ fontWeight: 600 }}>
          {appUpdateCopy.verifyingStatus}
        </Typography>
        <LinearProgress
          aria-label={appUpdateCopy.verifyingStatus}
          sx={{ height: 4, borderRadius: 999, maxWidth: 360 }}
        />
      </Stack>
    )
  }
  if (downloadState.stage === 'installing') {
    return (
      <Stack
        direction="row"
        spacing={0.75}
        sx={{ mt: 0.75, alignItems: 'center' }}
        data-phi-app-update-section-stage="installing"
      >
        <CircularProgress size={14} />
        <Typography variant="caption" color="text.secondary">
          {appUpdateCopy.launchingInstaller}
        </Typography>
      </Stack>
    )
  }
  return (
    <Typography
      variant="caption"
      component="div"
      color="error.main"
      sx={{ mt: 0.75 }}
      data-phi-app-update-section-stage="error"
    >
      {localizeAppUpdateError(downloadState.error) ?? appUpdateCopy.updateFailed}
    </Typography>
  )
}

function createCheckErrorResult(previous: AppUpdateCheck | null, error: unknown): AppUpdateCheck {
  return {
    status: 'error',
    currentVersion: previous?.currentVersion ?? '',
    releasesUrl: previous?.releasesUrl ?? '',
    checkedAt: new Date().toISOString(),
    error: errorMessage(error)
  }
}

/** Version and in-app update check, release notes dialog, and verified installer download. */
export function AppUpdateSection({
  initialResult = null,
  downloadStateOverride
}: {
  initialResult?: AppUpdateCheck | null
  downloadStateOverride?: AppUpdateDownloadState
}): React.JSX.Element {
  useUiLanguage()
  const {
    downloadState: liveState,
    startDownload,
    cancelDownload,
    installUpdate
  } = useAppUpdateDownload()
  const downloadState = downloadStateOverride ?? liveState
  const [checking, setChecking] = useState(false)
  const [result, setResult] = useState<AppUpdateCheck | null>(
    () => initialResult ?? getLatestAppUpdateCheck()
  )
  const [dialogOpen, setDialogOpen] = useState(false)

  useEffect(() => {
    return subscribeAppUpdateCheck((next) => {
      if (next.status === 'available' || next.status === 'up-to-date') setResult(next)
    })
  }, [])

  const check = async (): Promise<void> => {
    setChecking(true)
    try {
      const next = await window.api.checkForAppUpdates()
      setResult(next)
      publishAppUpdateCheck(next, { userInitiated: true })
      if (next.status === 'available') setDialogOpen(true)
    } catch (error) {
      setResult(createCheckErrorResult(result, error))
    } finally {
      setChecking(false)
    }
  }

  const hasDownloadState = hasApplicableDownloadState(downloadState, result)

  return (
    <Box data-phi-app-update-section>
      <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
        {settingsUi.versionAndUpdates}
      </Typography>
      <Stack
        direction="row"
        spacing={1}
        useFlexGap
        sx={{ mt: 0.75, alignItems: 'center', flexWrap: 'wrap' }}
      >
        <Button size="small" variant="outlined" disabled={checking} onClick={() => void check()}>
          {checking ? settingsUi.checking2 : settingsUi.checkForUpdates}
        </Button>
        <AppUpdateStageButtons
          hasDownloadState={hasDownloadState}
          downloadState={downloadState}
          result={result}
          onOpenDialog={() => setDialogOpen(true)}
          onCancel={() => void cancelDownload()}
          onInstall={() => void installUpdate()}
          onRetry={() => void startDownload()}
        />
      </Stack>
      <AppUpdateStageSummary
        hasDownloadState={hasDownloadState}
        downloadState={downloadState}
        result={result}
      />
      <AppUpdateDialog
        open={dialogOpen}
        update={resolveAppUpdateDialogData(result, downloadState)}
        downloadStateOverride={downloadStateOverride}
        onClose={() => setDialogOpen(false)}
      />
    </Box>
  )
}
