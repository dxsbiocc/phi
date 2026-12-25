import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  LinearProgress,
  Stack,
  Typography
} from '@mui/material'

import type {
  AppUpdateAsset,
  AppUpdateCheck,
  AppUpdateDownloadState,
  AppUpdateInstallMode,
  AppUpdateSourceId
} from '../../../shared/appUpdateTypes'
import { MessageIcon } from '../features/messages/components/MessageIcon'
import { messageAccentColor } from '../features/messages/lib/messages'
import { appUpdateCopy, localizeAppUpdateError } from '../lib/appUpdateCopy'
import {
  formatAppUpdateBytes,
  formatAppUpdateProgressText,
  useAppUpdateDownload
} from '../lib/appUpdateStore'
import { getUiLocale, useUiLanguage } from '../lib/i18n'
import MarkdownContent from './MarkdownContent'
import { MinimalGlassDialog } from './MinimalGlassDialog'
import {
  glassGhostButtonSx,
  glassInsetSurfaceSx,
  glassPrimaryButtonSx
} from '../lib/minimalGlassStyles'
import { OverlayScroll } from './OverlayScroll'

const NOTES_MAX_HEIGHT = 'min(46vh, 420px)'

function formatPublishedDate(publishedAt: string | undefined, locale: string): string | null {
  if (!publishedAt) return null
  const parsed = new Date(publishedAt)
  if (Number.isNaN(parsed.getTime())) return null
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    }).format(parsed)
  } catch {
    return publishedAt.slice(0, 10)
  }
}

function resolveActiveState(
  state: AppUpdateDownloadState,
  version: string | undefined
): AppUpdateDownloadState {
  if (version && (!state.version || state.version === version)) {
    if (state.stage !== 'idle' || state.canResume) return state
  }
  return { stage: 'idle', downloadedBytes: 0, totalBytes: 0, percent: null }
}

function AppUpdateNotesSection({
  releaseNotes,
  onOpenGitHub
}: {
  releaseNotes?: string
  onOpenGitHub: () => void
}): React.JSX.Element {
  return (
    <Box>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 1 }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 600, flex: 1 }}>
          {appUpdateCopy.whatsNew}
        </Typography>
        <Button size="small" variant="text" onClick={onOpenGitHub} sx={glassGhostButtonSx}>
          {appUpdateCopy.viewOnGitHub}
        </Button>
      </Stack>
      <Box sx={glassInsetSurfaceSx}>
        {releaseNotes ? (
          <OverlayScroll
            sx={{ maxHeight: NOTES_MAX_HEIGHT }}
            contentSx={{ overscrollBehavior: 'contain' }}
          >
            <Box
              sx={{
                px: 2,
                py: 1.75,
                fontSize: '0.875rem',
                lineHeight: 1.55,
                '& > :first-of-type': { mt: 0 },
                '& > :last-of-type': { mb: 0 }
              }}
            >
              <MarkdownContent text={releaseNotes} />
            </Box>
          </OverlayScroll>
        ) : (
          <Box sx={{ px: 2, py: 1.5 }}>
            <Typography variant="body2" color="text.secondary">
              {appUpdateCopy.noReleaseNotes}
            </Typography>
          </Box>
        )}
      </Box>
    </Box>
  )
}

function sourceChipLabel(source: AppUpdateSourceId): string {
  if (source === 'official-mirror') return appUpdateCopy.sourceTagOfficialMirror
  if (source === 'custom') return appUpdateCopy.sourceTagCustom
  return appUpdateCopy.sourceTagGithub
}

function DownloadingFooter({
  state,
  onCancel
}: {
  state: AppUpdateDownloadState
  onCancel: () => void
}): React.JSX.Element {
  const label = state.assetName
    ? appUpdateCopy.downloadingAsset(state.assetName)
    : appUpdateCopy.downloadingGeneric
  return (
    <Stack spacing={1} sx={{ width: '100%' }} data-phi-app-update-stage="downloading">
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
        <Typography variant="body2" sx={{ flex: 1, minWidth: 0 }} noWrap>
          {label}
        </Typography>
        {state.activeSource ? (
          <Chip size="small" variant="outlined" label={sourceChipLabel(state.activeSource)} />
        ) : null}
        <Typography
          variant="caption"
          color="text.secondary"
          sx={{ fontFamily: 'var(--font-mono)', flexShrink: 0 }}
        >
          {formatAppUpdateProgressText(state)}
        </Typography>
      </Stack>
      <LinearProgress
        variant={state.percent !== null ? 'determinate' : 'indeterminate'}
        value={state.percent ?? undefined}
        sx={{ height: 6, borderRadius: 999 }}
      />
      {state.retryAttempt && state.maxRetries ? (
        <Typography variant="caption" color="warning.main" data-phi-app-update-retrying="true">
          {appUpdateCopy.retryingProgress(state.retryAttempt, state.maxRetries)}
        </Typography>
      ) : null}
      <Stack direction="row" sx={{ justifyContent: 'flex-end' }}>
        <Button size="small" onClick={onCancel} sx={glassGhostButtonSx}>
          {appUpdateCopy.cancelDownload}
        </Button>
      </Stack>
    </Stack>
  )
}

function DownloadedFooter({
  state,
  installMode,
  onInstall
}: {
  state: AppUpdateDownloadState
  installMode: AppUpdateInstallMode
  onInstall: () => void
}): React.JSX.Element {
  const isAutoReplace = installMode === 'auto-replace'
  return (
    <Stack spacing={1.25} sx={{ width: '100%' }} data-phi-app-update-stage="downloaded">
      <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <Chip size="small" color="success" label={appUpdateCopy.checksumVerified} />
        {state.assetName ? (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ fontFamily: 'var(--font-mono)' }}
          >
            {state.assetName}
          </Typography>
        ) : null}
      </Stack>
      <Typography variant="caption" color="text.secondary">
        {isAutoReplace ? appUpdateCopy.readyAutoReplaceHint : appUpdateCopy.readyOpenInstallerHint}
      </Typography>
      <Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
        <Button variant="contained" onClick={onInstall} sx={glassPrimaryButtonSx}>
          {isAutoReplace ? appUpdateCopy.restartAndInstall : appUpdateCopy.openInstallerAndQuit}
        </Button>
      </Stack>
    </Stack>
  )
}

function ErrorFooter({
  error,
  hasAsset,
  canResume,
  onStartDownload,
  onOpenGitHub
}: {
  error?: string
  hasAsset: boolean
  canResume?: boolean
  onStartDownload: () => void
  onOpenGitHub: () => void
}): React.JSX.Element {
  return (
    <Stack spacing={1.25} sx={{ width: '100%' }} data-phi-app-update-stage="error">
      <Alert severity="error">{localizeAppUpdateError(error) ?? appUpdateCopy.updateFailed}</Alert>
      <Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
        <Button onClick={onOpenGitHub} sx={glassGhostButtonSx}>
          {appUpdateCopy.downloadInBrowser}
        </Button>
        {hasAsset ? (
          <Button variant="contained" onClick={onStartDownload} sx={glassPrimaryButtonSx}>
            {canResume ? appUpdateCopy.continueDownload : appUpdateCopy.retryDownload}
          </Button>
        ) : null}
      </Stack>
    </Stack>
  )
}

function AppUpdateFooter({
  state,
  asset,
  installMode,
  onStartDownload,
  onCancelDownload,
  onInstall,
  onOpenGitHub
}: {
  state: AppUpdateDownloadState
  asset?: AppUpdateAsset
  installMode: AppUpdateInstallMode
  onStartDownload: () => void
  onCancelDownload: () => void
  onInstall: () => void
  onOpenGitHub: () => void
}): React.JSX.Element {
  if (state.stage === 'downloading') {
    return <DownloadingFooter state={state} onCancel={onCancelDownload} />
  }
  if (state.stage === 'verifying') {
    return (
      <Stack spacing={1} sx={{ width: '100%' }} data-phi-app-update-stage="verifying">
        <Typography variant="body2">{appUpdateCopy.verifyingChecksum}</Typography>
        <LinearProgress sx={{ height: 6, borderRadius: 999 }} />
      </Stack>
    )
  }
  if (state.stage === 'downloaded') {
    return <DownloadedFooter state={state} installMode={installMode} onInstall={onInstall} />
  }
  if (state.stage === 'installing') {
    return (
      <Stack
        direction="row"
        spacing={1.25}
        data-phi-app-update-stage="installing"
        sx={{ alignItems: 'center', justifyContent: 'flex-end', width: '100%' }}
      >
        <CircularProgress size={16} />
        <Typography variant="body2">{appUpdateCopy.launchingInstaller}</Typography>
      </Stack>
    )
  }
  if (state.stage === 'error') {
    return (
      <ErrorFooter
        error={state.error}
        hasAsset={Boolean(asset)}
        canResume={state.canResume}
        onStartDownload={onStartDownload}
        onOpenGitHub={onOpenGitHub}
      />
    )
  }
  return (
    <Stack
      direction="row"
      spacing={1}
      data-phi-app-update-stage="idle"
      sx={{ justifyContent: 'flex-end', alignItems: 'center', width: '100%' }}
    >
      {asset ? (
        <Button variant="contained" onClick={onStartDownload} sx={glassPrimaryButtonSx}>
          {state.canResume
            ? appUpdateCopy.continueDownload
            : asset.size > 0
              ? appUpdateCopy.downloadUpdateWithSize(formatAppUpdateBytes(asset.size))
              : appUpdateCopy.downloadUpdate}
        </Button>
      ) : (
        <Button variant="contained" onClick={onOpenGitHub} sx={glassPrimaryButtonSx}>
          {appUpdateCopy.openReleasesPage}
        </Button>
      )}
    </Stack>
  )
}

export function AppUpdateDialog({
  open,
  update,
  downloadStateOverride,
  onClose
}: {
  open: boolean
  update: AppUpdateCheck | null
  downloadStateOverride?: AppUpdateDownloadState
  onClose: () => void
}): React.JSX.Element {
  useUiLanguage()
  const {
    downloadState: liveDownloadState,
    startDownload,
    cancelDownload,
    installUpdate
  } = useAppUpdateDownload()
  const activeState = resolveActiveState(
    downloadStateOverride ?? liveDownloadState,
    update?.latestVersion
  )
  const asset = update?.asset
  const installMode = activeState.installMode ?? asset?.installMode ?? 'manual'
  const isAvailable = update !== null && update.status === 'available'
  const publishedDate = isAvailable ? formatPublishedDate(update.publishedAt, getUiLocale()) : null
  const title = isAvailable ? (update.releaseTitle ?? `Phi v${update.latestVersion ?? ''}`) : ''
  const versionChipLabel = isAvailable
    ? update.currentVersion
      ? `${update.currentVersion} → ${update.latestVersion ?? ''}`
      : `v${update.latestVersion ?? ''}`
    : ''

  const openReleasesInBrowser = (): void => {
    if (!update?.releasesUrl) return
    void window.api?.openAppReleasesPage?.(update.releasesUrl).catch(() => undefined)
  }

  return (
    <MinimalGlassDialog
      open={open && isAvailable}
      onClose={onClose}
      maxWidth={680}
      accentColor={messageAccentColor('app-update')}
      closeLabel={appUpdateCopy.close}
      eyebrow={isAvailable ? appUpdateCopy.applicationUpdate : undefined}
      headerIcon={isAvailable ? <MessageIcon kind="app-update" size={40} /> : null}
      title={isAvailable ? title : undefined}
      description={isAvailable ? appUpdateCopy.dataPreservedNotice : undefined}
      headerMeta={
        isAvailable ? (
          <Stack
            direction="row"
            spacing={1}
            useFlexGap
            sx={{ alignItems: 'center', flexWrap: 'wrap' }}
          >
            <Chip
              size="small"
              color="primary"
              variant="outlined"
              label={versionChipLabel}
              sx={{ fontFamily: 'var(--font-mono)' }}
            />
            {publishedDate ? (
              <Typography variant="caption" color="text.secondary">
                {publishedDate}
              </Typography>
            ) : null}
          </Stack>
        ) : undefined
      }
      dialogProps={{ 'data-phi-app-update-dialog': 'true' } as Record<string, string>}
      footer={
        isAvailable ? (
          <AppUpdateFooter
            state={activeState}
            asset={asset}
            installMode={installMode}
            onStartDownload={() => void startDownload()}
            onCancelDownload={() => void cancelDownload()}
            onInstall={() => void installUpdate()}
            onOpenGitHub={openReleasesInBrowser}
          />
        ) : undefined
      }
    >
      {isAvailable ? (
        <AppUpdateNotesSection
          releaseNotes={update.releaseNotes}
          onOpenGitHub={openReleasesInBrowser}
        />
      ) : null}
    </MinimalGlassDialog>
  )
}
