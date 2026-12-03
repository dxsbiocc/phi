import { Box, Tooltip } from '@mui/material'
import { alpha } from '@mui/material/styles'

import { PLAN_DEFAULT_STEP_AGENT } from '../../../../../shared/planRunTypes'
import { useUiLanguage } from '../../../lib/i18n'
import { planCopy } from '../lib/planCopy'

const SCIENTIFIC_AUDIT_AGENT = 'ScientificAudit'

export function PlanStepAgentBadge({ agent }: { agent?: string }): React.JSX.Element | null {
  useUiLanguage()
  const trimmed = agent?.trim()
  if (!trimmed || trimmed === PLAN_DEFAULT_STEP_AGENT) return null
  const isAudit = trimmed === SCIENTIFIC_AUDIT_AGENT
  const label = planCopy.agent(trimmed)
  return (
    <Tooltip title={label} enterDelay={500}>
      <Box
        component="span"
        data-phi-step-agent={trimmed}
        aria-label={label}
        sx={(theme) => ({
          display: 'inline-flex',
          alignItems: 'center',
          height: 20,
          px: 0.75,
          borderRadius: 999,
          border: '1px solid',
          borderColor: isAudit ? alpha(theme.palette.info.main, 0.45) : theme.palette.divider,
          bgcolor: isAudit ? alpha(theme.palette.info.main, 0.1) : theme.palette.action.hover,
          color: isAudit ? theme.palette.info.main : theme.palette.text.secondary,
          fontSize: '0.6875rem',
          fontWeight: 600,
          lineHeight: 1,
          whiteSpace: 'nowrap',
          flex: 'none'
        })}
      >
        {trimmed}
      </Box>
    </Tooltip>
  )
}
