import { memo, useMemo } from 'react'
import { Box, Tooltip, Typography } from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'
import { useUiLanguage } from '../../../lib/i18n'
import { GLASS_BACKDROP } from '../../../minimalTheme/tokens'
import type { SessionSummary } from '../../../types'
import { homeCopy } from '../lib/homeCopy'
import type { HomeRecentWorkItem } from '../lib/homeOverview'

const MAX_RECENT_PILLS = 3

function resolveSessionLabel(session: SessionSummary): string {
  const raw = (session.name || session.firstMessage || session.path || '').trim()
  const singleLine = raw.replace(/\s+/g, ' ')
  return singleLine || homeCopy.ordinaryConversation
}

type SessionPillStatus = {
  badge: string | null
  tone: 'attention' | 'active' | 'idle'
}

function resolveSessionPillStatus(session: SessionSummary): SessionPillStatus {
  if (session.status === 'needs_approval' || session.unreadKind === 'approval') {
    return { badge: homeCopy.awaitingApproval, tone: 'attention' }
  }
  if (session.status === 'needs_input' || session.unreadKind === 'input') {
    return { badge: homeCopy.awaitingReply, tone: 'attention' }
  }
  if (session.status === 'failed' || session.unreadKind === 'failed') {
    return { badge: homeCopy.needsAttention, tone: 'attention' }
  }
  if (session.status === 'queued') return { badge: homeCopy.queued, tone: 'active' }
  if (session.backgroundRunning) return { badge: homeCopy.backgroundRunning, tone: 'active' }
  if (session.status === 'running') return { badge: homeCopy.inProgress, tone: 'active' }
  return { badge: null, tone: 'idle' }
}

function statusDotColor(tone: SessionPillStatus['tone'], theme: Theme): string {
  if (tone === 'attention') return theme.palette.warning.main
  if (tone === 'active') return theme.palette.primary.main
  return alpha(theme.palette.text.secondary, 0.45)
}

const glassPillSxCache = new WeakMap<Theme, Record<string, unknown>>()

function glassPillSx(theme: Theme): Record<string, unknown> {
  const cached = glassPillSxCache.get(theme)
  if (cached) return cached
  const dark = theme.palette.mode === 'dark'
  const style: Record<string, unknown> = {
    appearance: 'none',
    font: 'inherit',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    maxWidth: { xs: '100%', sm: 260 },
    px: 1.35,
    py: 0.6,
    borderRadius: 999,
    backgroundClip: 'padding-box',
    border: 1,
    borderColor: dark
      ? alpha(theme.palette.common.white, 0.13)
      : alpha(theme.palette.common.black, 0.08),
    bgcolor: dark
      ? alpha(theme.palette.background.paper, 0.24)
      : alpha(theme.palette.background.paper, 0.4),
    backdropFilter: GLASS_BACKDROP.medium,
    WebkitBackdropFilter: GLASS_BACKDROP.medium,
    color: 'text.secondary',
    cursor: 'pointer',
    transition:
      'border-color 160ms ease, background-color 160ms ease, transform 140ms ease, color 160ms ease',
    '&:hover': {
      color: 'text.primary',
      borderColor: alpha(theme.palette.primary.main, dark ? 0.48 : 0.42),
      bgcolor: dark
        ? alpha(theme.palette.background.paper, 0.38)
        : alpha(theme.palette.background.paper, 0.62)
    },
    '&:active': { transform: 'scale(0.985)' },
    '&:focus-visible': {
      outline: '2px solid',
      outlineColor: theme.palette.primary.main,
      outlineOffset: 2
    },
    '@media (prefers-reduced-motion: reduce)': {
      transition: 'none',
      '&:hover, &:active': { transform: 'none' }
    }
  }
  glassPillSxCache.set(theme, style)
  return style
}

const STATUS_DOT_SX_BY_TONE: Record<
  SessionPillStatus['tone'],
  (theme: Theme) => Record<string, unknown>
> = {
  attention: (theme) => ({
    width: 6,
    height: 6,
    borderRadius: '50%',
    flexShrink: 0,
    bgcolor: statusDotColor('attention', theme)
  }),
  active: (theme) => ({
    width: 6,
    height: 6,
    borderRadius: '50%',
    flexShrink: 0,
    bgcolor: statusDotColor('active', theme)
  }),
  idle: (theme) => ({
    width: 6,
    height: 6,
    borderRadius: '50%',
    flexShrink: 0,
    bgcolor: statusDotColor('idle', theme)
  })
}

const STATUS_BADGE_SX_ATTENTION = (theme: Theme): Record<string, unknown> => ({
  fontSize: '0.68rem',
  fontWeight: 550,
  flexShrink: 0,
  color: theme.palette.warning.main
})

const STATUS_BADGE_SX_ACTIVE = (theme: Theme): Record<string, unknown> => ({
  fontSize: '0.68rem',
  fontWeight: 550,
  flexShrink: 0,
  color: theme.palette.primary.main
})

const STARTER_STRIP_SX = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 1,
  mt: 2.25
} as const

const RECENT_STRIP_SX = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 1,
  mt: 1.25
} as const

const PILL_TITLE_SX = {
  fontSize: '0.76rem',
  fontWeight: 500,
  color: 'text.primary',
  minWidth: 0
} as const

const PILL_PROJECT_SX = {
  fontSize: '0.7rem',
  color: 'text.secondary',
  opacity: 0.78,
  maxWidth: 72,
  flexShrink: 0
} as const

const STARTER_LABEL_SX = { fontSize: '0.76rem', fontWeight: 500, color: 'inherit' } as const

const RecentConversationPills = memo(function RecentConversationPills({
  items,
  onOpenSession
}: {
  items: HomeRecentWorkItem[]
  onOpenSession: (path: string) => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Box
      aria-label={homeCopy.recentStripLabel}
      data-phi-home-recent-strip="true"
      sx={RECENT_STRIP_SX}
    >
      {items.map(({ session, project }) => {
        const title = resolveSessionLabel(session)
        const projectName = project?.name
        const { badge: statusBadge, tone } = resolveSessionPillStatus(session)
        const ariaLabel = homeCopy.continueValueValue(
          title,
          projectName ?? homeCopy.ordinaryConversation
        )
        const tooltip = [title, projectName, statusBadge].filter(Boolean).join(' · ')
        return (
          <Tooltip
            key={session.path}
            title={tooltip}
            arrow
            placement="top"
            enterDelay={400}
            enterNextDelay={200}
            disableInteractive
          >
            <Box
              component="button"
              type="button"
              onClick={() => onOpenSession(session.path)}
              aria-label={ariaLabel}
              data-phi-home-recent-item="true"
              data-phi-snow-cap="true"
              sx={glassPillSx}
            >
              <Box component="span" aria-hidden="true" sx={STATUS_DOT_SX_BY_TONE[tone]} />
              <Typography component="span" variant="caption" noWrap sx={PILL_TITLE_SX}>
                {title}
              </Typography>
              {statusBadge ? (
                <Typography
                  component="span"
                  variant="caption"
                  noWrap
                  sx={tone === 'attention' ? STATUS_BADGE_SX_ATTENTION : STATUS_BADGE_SX_ACTIVE}
                >
                  {statusBadge}
                </Typography>
              ) : null}
              {projectName ? (
                <Typography component="span" variant="caption" noWrap sx={PILL_PROJECT_SX}>
                  · {projectName}
                </Typography>
              ) : null}
            </Box>
          </Tooltip>
        )
      })}
    </Box>
  )
})

const QuickStarterPills = memo(function QuickStarterPills({
  onSelectStarter
}: {
  onSelectStarter: (promptText: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const starters = [
    {
      id: 'analyze',
      label: homeCopy.starterAnalyzeDataLabel,
      prompt: homeCopy.starterAnalyzeDataPrompt
    },
    {
      id: 'codebase',
      label: homeCopy.starterExploreCodeLabel,
      prompt: homeCopy.starterExploreCodePrompt
    },
    {
      id: 'plan',
      label: homeCopy.starterPlanBuildLabel,
      prompt: homeCopy.starterPlanBuildPrompt
    }
  ]

  return (
    <Box
      aria-label={homeCopy.starterStripLabel}
      data-phi-home-starter-strip="true"
      sx={STARTER_STRIP_SX}
    >
      {starters.map((starter) => (
        <Box
          key={starter.id}
          component="button"
          type="button"
          onClick={() => onSelectStarter(starter.prompt)}
          data-phi-home-starter-item={starter.id}
          data-phi-snow-cap="true"
          sx={glassPillSx}
        >
          <Typography component="span" variant="caption" noWrap sx={STARTER_LABEL_SX}>
            {starter.label}
          </Typography>
        </Box>
      ))}
    </Box>
  )
})

export const HomeRecentStrip = memo(function HomeRecentStrip({
  recentWork,
  onOpenSession,
  onSelectStarter
}: {
  recentWork: HomeRecentWorkItem[]
  onOpenSession: (path: string) => void
  onSelectStarter: (promptText: string) => void
}): React.JSX.Element {
  const visibleItems = useMemo(() => recentWork.slice(0, MAX_RECENT_PILLS), [recentWork])
  return (
    <>
      <QuickStarterPills onSelectStarter={onSelectStarter} />
      {visibleItems.length > 0 ? (
        <RecentConversationPills items={visibleItems} onOpenSession={onOpenSession} />
      ) : null}
    </>
  )
})
