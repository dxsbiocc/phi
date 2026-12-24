import { Box, Tooltip } from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'

import { PhiIcons } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import type {
  BackgroundJobCategoryId,
  BackgroundJobCategorySection
} from '../lib/backgroundJobCategories'
import { jobsCopy } from '../lib/jobsCopy'

const ErrorBadgeIcon = PhiIcons.state.blocked

const CATEGORY_ICON_CONFIG: Record<
  BackgroundJobCategoryId,
  { Icon: typeof PhiIcons.entity.agent; lightColor: string; darkColor: string }
> = {
  subagents: { Icon: PhiIcons.entity.agent, lightColor: '#3B82F6', darkColor: '#60A5FA' },
  workflows: { Icon: PhiIcons.wrapperTier.workflow, lightColor: '#F59E0B', darkColor: '#FBBF24' },
  shell: { Icon: PhiIcons.tool.command, lightColor: '#14B8A6', darkColor: '#2DD4BF' },
  compute: { Icon: PhiIcons.nav.analysis, lightColor: '#F97316', darkColor: '#FB923C' },
  system: { Icon: PhiIcons.nav.settings, lightColor: '#8B5CF6', darkColor: '#A78BFA' }
}

export function CategoryGroupIcon({
  categoryId
}: {
  categoryId: BackgroundJobCategoryId
}): React.JSX.Element {
  const { Icon, lightColor, darkColor } = CATEGORY_ICON_CONFIG[categoryId]
  return (
    <Box
      component="span"
      aria-hidden
      data-phi-job-group-icon={categoryId}
      sx={(theme) => {
        const isDark = theme.palette.mode === 'dark'
        const tint = isDark ? darkColor : lightColor
        return {
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 28,
          height: 28,
          borderRadius: '8px',
          flexShrink: 0,
          color: tint,
          bgcolor: alpha(tint, isDark ? 0.18 : 0.11)
        }
      }}
    >
      <Icon size={15} />
    </Box>
  )
}

type StatusPillTone = 'running' | 'error'

const STATUS_PILL_BASE_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 0.35,
  height: 20,
  px: 0.6,
  borderRadius: 999,
  flexShrink: 0,
  fontSize: '0.72rem',
  fontWeight: 600,
  lineHeight: 1,
  fontVariantNumeric: 'tabular-nums'
} as const

const STATUS_PILL_ICON_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  lineHeight: 0
} as const

const STATUS_PILL_COUNT_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  lineHeight: 1,
  textBoxTrim: 'trim-both',
  textBoxEdge: 'cap alphabetic'
} as const

function statusPillColors(theme: Theme, tone: StatusPillTone): { color: string; bgcolor: string } {
  const isDark = theme.palette.mode === 'dark'
  const tintAlpha = isDark ? 0.18 : 0.11
  if (tone === 'running') {
    return {
      color: theme.palette.primary.main,
      bgcolor: alpha(theme.palette.primary.main, tintAlpha)
    }
  }
  return {
    color: theme.palette.error.main,
    bgcolor: alpha(theme.palette.error.main, tintAlpha)
  }
}

function StatusCountPill({
  tone,
  count,
  label,
  icon
}: {
  tone: StatusPillTone
  count: number
  label: string
  icon: React.ReactNode
}): React.JSX.Element {
  return (
    <Tooltip title={label} placement="top">
      <Box
        component="span"
        role="img"
        aria-label={label}
        data-phi-job-group-status={tone}
        sx={(theme) => ({
          ...STATUS_PILL_BASE_SX,
          fontFamily: theme.typography.fontFamily,
          ...(tone === 'running' ? { gap: 0.4 } : null),
          ...statusPillColors(theme, tone)
        })}
      >
        <Box component="span" aria-hidden sx={STATUS_PILL_ICON_SX}>
          {icon}
        </Box>
        <Box component="span" sx={STATUS_PILL_COUNT_SX}>
          {count}
        </Box>
      </Box>
    </Tooltip>
  )
}

export function CategorySummaryBadges({
  section
}: {
  section: BackgroundJobCategorySection
}): React.JSX.Element | null {
  useUiLanguage()
  if (section.runningCount === 0 && section.errorCount === 0) {
    return null
  }
  return (
    <Box
      sx={{
        display: 'inline-flex',
        flexWrap: 'nowrap',
        alignItems: 'center',
        justifyContent: 'flex-end',
        gap: 0.4,
        flexShrink: 0
      }}
    >
      {section.runningCount > 0 && (
        <StatusCountPill
          tone="running"
          count={section.runningCount}
          label={jobsCopy.categoryRunningCount(section.runningCount)}
          icon={
            <Box
              component="span"
              aria-hidden
              sx={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                bgcolor: 'currentColor',
                '@keyframes phiJobPulse': {
                  '0%, 100%': { opacity: 1 },
                  '50%': { opacity: 0.35 }
                },
                animation: 'phiJobPulse 1.6s ease-in-out infinite',
                '@media (prefers-reduced-motion: reduce)': { animation: 'none' }
              }}
            />
          }
        />
      )}
      {section.errorCount > 0 && (
        <StatusCountPill
          tone="error"
          count={section.errorCount}
          label={jobsCopy.categoryFailedCount(section.errorCount)}
          icon={<ErrorBadgeIcon size={12} aria-hidden />}
        />
      )}
    </Box>
  )
}
