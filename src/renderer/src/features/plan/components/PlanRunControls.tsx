import { Stack } from '@mui/material'

import type { PlanRunTimelineSnapshot } from '../../../../../shared/planRunTypes'
import { LabeledIconButton } from '../../../components/LabeledIconButton'
import { PhiIcons } from '../../../icons'
import { planCopy } from '../lib/planCopy'
import { isLegacyPlanRun } from '../lib/planRunView'
import { useUiLanguage } from '../../../lib/i18n'

/**
 * Run-level controls. Stopping ends the whole plan, so it lives here for every live run
 * (running or paused for any reason), never inside a single step's actions.
 */
export function PlanRunControls({
  run,
  disabled,
  stopDisabled = disabled,
  pauseResumeHidden = false,
  onPause,
  onResume,
  onStop
}: {
  run: PlanRunTimelineSnapshot
  disabled: boolean
  /** Stop stays usable while a replan request is in flight: stopping ends that request too. */
  stopDisabled?: boolean
  pauseResumeHidden?: boolean
  onPause: () => void
  onResume: () => void
  onStop: () => void
}): React.JSX.Element | null {
  useUiLanguage()
  if (run.status !== 'running' && run.status !== 'paused') return null
  const canPause = !isLegacyPlanRun(run) && !pauseResumeHidden && run.status === 'running'
  const canResume =
    !isLegacyPlanRun(run) &&
    !pauseResumeHidden &&
    run.status === 'paused' &&
    run.pause?.reason === 'user'
  return (
    <Stack direction="row" spacing={0.75} sx={{ flexShrink: 0 }}>
      {canPause || canResume ? (
        <LabeledIconButton
          label={canPause ? planCopy.pause : planCopy.resume}
          size="small"
          color="primary"
          disabled={disabled}
          onClick={canPause ? onPause : onResume}
        >
          {canPause ? (
            <PhiIcons.action.pause size={16} aria-hidden />
          ) : (
            <PhiIcons.action.play size={16} aria-hidden />
          )}
        </LabeledIconButton>
      ) : null}
      <LabeledIconButton
        label={planCopy.stopPlan}
        size="small"
        color="error"
        disabled={stopDisabled}
        onClick={onStop}
      >
        <PhiIcons.action.stop size={16} aria-hidden />
      </LabeledIconButton>
    </Stack>
  )
}
