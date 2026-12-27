import {
  Box,
  Button,
  Chip,
  CircularProgress,
  FormControl,
  InputLabel,
  LinearProgress,
  MenuItem,
  Select,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import * as ReactModule from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'

import {
  DEFAULT_APP_UPDATE_CUSTOM_MIRROR_URL,
  DEFAULT_APP_UPDATE_SOURCE
} from '../../../../../shared/appSettingsTypes'
import {
  normalizeAppUpdateCustomMirrorUrl,
  type AppUpdateCheck,
  type AppUpdateDownloadState,
  type AppUpdateInstallMode,
  type AppUpdateSourceMode
} from '../../../../../shared/appUpdateTypes'
import { formatUserFacingError } from '../../../lib/userFacingError'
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

const safeMemo: typeof ReactModule.memo =
  typeof ReactModule.memo === 'function'
    ? ReactModule.memo
    : (((component: unknown) => component) as typeof ReactModule.memo)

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

const AppUpdateStageButtons = safeMemo(function AppUpdateStageButtons({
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
    const canResumeIdle =
      downloadState.canResume &&
      (!downloadState.version || downloadState.version === result.latestVersion)
    return (
      <Button size="small" variant="contained" onClick={onOpenDialog}>
        {canResumeIdle ? appUpdateCopy.continueDownload : settingsUi.download}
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
          {downloadState.canResume ? appUpdateCopy.continueDownload : appUpdateCopy.retryDownload}
        </Button>
        <Button size="small" variant="text" onClick={onOpenDialog}>
          {appUpdateCopy.viewDetails}
        </Button>
      </>
    )
  }
  return null
})

const DownloadedStageSummary = safeMemo(function DownloadedStageSummary({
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
})

const DownloadingStageSummary = safeMemo(function DownloadingStageSummary({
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
      {downloadState.retryAttempt && downloadState.maxRetries ? (
        <Typography variant="caption" color="warning.main">
          {appUpdateCopy.retryingProgress(downloadState.retryAttempt, downloadState.maxRetries)}
        </Typography>
      ) : null}
    </Stack>
  )
})

const AppUpdateStageSummary = safeMemo(function AppUpdateStageSummary({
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
})

/**
 * Isolated update-source & custom-mirror form subtree so high-frequency download progress ticks
 * do not re-render mirror inputs and keystrokes in the mirror URL input do not re-render download
 * progress bars or the release-notes dialog.
 */
const AppUpdateSourceConfigSection = safeMemo(function AppUpdateSourceConfigSection({
  active,
  initialUpdateSource,
  initialCustomMirrorUrl
}: {
  active: boolean
  initialUpdateSource: AppUpdateSourceMode
  initialCustomMirrorUrl: string
}): React.JSX.Element {
  useUiLanguage()
  const [updateSource, setUpdateSource] = useState<AppUpdateSourceMode>(initialUpdateSource)
  const [customMirrorInput, setCustomMirrorInput] = useState(initialCustomMirrorUrl)
  const [customMirrorError, setCustomMirrorError] = useState<string | null>(null)
  const [savingSource, setSavingSource] = useState(false)
  const settingsHydratedRef = useRef(false)

  useEffect(() => {
    if (!active || settingsHydratedRef.current) return
    const api = typeof window === 'undefined' ? undefined : window.api
    if (typeof api?.getAppSettings !== 'function') return
    let mounted = true
    void api
      .getAppSettings()
      .then((settings) => {
        if (!mounted) return
        settingsHydratedRef.current = true
        setUpdateSource(settings.appUpdateSource ?? DEFAULT_APP_UPDATE_SOURCE)
        setCustomMirrorInput(
          settings.appUpdateCustomMirrorUrl ?? DEFAULT_APP_UPDATE_CUSTOM_MIRROR_URL
        )
      })
      .catch(() => undefined)
    return () => {
      mounted = false
    }
  }, [active])

  const handleSourceChange = useCallback(async (nextSource: AppUpdateSourceMode): Promise<void> => {
    setUpdateSource(nextSource)
    setCustomMirrorError(null)
    const api = typeof window === 'undefined' ? undefined : window.api
    if (typeof api?.updateAppSettings !== 'function') return
    setSavingSource(true)
    try {
      const saved = await api.updateAppSettings({ appUpdateSource: nextSource })
      setUpdateSource(saved.appUpdateSource ?? DEFAULT_APP_UPDATE_SOURCE)
    } catch (error) {
      setCustomMirrorError(formatUserFacingError(error))
    } finally {
      setSavingSource(false)
    }
  }, [])

  const handleSaveCustomMirror = useCallback(async (): Promise<void> => {
    const normalized = normalizeAppUpdateCustomMirrorUrl(customMirrorInput)
    if (normalized === null) {
      setCustomMirrorError(appUpdateCopy.customMirrorUrlInvalid)
      return
    }
    setCustomMirrorError(null)
    const api = typeof window === 'undefined' ? undefined : window.api
    if (typeof api?.updateAppSettings !== 'function') return
    setSavingSource(true)
    try {
      const saved = await api.updateAppSettings({
        appUpdateSource: 'custom',
        appUpdateCustomMirrorUrl: normalized
      })
      setUpdateSource(saved.appUpdateSource ?? DEFAULT_APP_UPDATE_SOURCE)
      setCustomMirrorInput(saved.appUpdateCustomMirrorUrl ?? DEFAULT_APP_UPDATE_CUSTOM_MIRROR_URL)
    } catch (error) {
      setCustomMirrorError(formatUserFacingError(error))
    } finally {
      setSavingSource(false)
    }
  }, [customMirrorInput])

  return (
    <Stack spacing={1} sx={{ mt: 1.5, maxWidth: 420 }} data-phi-app-update-source-config>
      <FormControl size="small" fullWidth disabled={savingSource}>
        <InputLabel id="app-update-source-label">{appUpdateCopy.updateSourceLabel}</InputLabel>
        <Select
          labelId="app-update-source-label"
          label={appUpdateCopy.updateSourceLabel}
          value={updateSource}
          onChange={(event) => void handleSourceChange(event.target.value as AppUpdateSourceMode)}
        >
          <MenuItem value="auto">{appUpdateCopy.updateSourceAuto}</MenuItem>
          <MenuItem value="official-mirror">{appUpdateCopy.updateSourceOfficialMirror}</MenuItem>
          <MenuItem value="github">{appUpdateCopy.updateSourceGithub}</MenuItem>
          <MenuItem value="custom">{appUpdateCopy.updateSourceCustom}</MenuItem>
        </Select>
      </FormControl>
      {updateSource === 'custom' ? (
        <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start' }}>
          <TextField
            size="small"
            fullWidth
            disabled={savingSource}
            label={appUpdateCopy.customMirrorUrlLabel}
            placeholder={appUpdateCopy.customMirrorUrlPlaceholder}
            value={customMirrorInput}
            error={Boolean(customMirrorError)}
            helperText={customMirrorError ?? appUpdateCopy.customMirrorUrlHint}
            onChange={(event) => {
              setCustomMirrorInput(event.target.value)
              setCustomMirrorError((prev) => (prev ? null : prev))
            }}
          />
          <Button
            size="small"
            variant="outlined"
            disabled={savingSource}
            onClick={() => void handleSaveCustomMirror()}
            sx={{ mt: 0.5, flexShrink: 0 }}
          >
            {appUpdateCopy.saveMirror}
          </Button>
        </Stack>
      ) : null}
    </Stack>
  )
})

function createCheckErrorResult(previous: AppUpdateCheck | null, error: unknown): AppUpdateCheck {
  return {
    status: 'error',
    currentVersion: previous?.currentVersion ?? '',
    releasesUrl: previous?.releasesUrl ?? '',
    checkedAt: new Date().toISOString(),
    error: formatUserFacingError(error)
  }
}

/** Version and in-app update check, release notes dialog, and verified installer download. */
export const AppUpdateSection = safeMemo(function AppUpdateSection({
  active = true,
  initialResult = null,
  downloadStateOverride,
  initialUpdateSource = DEFAULT_APP_UPDATE_SOURCE,
  initialCustomMirrorUrl = DEFAULT_APP_UPDATE_CUSTOM_MIRROR_URL,
  autoCheckRequestId = 0
}: {
  active?: boolean
  initialResult?: AppUpdateCheck | null
  downloadStateOverride?: AppUpdateDownloadState
  initialUpdateSource?: AppUpdateSourceMode
  initialCustomMirrorUrl?: string
  autoCheckRequestId?: number
}): React.JSX.Element {
  useUiLanguage()
  const sectionRef = useRef<HTMLDivElement | null>(null)
  const handledAutoCheckIdRef = useRef(0)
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
  const resultRef = useRef<AppUpdateCheck | null>(result)
  resultRef.current = result
  const [dialogOpen, setDialogOpen] = useState(false)

  useEffect(() => {
    return subscribeAppUpdateCheck((next) => {
      if (next.status === 'available' || next.status === 'up-to-date') setResult(next)
    })
  }, [])

  const check = useCallback(async (): Promise<void> => {
    setChecking(true)
    try {
      const next = await window.api.checkForAppUpdates()
      setResult(next)
      publishAppUpdateCheck(next, { userInitiated: true })
      if (next.status === 'available') setDialogOpen(true)
    } catch (error) {
      setResult(createCheckErrorResult(resultRef.current, error))
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    if (!autoCheckRequestId || handledAutoCheckIdRef.current === autoCheckRequestId) return
    handledAutoCheckIdRef.current = autoCheckRequestId
    sectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    if (!checking) {
      queueMicrotask(() => {
        void check()
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoCheckRequestId])

  const handleOpenDialog = useCallback((): void => {
    setDialogOpen(true)
  }, [])

  const handleCloseDialog = useCallback((): void => {
    setDialogOpen(false)
  }, [])

  const handleCancelDownload = useCallback((): void => {
    void cancelDownload()
  }, [cancelDownload])

  const handleInstallUpdate = useCallback((): void => {
    void installUpdate()
  }, [installUpdate])

  const handleRetryDownload = useCallback((): void => {
    void startDownload()
  }, [startDownload])

  const hasDownloadState = hasApplicableDownloadState(downloadState, result)

  return (
    <Box ref={sectionRef} data-phi-app-update-section>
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
          onOpenDialog={handleOpenDialog}
          onCancel={handleCancelDownload}
          onInstall={handleInstallUpdate}
          onRetry={handleRetryDownload}
        />
      </Stack>
      <AppUpdateStageSummary
        hasDownloadState={hasDownloadState}
        downloadState={downloadState}
        result={result}
      />
      <AppUpdateSourceConfigSection
        active={active}
        initialUpdateSource={initialUpdateSource}
        initialCustomMirrorUrl={initialCustomMirrorUrl}
      />
      <AppUpdateDialog
        open={dialogOpen}
        update={resolveAppUpdateDialogData(result, downloadState)}
        downloadStateOverride={downloadStateOverride}
        onClose={handleCloseDialog}
      />
    </Box>
  )
})
