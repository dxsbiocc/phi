import { useUiLanguage } from '../../../lib/i18n'
import { pluginCopy } from '../lib/pluginCopy'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Stack,
  Tooltip,
  Typography
} from '@mui/material'

import type { ManagedEnvironmentState } from '../../../../../shared/environmentTypes'
import type { PhiPluginEnvironmentStatus } from '../hooks/usePhiPlugins'
import { phiPluginEnvironmentStateLabel } from '../lib/phiPlugins'
import { PhiPluginEnvironmentSummary } from './PhiPluginEnvironmentSummary'

export type PhiPluginEnvironmentBusyState = {
  envId: string
  ref?: string
  kind: 'build' | 'rebuild' | 'remove'
}

export type PhiPluginEnvironmentDetailsProps = {
  environments: readonly PhiPluginEnvironmentStatus[]
  busyEnvironment: PhiPluginEnvironmentBusyState | null
  busyEnvironments?: readonly PhiPluginEnvironmentBusyState[]
  busyPluginId: string | null
  actionError: string | null
  onDismissError: () => void
  onBuild: (environment: PhiPluginEnvironmentStatus) => void
  onRebuild: (environment: PhiPluginEnvironmentStatus) => void
  onRemove?: (environment: PhiPluginEnvironmentStatus) => void
}

function environmentColor(
  state: ManagedEnvironmentState | undefined
): 'default' | 'primary' | 'success' | 'warning' | 'error' {
  if (state === 'building') return 'primary'
  if (state === 'ready') return 'success'
  if (state === 'failed') return 'error'
  if (state === 'drifted') return 'warning'
  return 'default'
}

function environmentBuildProgress(environment: PhiPluginEnvironmentStatus): string {
  const build = environment.build
  if (!build) return pluginCopy.startingBuild
  return pluginCopy.buildProgress(
    build.message,
    build.progress.packagesDone,
    build.progress.packages
  )
}

function environmentTitle(environment: PhiPluginEnvironmentStatus): string {
  if (environment.scope !== 'builtin') return environment.name
  if (environment.ref.startsWith('phi:python@')) {
    return `${pluginCopy.builtInPython} · ${environment.name}`
  }
  if (environment.ref.startsWith('phi:r@')) return `${pluginCopy.builtInR} · ${environment.name}`
  return `${pluginCopy.builtInEnvironment} · ${environment.name}`
}

function environmentScopeLabel(environment: PhiPluginEnvironmentStatus): string | undefined {
  if (environment.scope === 'private') return undefined
  return pluginCopy.environmentScopes[environment.scope]
}

type EnvironmentCardProps = Pick<
  PhiPluginEnvironmentDetailsProps,
  'busyEnvironment' | 'busyEnvironments' | 'busyPluginId' | 'onBuild' | 'onRebuild' | 'onRemove'
> & { environment: PhiPluginEnvironmentStatus }

type EnvironmentActionState = {
  building: boolean
  removing: boolean
  rebuildable: boolean
  removable: boolean
  showBuildAction: boolean
}

const BUILT_ENV_STATES = new Set<ManagedEnvironmentState>(['ready', 'failed', 'drifted'])

function findMatchingBusyEnvironment(
  environment: PhiPluginEnvironmentStatus,
  busyEnvironment: PhiPluginEnvironmentBusyState | null,
  busyEnvironments?: readonly PhiPluginEnvironmentBusyState[]
): PhiPluginEnvironmentBusyState | undefined {
  const candidates = busyEnvironments ?? (busyEnvironment ? [busyEnvironment] : [])
  return candidates.find(
    (entry) =>
      (environment.envId !== undefined && entry.envId === environment.envId) ||
      entry.envId === environment.ref ||
      entry.ref === environment.ref
  )
}

function environmentActionState(
  environment: PhiPluginEnvironmentStatus,
  busyEnvironment: PhiPluginEnvironmentBusyState | null,
  busyEnvironments?: readonly PhiPluginEnvironmentBusyState[]
): EnvironmentActionState {
  const matchedBusy = findMatchingBusyEnvironment(environment, busyEnvironment, busyEnvironments)
  const kind = matchedBusy?.kind
  const removing = kind === 'remove'
  const building =
    environment.state === 'building' ||
    kind === 'rebuild' ||
    (kind === 'build' && environment.state === 'absent')
  const hasBuiltEnv =
    environment.state !== undefined &&
    BUILT_ENV_STATES.has(environment.state) &&
    Boolean(environment.envId)
  const showBuildAction =
    environment.state === 'absent' || environment.state === 'building' || kind === 'build'
  return { building, removing, rebuildable: hasBuiltEnv, removable: hasBuiltEnv, showBuildAction }
}

function EnvironmentMessages({
  environment,
  building
}: {
  environment: PhiPluginEnvironmentStatus
  building: boolean
}): React.JSX.Element {
  return (
    <>
      {building ? (
        <Typography variant="caption" color="primary" sx={{ display: 'block', mt: 0.5 }}>
          {environmentBuildProgress(environment)}
        </Typography>
      ) : null}
      {environment.warnings.map((warning) => (
        <Typography key={warning} variant="caption" color="warning.main" sx={{ display: 'block' }}>
          {warning}
        </Typography>
      ))}
      {environment.error ? (
        <Typography variant="caption" color="error" sx={{ display: 'block', mt: 0.5 }}>
          {environment.error}
        </Typography>
      ) : null}
    </>
  )
}

function EnvironmentStateChip({
  state,
  building
}: {
  state: ManagedEnvironmentState | undefined
  building: boolean
}): React.JSX.Element | null {
  if (!building && (state === undefined || state === 'absent')) return null
  const label = building
    ? phiPluginEnvironmentStateLabel('building')
    : state
      ? phiPluginEnvironmentStateLabel(state)
      : pluginCopy.unknownState
  return (
    <Chip
      size="small"
      color={environmentColor(building ? 'building' : state)}
      variant="outlined"
      label={label}
    />
  )
}

function EnvironmentCardActions({
  environment,
  busyPluginId,
  building,
  removing,
  rebuildable,
  removable,
  showBuildAction,
  onBuild,
  onRebuild,
  onRemove
}: Omit<EnvironmentCardProps, 'busyEnvironment'> &
  EnvironmentActionState): React.JSX.Element | null {
  useUiLanguage()

  const showStateChip =
    building || (environment.state !== undefined && environment.state !== 'absent')
  const showRemoveAction = removable && Boolean(onRemove)
  const busy = building || removing || busyPluginId !== null

  if (!showStateChip && !showBuildAction && !rebuildable && !showRemoveAction) {
    return null
  }

  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexShrink: 0 }}>
      <EnvironmentStateChip state={environment.state} building={building} />
      {showBuildAction ? (
        <Tooltip title={pluginCopy.estimateAndBuild} enterDelay={400}>
          <span>
            <Button
              size="small"
              variant="contained"
              disabled={busy}
              startIcon={building ? <CircularProgress size={14} color="inherit" /> : undefined}
              onClick={() => onBuild(environment)}
            >
              {building ? pluginCopy.building : pluginCopy.build}
            </Button>
          </span>
        </Tooltip>
      ) : null}
      {rebuildable ? (
        <Tooltip
          title={
            environment.state === 'drifted' ? pluginCopy.repairEnvironment : pluginCopy.rebuild
          }
          enterDelay={400}
        >
          <span>
            <Button
              size="small"
              variant="outlined"
              disabled={busy}
              onClick={() => onRebuild(environment)}
            >
              {environment.state === 'drifted' ? pluginCopy.repair : pluginCopy.rebuild}
            </Button>
          </span>
        </Tooltip>
      ) : null}
      {showRemoveAction && onRemove ? (
        <Button
          size="small"
          variant="outlined"
          color="error"
          disabled={busy}
          startIcon={removing ? <CircularProgress size={14} color="inherit" /> : undefined}
          onClick={() => onRemove(environment)}
        >
          {removing ? pluginCopy.removing : pluginCopy.deleteEnvironment}
        </Button>
      ) : null}
    </Stack>
  )
}

function EnvironmentCard(props: EnvironmentCardProps): React.JSX.Element {
  const { environment, busyEnvironment, busyEnvironments } = props
  const actionState = environmentActionState(environment, busyEnvironment, busyEnvironments)
  return (
    <Box
      data-phi-plugin-environment={environment.ref}
      sx={{
        p: 1.5,
        border: 1,
        borderColor: 'divider',
        borderRadius: 1.5,
        minWidth: 0
      }}
    >
      <PhiPluginEnvironmentSummary
        title={environmentTitle(environment)}
        id={environment.ref}
        description={environment.description}
        sharedNote={environment.sharedNote}
        scopeLabel={environmentScopeLabel(environment)}
        headerActions={<EnvironmentCardActions {...props} {...actionState} />}
        channels={environment.channels ?? []}
        usedBySkills={environment.skillNames}
        usedByAgents={environment.agentNames}
        dependencyManifest={environment.dependencyManifest ?? { dependencies: [], lookedFor: [] }}
      />
      <EnvironmentMessages environment={environment} building={actionState.building} />
    </Box>
  )
}

function EnvironmentDetailsContent(props: PhiPluginEnvironmentDetailsProps): React.JSX.Element {
  useUiLanguage()

  return (
    <Box sx={{ minWidth: 0 }}>
      {props.actionError ? (
        <Alert severity="error" variant="outlined" onClose={props.onDismissError} sx={{ mb: 1.25 }}>
          {props.actionError}
        </Alert>
      ) : null}
      {props.environments.length > 0 ? (
        <Stack spacing={1}>
          {props.environments.map((environment) => (
            <EnvironmentCard
              key={`${environment.ref}:${environment.name}`}
              environment={environment}
              {...props}
            />
          ))}
        </Stack>
      ) : (
        <Typography variant="body2" color="text.secondary">
          {pluginCopy.noManagedEnvironment}
        </Typography>
      )}
    </Box>
  )
}

export function PhiPluginEnvironmentDetails({
  ...props
}: PhiPluginEnvironmentDetailsProps): React.JSX.Element {
  useUiLanguage()

  return (
    <Box
      component="section"
      data-phi-plugin-environment-details="true"
      sx={{
        display: 'grid',
        gridTemplateColumns: { xs: 'minmax(0, 1fr)', sm: '104px minmax(0, 1fr)' },
        columnGap: 2,
        rowGap: 0.75,
        alignItems: 'start'
      }}
    >
      <Typography
        variant="overline"
        color="text.secondary"
        sx={{ fontWeight: 700, lineHeight: '24px' }}
      >
        {pluginCopy.environments}
      </Typography>
      <EnvironmentDetailsContent {...props} />
    </Box>
  )
}
