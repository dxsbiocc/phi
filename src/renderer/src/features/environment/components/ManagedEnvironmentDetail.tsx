import { environmentUi } from '../lib/environmentUi'
import { useUiLanguage } from '../../../lib/i18n'
import { useState } from 'react'
import Alert from '@mui/material/Alert'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Chip from '@mui/material/Chip'
import CircularProgress from '@mui/material/CircularProgress'
import Divider from '@mui/material/Divider'
import IconButton from '@mui/material/IconButton'
import Paper from '@mui/material/Paper'
import Stack from '@mui/material/Stack'
import Switch from '@mui/material/Switch'
import Tooltip from '@mui/material/Tooltip'
import Typography from '@mui/material/Typography'
import { GoArrowLeft } from 'react-icons/go'
import { PhiIcons } from '../../../icons'

import type {
  EnvironmentToolId,
  ManagedEnvironmentCheckResult,
  ManagedEnvironmentEntry
} from '../../../../../shared/environmentTypes'
import { errorMessage } from '../../../../../shared/errorCodes'
import {
  formatEnvironmentSize,
  type ManagedEnvironmentHostResources,
  managedEnvironmentConsumerKindLabel,
  managedEnvironmentSourceLabel,
  managedEnvironmentStateLabel,
  managedEnvironmentWslBlocker
} from '../lib/environmentPanel'
import { EnvironmentBrandIcon, EnvironmentCapabilityChips } from './EnvironmentBrandIcon'
import { EnvironmentPackageList } from './EnvironmentPackageList'
import { HostDependenciesList } from './HostDependenciesSection'
import { HostToolsList } from './HostToolsSection'

type ManagedEnvironmentDetailProps = {
  environment: ManagedEnvironmentEntry
  busy: boolean
  checking?: boolean
  checkResult?: ManagedEnvironmentCheckResult
  error: string | null
  hostResources: ManagedEnvironmentHostResources
  hostBusy: boolean
  onBack: () => void
  onBuild: () => void
  onRebuild: () => void
  onCheck?: () => void
  onRemove: () => void
  onSaveHostPath: (toolId: EnvironmentToolId, path: string | null) => Promise<void>
}

function title(environment: ManagedEnvironmentEntry): string {
  return environment.label?.trim() || environment.ref
}

export function ManagedEnvironmentDetail({
  environment,
  busy,
  checking = false,
  checkResult,
  error,
  hostResources,
  hostBusy,
  onBack,
  onBuild,
  onRebuild,
  onCheck,
  onRemove,
  onSaveHostPath
}: ManagedEnvironmentDetailProps): React.JSX.Element {
  useUiLanguage()
  const wslBlocker = managedEnvironmentWslBlocker(hostResources)
  const canBuild =
    !wslBlocker && environment.source !== 'orphaned' && environment.state === 'absent'
  const canRebuild =
    !wslBlocker &&
    environment.source !== 'orphaned' &&
    (environment.state === 'ready' ||
      environment.state === 'failed' ||
      environment.state === 'drifted')
  const removable =
    environment.state === 'ready' ||
    environment.state === 'failed' ||
    environment.state === 'drifted'
  const canCheck =
    Boolean(onCheck) &&
    (environment.state === 'ready' ||
      environment.state === 'failed' ||
      environment.state === 'drifted')
  const hasHostResources = hostResources.tools.length + hostResources.dependencies.length > 0
  const hostTool = hostResources.tools[0]
  const localSelected = hostTool?.selected === true
  const managedSelected = !localSelected
  const localPath = hostTool?.path ?? hostTool?.detectedPath
  const showPackages = (environment.packages?.length ?? 0) > 0
  const [switchingMode, setSwitchingMode] = useState(false)
  const [modeError, setModeError] = useState<string | null>(null)

  const selectManaged = async (checked: boolean): Promise<void> => {
    if (!hostTool) return
    const nextPath = checked ? null : localPath
    if (!checked && !nextPath) return
    setSwitchingMode(true)
    setModeError(null)
    try {
      await onSaveHostPath(hostTool.id, nextPath ?? null)
    } catch (cause) {
      setModeError(errorMessage(cause))
    } finally {
      setSwitchingMode(false)
    }
  }

  return (
    <Stack spacing={2.5} data-phi-managed-environment-detail={environment.ref}>
      <Box>
        <Button autoFocus startIcon={<GoArrowLeft />} onClick={onBack} sx={{ minHeight: 44 }}>
          {environmentUi.backToEnvironments}
        </Button>
      </Box>

      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} sx={{ alignItems: 'center' }}>
        <EnvironmentBrandIcon environment={environment} size={64} />
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Stack
            direction="row"
            spacing={1}
            useFlexGap
            sx={{ alignItems: 'center', flexWrap: 'wrap' }}
          >
            <Typography variant="h5" sx={{ fontWeight: 750 }}>
              {title(environment)}
            </Typography>
            <Chip
              size="small"
              variant="outlined"
              label={managedEnvironmentStateLabel(environment.state)}
            />
          </Stack>
          <Typography
            variant="body2"
            color="text.secondary"
            sx={{ mt: 0.5, fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' }}
          >
            {environment.ref}
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            {environment.ownerLabel
              ? `${managedEnvironmentSourceLabel(environment.source)} · ${environment.ownerLabel}`
              : managedEnvironmentSourceLabel(environment.source)}
            {environment.sizeBytes === undefined
              ? ''
              : environmentUi.diskUsageValue(formatEnvironmentSize(environment.sizeBytes))}
          </Typography>
        </Box>
      </Stack>

      {environment.description ? <Typography>{environment.description}</Typography> : null}
      <EnvironmentCapabilityChips environment={environment} />
      {environment.consumers.length > 0 || environment.referrers.length > 0 ? (
        <Box>
          <Typography variant="subtitle2" color="text.secondary" sx={{ mb: 0.75 }}>
            {environmentUi.consumersAndReferrers}
          </Typography>
          <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
            {environment.consumers.map((consumer) => (
              <Chip
                key={`${consumer.kind}:${consumer.name}:${consumer.label ?? ''}`}
                size="small"
                variant="outlined"
                label={`${managedEnvironmentConsumerKindLabel(consumer.kind)}: ${consumer.label || consumer.name}`}
              />
            ))}
            {environment.referrers.map((referrer) => (
              <Chip key={referrer} size="small" variant="outlined" label={referrer} />
            ))}
          </Stack>
        </Box>
      ) : null}
      {environment.state === 'unavailable' ? (
        <Alert severity="info">{environmentUi.noOfficialLockForThisPlatform}</Alert>
      ) : error || environment.error ? (
        <Alert severity="error">{error ?? environment.error}</Alert>
      ) : null}
      {environment.runtime === 'wsl2' && environment.state !== 'unavailable' ? (
        <Alert severity={wslBlocker ? 'warning' : 'info'}>
          {wslBlocker ?? environmentUi.buildsAndRunsInWsl2}
        </Alert>
      ) : null}

      {hasHostResources ? (
        <>
          <Divider />
          <Box component="section" aria-labelledby="managed-environment-host-title">
            <Typography id="managed-environment-host-title" variant="h6" sx={{ fontWeight: 700 }}>
              {environmentUi.localEnvironment}
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5, mb: 1.5 }}>
              {environmentUi.phiAutomaticallyDetectsLocalToolsAndContainerRuntimes}
            </Typography>
            <Stack spacing={1}>
              {hostResources.tools.length ? (
                <HostToolsList
                  tools={hostResources.tools}
                  busy={hostBusy}
                  onSavePath={onSaveHostPath}
                />
              ) : null}
              {hostResources.dependencies.length ? (
                <HostDependenciesList dependencies={hostResources.dependencies} />
              ) : null}
            </Stack>
          </Box>
        </>
      ) : null}

      <Divider />

      <Paper
        component="section"
        variant="outlined"
        data-phi-environment-choice="managed"
        data-phi-environment-choice-selected={String(managedSelected)}
        sx={{ p: 1.5, borderRadius: 2, borderColor: managedSelected ? 'success.main' : 'divider' }}
      >
        <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Stack
              direction="row"
              spacing={0.75}
              useFlexGap
              sx={{ alignItems: 'center', flexWrap: 'wrap' }}
            >
              <Typography variant="h6" sx={{ fontWeight: 700 }}>
                {environmentUi.phiManagedEnvironment}
              </Typography>
              {!hostTool ? (
                <Chip
                  size="small"
                  color={managedSelected ? 'success' : 'default'}
                  variant="outlined"
                  label={managedSelected ? environmentUi.enabled : environmentUi.disabled}
                />
              ) : null}
            </Stack>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
              {environmentUi.phiBuildsAndMaintainsThisEnvironmentFromA}
            </Typography>
          </Box>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', flexShrink: 0 }}>
            {canBuild ? (
              <Tooltip title={environmentUi.reviewEstimateAndBuild} enterDelay={300}>
                <span style={{ display: 'inline-flex' }}>
                  <IconButton
                    size="small"
                    color="primary"
                    aria-label={environmentUi.build}
                    disabled={busy || !managedSelected}
                    onClick={onBuild}
                    sx={{ width: 36, height: 36 }}
                  >
                    <PhiIcons.action.download size={18} aria-hidden />
                  </IconButton>
                </span>
              </Tooltip>
            ) : null}
            {canCheck ? (
              <Tooltip
                title={
                  checking ? environmentUi.checkingEnvironment : environmentUi.checkEnvironment
                }
                enterDelay={300}
              >
                <span style={{ display: 'inline-flex' }}>
                  <IconButton
                    size="small"
                    aria-label={environmentUi.checkEnvironment}
                    disabled={busy || checking || !managedSelected}
                    onClick={onCheck}
                    sx={{ width: 36, height: 36, color: 'text.secondary' }}
                  >
                    {checking ? (
                      <CircularProgress size={16} color="inherit" />
                    ) : (
                      <PhiIcons.action.approve size={18} aria-hidden />
                    )}
                  </IconButton>
                </span>
              </Tooltip>
            ) : null}
            {canRebuild ? (
              <Tooltip title={environmentUi.rebuild} enterDelay={300}>
                <span style={{ display: 'inline-flex' }}>
                  <IconButton
                    size="small"
                    aria-label={environmentUi.rebuild}
                    disabled={busy || !managedSelected}
                    onClick={onRebuild}
                    sx={{ width: 36, height: 36, color: 'text.secondary' }}
                  >
                    <PhiIcons.action.refresh size={18} aria-hidden />
                  </IconButton>
                </span>
              </Tooltip>
            ) : null}
            {removable ? (
              <Tooltip title={environmentUi.removeManagedEnvironment} enterDelay={300}>
                <span style={{ display: 'inline-flex' }}>
                  <IconButton
                    size="small"
                    color="error"
                    aria-label={environmentUi.remove}
                    disabled={busy || !managedSelected}
                    onClick={onRemove}
                    sx={{ width: 36, height: 36 }}
                  >
                    <PhiIcons.action.delete size={18} aria-hidden />
                  </IconButton>
                </span>
              </Tooltip>
            ) : null}
            {hostTool ? (
              <Switch
                checked={managedSelected}
                disabled={hostBusy || switchingMode || (managedSelected && !localPath)}
                onChange={(_, checked) => void selectManaged(checked)}
                slotProps={{ input: { 'aria-label': environmentUi.enablePhiManagedEnvironment } }}
              />
            ) : null}
          </Stack>
        </Stack>

        {modeError ? (
          <Alert severity="error" variant="outlined" sx={{ mt: 1.5 }}>
            {modeError}
          </Alert>
        ) : null}
        {checkResult ? (
          <Alert
            severity={checkResult.ok ? 'success' : 'warning'}
            variant="outlined"
            sx={{ mt: 1.5 }}
          >
            {checkResult.ok
              ? environmentUi.checkPassed(title(environment))
              : environmentUi.checkFailed(title(environment), checkResult.problems.join('; '))}
          </Alert>
        ) : null}
        {showPackages ? <EnvironmentPackageList packages={environment.packages ?? []} /> : null}
      </Paper>
    </Stack>
  )
}
