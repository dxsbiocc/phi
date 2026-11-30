import { Stack, Typography } from '@mui/material'

import type { WrapperRunPlan } from '../../../../../shared/wrapperTypes'
import { useUiLanguage } from '../../../lib/i18n'
import { wrapperCopy } from '../lib/wrapperCopy'

const GIB = 1024 ** 3
const MIB = 1024 ** 2

function formatMemoryAmount(bytes: number | undefined): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return undefined
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GB`
  return `${Math.max(1, Math.round(bytes / MIB))} MB`
}

export function WrapperPlanPreflightAlert({
  plan,
  isUnsubmitted
}: {
  plan: WrapperRunPlan
  isUnsubmitted: boolean
}): React.JSX.Element | null {
  useUiLanguage()
  const preflight = plan.localPreflight
  if (!isUnsubmitted || plan.executor !== 'local' || !preflight || preflight.verdict === 'ok') {
    return null
  }

  const exceeds = preflight.verdict === 'exceeds_capacity'
  const accentColor = exceeds ? 'error.main' : 'warning.main'
  const title = exceeds ? wrapperCopy.preflightExceedsTitle : wrapperCopy.preflightCautionTitle

  const totalRam = formatMemoryAmount(preflight.host.totalMemoryBytes) ?? '-'
  const wslRam = preflight.host.wslMemoryLimited
    ? formatMemoryAmount(preflight.host.effectiveMemoryBytes)
    : undefined
  const requestedRam = formatMemoryAmount(preflight.requested.memoryBytes)

  const remoteHint = preflight.remoteConfigured
    ? wrapperCopy.preflightSwitchRemoteHint
    : preflight.availableRemoteHosts && preflight.availableRemoteHosts.length > 0
      ? wrapperCopy.preflightAvailableHostsHint(
          preflight.availableRemoteHosts.slice(0, 3).join('、')
        )
      : wrapperCopy.preflightConfigureRemoteHint

  return (
    <Stack
      spacing={0.5}
      sx={{
        border: 1,
        borderColor: accentColor,
        borderRadius: 1,
        p: 1,
        bgcolor: 'action.hover'
      }}
    >
      <Typography variant="caption" sx={{ fontWeight: 700, color: accentColor }}>
        {title}
      </Typography>
      <Typography variant="caption" color="text.secondary">
        {wrapperCopy.preflightHostSummary(preflight.host.cpuCount, totalRam, wslRam)} ·{' '}
        {wrapperCopy.preflightRequestedSummary(
          preflight.requested.cpus,
          requestedRam,
          preflight.requested.resourceClass
        )}
      </Typography>
      {preflight.localCaps && (
        <Typography variant="caption" color="text.secondary">
          {wrapperCopy.preflightLocalCapNotice(
            preflight.localCaps.maxCpus,
            preflight.localCaps.maxMemoryLabel
          )}
        </Typography>
      )}
      <Typography variant="caption" color="text.secondary">
        {remoteHint}
      </Typography>
    </Stack>
  )
}
