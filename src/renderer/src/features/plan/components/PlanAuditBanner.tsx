import { Box, Button, Tooltip, Typography } from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'

import type { PlanRunTimelineSnapshot } from '../../../../../shared/planRunTypes'
import type {
  PlanRunAuditSummary,
  ScientificAuditRiskLevel
} from '../../../../../shared/scientificAuditTypes'
import { PhiIcons, type PhiIconComponent } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import { buildPlanAuditChatPrompt } from '../lib/planAuditPrompt'
import { planCopy } from '../lib/planCopy'

export type PlanAuditBannerProps = {
  run: PlanRunTimelineSnapshot
  onAuditRun?: (prompt: string) => void
  auditDisabled?: boolean
}

type BannerTone = ScientificAuditRiskLevel | 'neutral'

type BannerPresentation = {
  tone: BannerTone
  Icon: PhiIconComponent
  label: string
  buttonColor: 'error' | 'warning' | 'primary'
}

function resolvePresentation(summary: PlanRunAuditSummary | undefined): BannerPresentation {
  if (!summary) {
    return {
      tone: 'neutral',
      Icon: PhiIcons.settings.permissions,
      label: planCopy.runIndependentAuditHint,
      buttonColor: 'primary'
    }
  }
  if (summary.riskLevel === 'high') {
    return {
      tone: 'high',
      Icon: PhiIcons.state.blocked,
      label: planCopy.auditHighRiskLabel(summary.criticalCount, summary.warningCount),
      buttonColor: 'error'
    }
  }
  if (summary.riskLevel === 'attention') {
    return {
      tone: 'attention',
      Icon: PhiIcons.state.warning,
      label: planCopy.auditAttentionLabel(summary.warningCount),
      buttonColor: 'warning'
    }
  }
  return {
    tone: 'clean',
    Icon: PhiIcons.state.verified,
    label: planCopy.auditCleanLabel,
    buttonColor: 'primary'
  }
}

function bannerColors(
  theme: Theme,
  tone: BannerTone
): { background: string; border: string; accent: string } {
  if (tone === 'high') {
    return {
      background: alpha(theme.palette.error.main, 0.08),
      border: alpha(theme.palette.error.main, 0.28),
      accent: theme.palette.error.main
    }
  }
  if (tone === 'attention') {
    return {
      background: alpha(theme.palette.warning.main, 0.09),
      border: alpha(theme.palette.warning.main, 0.3),
      accent: theme.palette.warning.main
    }
  }
  if (tone === 'clean') {
    return {
      background: alpha(theme.palette.success.main, 0.06),
      border: alpha(theme.palette.success.main, 0.22),
      accent: theme.palette.success.main
    }
  }
  return {
    background: theme.palette.action.hover,
    border: theme.palette.divider,
    accent: theme.palette.text.secondary
  }
}

function AuditActionButton({
  color,
  disabled,
  onClick
}: {
  color: 'error' | 'warning' | 'primary'
  disabled: boolean
  onClick: () => void
}): React.JSX.Element {
  return (
    <Tooltip title={planCopy.runIndependentAuditHint} enterDelay={400}>
      <span style={{ display: 'inline-flex', flexShrink: 0 }}>
        <Button
          size="small"
          variant="outlined"
          color={color}
          disabled={disabled}
          data-phi-plan-audit-action="true"
          onClick={onClick}
          sx={{
            textTransform: 'none',
            py: 0.2,
            px: 1,
            minHeight: 24,
            fontSize: '0.75rem',
            lineHeight: 1.4,
            whiteSpace: 'nowrap'
          }}
        >
          {planCopy.runIndependentAudit}
        </Button>
      </span>
    </Tooltip>
  )
}

function AuditWarningsList({
  warnings
}: {
  warnings: readonly string[]
}): React.JSX.Element | null {
  if (warnings.length === 0) return null
  return (
    <Box
      component="ul"
      sx={{
        m: 0,
        pl: 2.5,
        display: 'flex',
        flexDirection: 'column',
        gap: 0.25
      }}
    >
      {warnings.map((warning, index) => (
        <Typography
          key={`${index}:${warning}`}
          component="li"
          variant="caption"
          color="text.secondary"
          sx={{ lineHeight: 1.4, wordBreak: 'break-word' }}
        >
          {warning}
        </Typography>
      ))}
    </Box>
  )
}

/** Compact L1 deterministic pre-audit status strip and independent audit trigger for completed plans. */
export function PlanAuditBanner({
  run,
  onAuditRun,
  auditDisabled = false
}: PlanAuditBannerProps): React.JSX.Element | null {
  const language = useUiLanguage()
  if (run.status !== 'completed') return null
  const summary = run.auditSummary
  if (!summary && !onAuditRun) return null

  const { tone, Icon, label, buttonColor } = resolvePresentation(summary)
  const warnings = summary && summary.riskLevel !== 'clean' ? summary.topWarnings.slice(0, 3) : []

  return (
    <Box
      data-phi-plan-audit-banner={tone}
      sx={(theme) => {
        const colors = bannerColors(theme, tone)
        return {
          mx: 1.75,
          my: 1,
          px: 1.25,
          py: 0.85,
          borderRadius: 1.5,
          border: 1,
          borderColor: colors.border,
          bgcolor: colors.background,
          display: 'flex',
          flexDirection: 'column',
          gap: warnings.length > 0 ? 0.6 : 0
        }
      }}
    >
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 1,
          flexWrap: 'wrap'
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, flex: 1 }}>
          <Icon
            size={15}
            aria-hidden
            sx={(theme) => ({ color: bannerColors(theme, tone).accent })}
          />
          <Typography
            variant="caption"
            sx={(theme) => ({
              fontWeight: tone === 'neutral' ? 500 : 650,
              color:
                tone === 'neutral'
                  ? theme.palette.text.secondary
                  : bannerColors(theme, tone).accent,
              lineHeight: 1.35,
              wordBreak: 'break-word'
            })}
          >
            {label}
          </Typography>
        </Box>
        {onAuditRun ? (
          <AuditActionButton
            color={buttonColor}
            disabled={auditDisabled}
            onClick={() => onAuditRun(buildPlanAuditChatPrompt(run, language))}
          />
        ) : null}
      </Box>
      <AuditWarningsList warnings={warnings} />
    </Box>
  )
}
