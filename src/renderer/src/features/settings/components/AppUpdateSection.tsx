import { settingsUi } from '../lib/settingsUi'
import { AppUpdateDialog } from '../../../components/AppUpdateDialog'
import {
  getLatestAppUpdateCheck,
  publishAppUpdateCheck,
  useAppUpdateDownload
} from '../../../lib/appUpdateStore'
import { useUiLanguage } from '../../../lib/i18n'
import { Box, Button, Stack, Typography } from '@mui/material'
import { useState } from 'react'

import type { AppUpdateCheck } from '../../../../../shared/appUpdateTypes'
import { errorMessage } from '../../../../../shared/errorCodes'

function resultText(result: AppUpdateCheck): string {
  if (result.status === 'available') {
    return settingsUi.versionValueIsAvailableYouAreUsingValue(
      result.latestVersion,
      result.currentVersion
    )
  }
  if (result.status === 'up-to-date') return settingsUi.youAreUpToDateValue(result.currentVersion)
  return settingsUi.unableToCheckForUpdatesValue(result.error ?? settingsUi.unknownError)
}

/** Version and in-app update check, release notes dialog, and verified installer download. */
export function AppUpdateSection({
  initialResult = null
}: {
  initialResult?: AppUpdateCheck | null
}): React.JSX.Element {
  useUiLanguage()
  const { downloadState } = useAppUpdateDownload()
  const [checking, setChecking] = useState(false)
  const [result, setResult] = useState<AppUpdateCheck | null>(
    () => initialResult ?? getLatestAppUpdateCheck()
  )
  const [dialogOpen, setDialogOpen] = useState(false)

  const check = async (): Promise<void> => {
    setChecking(true)
    try {
      const next = await window.api.checkForAppUpdates()
      setResult(next)
      publishAppUpdateCheck(next, { userInitiated: true })
      if (next.status === 'available') {
        setDialogOpen(true)
      }
    } catch (error) {
      setResult({
        status: 'error',
        currentVersion: result?.currentVersion ?? '',
        releasesUrl: result?.releasesUrl ?? '',
        checkedAt: new Date().toISOString(),
        error: errorMessage(error)
      })
    } finally {
      setChecking(false)
    }
  }

  const isDownloadingActive =
    result?.status === 'available' &&
    downloadState.stage === 'downloading' &&
    downloadState.version === result.latestVersion

  return (
    <Box data-phi-app-update-section>
      <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
        {settingsUi.versionAndUpdates}
      </Typography>
      <Stack direction="row" spacing={1} sx={{ mt: 0.75, alignItems: 'center', flexWrap: 'wrap' }}>
        <Button size="small" variant="outlined" disabled={checking} onClick={() => void check()}>
          {checking ? settingsUi.checking2 : settingsUi.checkForUpdates}
        </Button>
        {result?.status === 'available' && (
          <Button size="small" variant="contained" onClick={() => setDialogOpen(true)}>
            {isDownloadingActive && downloadState.percent !== null
              ? `${settingsUi.download} (${downloadState.percent}%)`
              : settingsUi.download}
          </Button>
        )}
      </Stack>
      <Typography
        variant="caption"
        component="div"
        color={result?.status === 'error' ? 'error.main' : 'text.secondary'}
        sx={{ mt: 0.75 }}
      >
        {result ? resultText(result) : settingsUi.checkGitHubReleasesForNewVersionsDownloadAnd}
      </Typography>
      <AppUpdateDialog open={dialogOpen} update={result} onClose={() => setDialogOpen(false)} />
    </Box>
  )
}
