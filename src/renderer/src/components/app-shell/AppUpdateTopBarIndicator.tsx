import { ButtonBase, CircularProgress, Tooltip } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import { lazy, Suspense, useEffect, useState } from 'react'

import type { AppUpdateCheck, AppUpdateDownloadState } from '../../../../shared/appUpdateTypes'
import { PhiIcons } from '../../icons'
import { appUpdateCopy } from '../../lib/appUpdateCopy'
import {
  getLatestAppUpdateCheck,
  resolveAppUpdateDialogData,
  subscribeAppUpdateCheck,
  subscribeOpenAppUpdateDialog,
  useAppUpdateDownload
} from '../../lib/appUpdateStore'
import { useUiLanguage } from '../../lib/i18n'

const LazyAppUpdateDialog = lazy(() =>
  import('../AppUpdateDialog').then((module) => ({ default: module.AppUpdateDialog }))
)

const PILL_HEIGHT_PX = 28

function pillLabel(state: AppUpdateDownloadState): string {
  switch (state.stage) {
    case 'downloading':
      return appUpdateCopy.topbarDownloading(state.percent)
    case 'verifying':
      return appUpdateCopy.verifyingShort
    case 'downloaded':
      return appUpdateCopy.topbarInstall(state.version)
    case 'installing':
      return appUpdateCopy.installingShort
    case 'error':
      return appUpdateCopy.updateFailed
    case 'idle':
      return ''
  }
}

function pillIcon(stage: AppUpdateDownloadState['stage']): React.JSX.Element | null {
  switch (stage) {
    case 'downloading':
      return <PhiIcons.action.download size={13} aria-hidden />
    case 'verifying':
    case 'installing':
      return <CircularProgress size={11} color="inherit" />
    case 'downloaded':
      return <PhiIcons.state.done size={13} aria-hidden />
    case 'error':
      return <PhiIcons.state.failed size={13} aria-hidden />
    case 'idle':
      return null
  }
}

function pillSx(stage: AppUpdateDownloadState['stage']): SxProps<Theme> {
  const tone = stage === 'downloaded' ? 'success' : stage === 'error' ? 'error' : 'info'
  return {
    height: PILL_HEIGHT_PX,
    px: 1.1,
    gap: 0.6,
    borderRadius: '999px',
    display: 'inline-flex',
    alignItems: 'center',
    fontSize: '0.75rem',
    fontWeight: 600,
    lineHeight: 1,
    whiteSpace: 'nowrap',
    pointerEvents: 'auto',
    WebkitAppRegion: 'no-drag',
    border: 1,
    color: `${tone}.main`,
    borderColor: (theme) => alpha(theme.palette[tone].main, 0.3),
    bgcolor: (theme) => alpha(theme.palette[tone].main, 0.12),
    transition: 'background-color 140ms ease',
    '&:hover': {
      bgcolor: (theme) => alpha(theme.palette[tone].main, 0.2)
    },
    '&.Mui-focus-visible': {
      outline: '2px solid',
      outlineColor: `${tone}.main`,
      outlineOffset: 1
    }
  }
}

/**
 * Compact top-bar pill and global AppUpdateDialog host so download progress and
 * verified ready-to-install actions stay visible and accessible from any view.
 */
export function AppUpdateTopBarIndicator({
  downloadStateOverride
}: {
  downloadStateOverride?: AppUpdateDownloadState
}): React.JSX.Element | null {
  useUiLanguage()
  const { downloadState: liveDownloadState } = useAppUpdateDownload()
  const downloadState = downloadStateOverride ?? liveDownloadState
  const [latestCheck, setLatestCheck] = useState<AppUpdateCheck | null>(() =>
    getLatestAppUpdateCheck()
  )
  const [dialogOpen, setDialogOpen] = useState(false)

  useEffect(() => {
    const unsubscribeCheck = subscribeAppUpdateCheck((next) => {
      if (next.status === 'available' || next.status === 'up-to-date') {
        setLatestCheck(next)
      }
    })
    const unsubscribeOpen = subscribeOpenAppUpdateDialog(() => {
      setDialogOpen(true)
    })
    return () => {
      unsubscribeCheck()
      unsubscribeOpen()
    }
  }, [])

  const label = pillLabel(downloadState)
  const showPill = Boolean(label) && downloadState.stage !== 'idle'
  if (!showPill && !dialogOpen) return null

  const dialogUpdate = resolveAppUpdateDialogData(latestCheck, downloadState)

  return (
    <>
      {showPill ? (
        <Tooltip title={appUpdateCopy.topbarTooltip}>
          <ButtonBase
            data-phi-app-update-topbar-pill={downloadState.stage}
            aria-label={label}
            onClick={() => setDialogOpen(true)}
            sx={pillSx(downloadState.stage)}
          >
            {pillIcon(downloadState.stage)}
            <span>{label}</span>
          </ButtonBase>
        </Tooltip>
      ) : null}
      {dialogOpen ? (
        <Suspense fallback={null}>
          <LazyAppUpdateDialog
            open={dialogOpen}
            update={dialogUpdate}
            downloadStateOverride={downloadStateOverride}
            onClose={() => setDialogOpen(false)}
          />
        </Suspense>
      ) : null}
    </>
  )
}
