import { useUiLanguage } from '../../../lib/i18n'
import { remoteSetupCopy } from '../lib/remoteSetupCopy'
import { wrapperCopy } from '../lib/wrapperCopy'
import { Box, Button, Typography } from '@mui/material'
import { alpha, useTheme } from '@mui/material/styles'

import { PhiIcons } from '../../../icons'
import type { Project, ProjectRemoteConnection } from '../../../types'
import { useWrapperExecutionTargetController } from '../hooks/useWrapperExecutionTargetController'
import { RemoteNextflowInstallDialog } from './RemoteNextflowInstallDialog'
import { WrapperExecutionTargetDialog } from './WrapperExecutionTargetDialog'

const ServerIcon = PhiIcons.settings.remoteExecution

interface Props {
  project: Project
  busy?: boolean
  compact?: boolean
  onUpdateRemoteConnection?: Parameters<
    typeof useWrapperExecutionTargetController
  >[0]['onUpdateRemoteConnection']
  onUpdateRemoteDefaults?: Parameters<
    typeof useWrapperExecutionTargetController
  >[0]['onUpdateRemoteDefaults']
  onOpenRemoteSettings?: () => void
  onSaved?: () => void
}

function schedulerLabel(scheduler: string | undefined): string | null {
  switch (scheduler) {
    case 'slurm':
      return 'Slurm'
    case 'pbspro':
      return 'PBS Pro'
    case 'pbs':
      return 'PBS'
    case 'lsf':
      return 'LSF'
    case 'sge':
      return 'SGE'
    case 'local':
      return wrapperCopy.directServer
    default:
      return null
  }
}

function runtimeLabel(runtime: string | undefined): string | null {
  switch (runtime) {
    case 'singularity':
      return 'Singularity'
    case 'apptainer':
      return 'Apptainer'
    case 'docker':
      return 'Docker'
    case 'conda':
      return 'Conda'
    case 'auto':
      return wrapperCopy.executionAutoDetect
    default:
      return null
  }
}

function StatusPill({
  label,
  tone = 'neutral'
}: {
  label: string
  tone?: 'neutral' | 'primary'
}): React.JSX.Element {
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const isPrimary = tone === 'primary'
  return (
    <Box
      component="span"
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        px: 0.85,
        py: 0.2,
        borderRadius: 0.75,
        fontSize: '0.72rem',
        fontWeight: isPrimary ? 600 : 500,
        lineHeight: 1.35,
        color: isPrimary ? 'primary.main' : 'text.primary',
        bgcolor: isPrimary
          ? alpha(theme.palette.primary.main, isDark ? 0.16 : 0.1)
          : alpha(theme.palette.text.primary, isDark ? 0.1 : 0.06)
      }}
    >
      {label}
    </Box>
  )
}

function Trigger({
  project,
  busy,
  compact,
  configured,
  isRemoteProject,
  onOpen
}: {
  project: Project
  busy: boolean
  compact: boolean
  configured?: ProjectRemoteConnection
  isRemoteProject: boolean
  onOpen: () => void
}): React.JSX.Element {
  useUiLanguage()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const configuredLabel = configured?.label

  const buttonLabel = isRemoteProject
    ? remoteSetupCopy.wrapperExecutionMode
    : configuredLabel
      ? compact
        ? remoteSetupCopy.serverTarget(configuredLabel)
        : remoteSetupCopy.remoteTarget(configuredLabel)
      : compact
        ? remoteSetupCopy.selectServer
        : remoteSetupCopy.configureRemoteExecution

  if (compact) {
    return (
      <Button
        size="small"
        variant="outlined"
        startIcon={<ServerIcon fontSize="small" />}
        disabled={busy}
        onClick={onOpen}
      >
        {buttonLabel}
      </Button>
    )
  }

  const primaryBadge = isRemoteProject
    ? (project.remoteHostAlias ?? configuredLabel ?? remoteSetupCopy.remote)
    : wrapperCopy.executionLocalDefault
  const optionalRemoteBadge =
    !isRemoteProject && configuredLabel ? remoteSetupCopy.serverTarget(configuredLabel) : null
  const scheduler = schedulerLabel(configured?.hpc?.scheduler)
  const runtime = runtimeLabel(configured?.hpc?.runtime)

  return (
    <Box
      data-phi-wrapper-execution-strip="true"
      sx={{
        px: 1.75,
        py: 1.25,
        borderRadius: 1.5,
        border: '1px solid',
        borderColor: 'divider',
        bgcolor: alpha(theme.palette.text.primary, isDark ? 0.04 : 0.02),
        display: 'flex',
        flexDirection: { xs: 'column', sm: 'row' },
        alignItems: { xs: 'flex-start', sm: 'center' },
        justifyContent: 'space-between',
        gap: 1.5
      }}
    >
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Box
          sx={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            columnGap: 0.75,
            rowGap: 0.5
          }}
        >
          <ServerIcon sx={{ fontSize: 16, color: 'primary.main', flexShrink: 0 }} />
          <StatusPill label={wrapperCopy.executionScopeProject} tone="primary" />
          <StatusPill label={primaryBadge} />
          {optionalRemoteBadge && <StatusPill label={optionalRemoteBadge} />}
          {scheduler && <StatusPill label={scheduler} />}
          {runtime && <StatusPill label={runtime} />}
        </Box>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.6 }}>
          {isRemoteProject
            ? remoteSetupCopy.remoteProjectExecutionHelp
            : remoteSetupCopy.localProjectExecutionHelp}
        </Typography>
      </Box>

      <Button
        size="small"
        variant="outlined"
        disabled={busy}
        onClick={onOpen}
        sx={{ flexShrink: 0 }}
      >
        {buttonLabel}
      </Button>
    </Box>
  )
}

/** Local projects opt into server compute; SSH projects only configure how their bound server runs Wrappers. */
export function WrapperExecutionTargetControl({
  project,
  busy = false,
  compact = false,
  ...callbacks
}: Props): React.JSX.Element {
  useUiLanguage()
  const controller = useWrapperExecutionTargetController({ project, ...callbacks })
  return (
    <>
      <Trigger
        project={project}
        busy={busy}
        compact={compact}
        configured={controller.configured}
        isRemoteProject={controller.isRemoteProject}
        onOpen={controller.openDialog}
      />
      <WrapperExecutionTargetDialog model={controller.model} actions={controller.actions} />
      <RemoteNextflowInstallDialog
        open={controller.installConfirmOpen}
        installing={controller.installing}
        onClose={controller.closeInstall}
        onConfirm={controller.confirmInstall}
      />
    </>
  )
}
