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

const NOTES_MAX_HEIGHT = 'min(34vh, 260px)'
/**
 * Fixed minimum footer height across idle / downloading / verifying / downloaded /
 * installing stages so clicking Download or Install never causes vertical dialog jump.
 */
const FOOTER_MIN_HEIGHT = 68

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
    <Stack
      direction="row"
      spacing={2}
      sx={{ width: '100%', alignItems: 'center' }}
      data-phi-app-update-stage="downloading"
    >
      <Stack spacing={0.75} sx={{ flex: 1, minWidth: 0 }}>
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
          <Typography
            variant="caption"
            color="warning.main"
            sx={{ lineHeight: 1.3 }}
            data-phi-app-update-retrying="true"
          >
            {appUpdateCopy.retryingProgress(state.retryAttempt, state.maxRetries)}
          </Typography>
        ) : null}
      </Stack>
      <Button
        size="small"
        onClick={onCancel}
        sx={[glassGhostButtonSx, { flexShrink: 0, whiteSpace: 'nowrap' }]}
      >
        {appUpdateCopy.cancelDownload}
      </Button>
    </Stack>
  )
}

function ReadyToInstallFooter({
  state,
  installMode,
  installing,
  onInstall
}: {
  state: AppUpdateDownloadState
  installMode: AppUpdateInstallMode
  installing: boolean
  onInstall: () => void
}): React.JSX.Element {
  const isAutoReplace = installMode === 'auto-replace'
  return (
    <Stack
      spacing={1}
      sx={{ width: '100%' }}
      data-phi-app-update-stage={installing ? 'installing' : 'downloaded'}
    >
      <Stack
        direction="row"
        spacing={1.5}
        sx={{ width: '100%', alignItems: 'center', justifyContent: 'space-between' }}
      >
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', minWidth: 0, flex: 1 }}>
          <Chip
            size="small"
            color="success"
            label={appUpdateCopy.checksumVerified}
            sx={{ flexShrink: 0, height: 22, fontSize: '0.72rem', fontWeight: 600 }}
          />
          {state.assetName ? (
            <Typography
              variant="caption"
              color="text.secondary"
              noWrap
              sx={{ fontFamily: 'var(--font-mono)', minWidth: 0, opacity: 0.85 }}
            >
              {state.assetName}
            </Typography>
          ) : null}
        </Stack>
        <Button
          variant="contained"
          disabled={installing}
          onClick={onInstall}
          sx={[
            glassPrimaryButtonSx,
            (theme) => ({
              flexShrink: 0,
              px: 2.25,
              minHeight: 36,
              whiteSpace: 'nowrap',
              '&.Mui-disabled': {
                bgcolor:
                  theme.palette.mode === 'dark'
                    ? 'rgba(255, 255, 255, 0.14)'
                    : 'rgba(23, 23, 23, 0.08)',
                color:
                  theme.palette.mode === 'dark'
                    ? 'rgba(255, 255, 255, 0.62)'
                    : 'rgba(23, 23, 23, 0.56)'
              }
            })
          ]}
        >
          {installing ? (
            <Stack direction="row" spacing={0.85} sx={{ alignItems: 'center' }}>
              <CircularProgress size={13} color="inherit" />
              <span>{appUpdateCopy.launchingInstaller}</span>
            </Stack>
          ) : isAutoReplace ? (
            appUpdateCopy.restartAndInstall
          ) : (
            appUpdateCopy.openInstallerAndQuit
          )}
        </Button>
      </Stack>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{ fontSize: '0.72rem', lineHeight: 1.45, opacity: 0.78 }}
      >
        {isAutoReplace ? appUpdateCopy.readyAutoReplaceHint : appUpdateCopy.readyOpenInstallerHint}
      </Typography>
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
    <Stack spacing={1} sx={{ width: '100%' }} data-phi-app-update-stage="error">
      <Alert severity="error" sx={{ py: 0.25, '& .MuiAlert-message': { py: 0.5 } }}>
        {localizeAppUpdateError(error) ?? appUpdateCopy.updateFailed}
      </Alert>
      <Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
        <Button size="small" onClick={onOpenGitHub} sx={glassGhostButtonSx}>
          {appUpdateCopy.downloadInBrowser}
        </Button>
        {hasAsset ? (
          <Button
            size="small"
            variant="contained"
            onClick={onStartDownload}
            sx={glassPrimaryButtonSx}
          >
            {canResume ? appUpdateCopy.continueDownload : appUpdateCopy.retryDownload}
          </Button>
        ) : null}
      </Stack>
    </Stack>
  )
}

function IdleFooter({
  state,
  asset,
  onStartDownload,
  onOpenGitHub
}: {
  state: AppUpdateDownloadState
  asset?: AppUpdateAsset
  onStartDownload: () => void
  onOpenGitHub: () => void
}): React.JSX.Element {
  return (
    <Stack
      direction="row"
      spacing={2}
      data-phi-app-update-stage="idle"
      sx={{ justifyContent: 'space-between', alignItems: 'center', width: '100%' }}
    >
      <Typography
        variant="caption"
        color="text.secondary"
        noWrap
        sx={{ fontFamily: 'var(--font-mono)', minWidth: 0 }}
      >
        {asset?.name ?? ''}
      </Typography>
      {asset ? (
        <Button
          variant="contained"
          onClick={onStartDownload}
          sx={[glassPrimaryButtonSx, { flexShrink: 0, minHeight: 36, whiteSpace: 'nowrap' }]}
        >
          {state.canResume
            ? appUpdateCopy.continueDownload
            : asset.size > 0
              ? appUpdateCopy.downloadUpdateWithSize(formatAppUpdateBytes(asset.size))
              : appUpdateCopy.downloadUpdate}
        </Button>
      ) : (
        <Button
          variant="contained"
          onClick={onOpenGitHub}
          sx={[glassPrimaryButtonSx, { flexShrink: 0, minHeight: 36, whiteSpace: 'nowrap' }]}
        >
          {appUpdateCopy.openReleasesPage}
        </Button>
      )}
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
  let content: React.JSX.Element
  if (state.stage === 'downloading') {
    content = <DownloadingFooter state={state} onCancel={onCancelDownload} />
  } else if (state.stage === 'verifying') {
    content = (
      <Stack spacing={1} sx={{ width: '100%' }} data-phi-app-update-stage="verifying">
        <Typography variant="body2">{appUpdateCopy.verifyingChecksum}</Typography>
        <LinearProgress sx={{ height: 6, borderRadius: 999 }} />
      </Stack>
    )
  } else if (state.stage === 'downloaded' || state.stage === 'installing') {
    content = (
      <ReadyToInstallFooter
        state={state}
        installMode={installMode}
        installing={state.stage === 'installing'}
        onInstall={onInstall}
      />
    )
  } else if (state.stage === 'error') {
    content = (
      <ErrorFooter
        error={state.error}
        hasAsset={Boolean(asset)}
        canResume={state.canResume}
        onStartDownload={onStartDownload}
        onOpenGitHub={onOpenGitHub}
      />
    )
  } else {
    content = (
      <IdleFooter
        state={state}
        asset={asset}
        onStartDownload={onStartDownload}
        onOpenGitHub={onOpenGitHub}
      />
    )
  }

  return (
    <Box
      data-phi-app-update-footer="true"
      sx={(theme) => ({
        width: '100%',
        minHeight: FOOTER_MIN_HEIGHT,
        pt: 1.5,
        borderTop: '1px solid',
        borderColor:
          theme.palette.mode === 'dark' ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.07)',
        display: 'flex',
        alignItems: 'center'
      })}
    >
      {content}
    </Box>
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
