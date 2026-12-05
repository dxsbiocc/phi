import { Stack } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'

import { LabeledIconButton } from '../../../components/LabeledIconButton'
import { PhiIcons } from '../../../icons'

import { planCopy } from '../lib/planCopy'

type FailureActionTone = 'success' | 'warning' | 'info'

function roundActionSx(tone: FailureActionTone): SxProps<Theme> {
  return (theme) => {
    const main = theme.palette[tone].main
    return {
      width: 28,
      height: 28,
      color: main,
      border: '1px solid',
      borderColor: main,
      '&:hover': {
        backgroundColor: alpha(main, theme.palette.mode === 'dark' ? 0.16 : 0.1)
      },
      '&.Mui-disabled': {
        color: theme.palette.action.disabled,
        borderColor: theme.palette.action.disabled
      }
    }
  }
}

/** Step-scoped recovery only; stopping the whole plan is a run-level control in the header. */
export function PlanFailureActions({
  disabled,
  onRetry,
  onSkip,
  onReplan
}: {
  disabled: boolean
  onRetry: () => void
  onSkip: () => void
  onReplan?: () => void
}): React.JSX.Element {
  return (
    <Stack
      direction="row"
      spacing={0.75}
      useFlexGap
      sx={{ mt: 1, flexWrap: 'wrap', alignItems: 'center' }}
    >
      <LabeledIconButton
        label={planCopy.retry}
        size="small"
        color="success"
        disabled={disabled}
        onClick={onRetry}
        sx={roundActionSx('success')}
      >
        <PhiIcons.action.refresh size={15} aria-hidden />
      </LabeledIconButton>
      <LabeledIconButton
        label={planCopy.skip}
        size="small"
        color="warning"
        disabled={disabled}
        onClick={onSkip}
        sx={roundActionSx('warning')}
      >
        <PhiIcons.action.skip size={15} aria-hidden />
      </LabeledIconButton>
      {onReplan ? (
        <LabeledIconButton
          label={planCopy.replanRemaining}
          size="small"
          color="info"
          disabled={disabled}
          onClick={onReplan}
          sx={roundActionSx('info')}
        >
          <PhiIcons.action.replan size={15} aria-hidden />
        </LabeledIconButton>
      ) : null}
    </Stack>
  )
}
