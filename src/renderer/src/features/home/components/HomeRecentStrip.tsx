import { memo } from 'react'
import { Box, Typography } from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'
import { useUiLanguage } from '../../../lib/i18n'
import type { SessionSummary } from '../../../types'
import { homeCopy } from '../lib/homeCopy'
import type { HomeRecentWorkItem } from '../lib/homeOverview'

const MAX_RECENT_PILLS = 3

function resolveSessionLabel(session: SessionSummary): string {
  const raw = (session.name || session.firstMessage || session.path || '').trim()
  const singleLine = raw.replace(/\s+/g, ' ')
  return singleLine || homeCopy.ordinaryConversation
}

function resolveStatusDotColor(session: SessionSummary, theme: Theme): string {
  if (
    session.status === 'needs_approval' ||
    session.status === 'needs_input' ||
    session.status === 'failed'
  ) {
    return theme.palette.warning.main
  }
  if (session.status === 'running' || session.backgroundRunning) {
    return theme.palette.primary.main
  }
  return alpha(theme.palette.text.secondary, 0.45)
}

function glassPillSx(theme: Theme): Record<string, unknown> {
  const dark = theme.palette.mode === 'dark'
  return {
    appearance: 'none',
    font: 'inherit',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    maxWidth: { xs: '100%', sm: 230 },
    px: 1.35,
    py: 0.6,
    borderRadius: 999,
    border: 1,
    borderColor: dark
      ? alpha(theme.palette.common.white, 0.11)
      : alpha(theme.palette.common.black, 0.08),
    bgcolor: dark
      ? alpha(theme.palette.background.paper, 0.48)
      : alpha(theme.palette.background.paper, 0.68),
    backdropFilter: 'blur(12px)',
    color: 'text.secondary',
    cursor: 'pointer',
    transition:
      'border-color 160ms ease, background-color 160ms ease, transform 140ms ease, color 160ms ease',
    '&:hover': {
      color: 'text.primary',
      borderColor: alpha(theme.palette.primary.main, dark ? 0.48 : 0.42),
      bgcolor: dark
        ? alpha(theme.palette.background.paper, 0.72)
        : alpha(theme.palette.background.paper, 0.9),
      transform: 'translateY(-1px)'
    },
    '&:active': { transform: 'translateY(0) scale(0.985)' },
    '&:focus-visible': {
      outline: '2px solid',
      outlineColor: theme.palette.primary.main,
      outlineOffset: 2
    }
  }
}

const STRIP_CONTAINER_SX = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 1,
  mt: 2.25
} as const

function RecentConversationPills({
  items,
  onOpenSession
}: {
  items: HomeRecentWorkItem[]
  onOpenSession: (path: string) => void
}): React.JSX.Element {
  return (
    <Box
      aria-label={homeCopy.recentStripLabel}
      data-phi-home-recent-strip="true"
      sx={STRIP_CONTAINER_SX}
    >
      {items.map(({ session, project }) => {
        const title = resolveSessionLabel(session)
        const projectName = project?.name
        const ariaLabel = homeCopy.continueValueValue(
          title,
          projectName ?? homeCopy.ordinaryConversation
        )
        return (
          <Box
            key={session.path}
            component="button"
            type="button"
            onClick={() => onOpenSession(session.path)}
            aria-label={ariaLabel}
            title={projectName ? `${title} · ${projectName}` : title}
            data-phi-home-recent-item="true"
            data-phi-snow-cap="true"
            sx={glassPillSx}
          >
            <Box
              component="span"
              aria-hidden="true"
              sx={(theme) => ({
                width: 6,
                height: 6,
                borderRadius: '50%',
                flexShrink: 0,
                bgcolor: resolveStatusDotColor(session, theme)
              })}
            />
            <Typography
              component="span"
              variant="caption"
              noWrap
              sx={{ fontSize: '0.76rem', fontWeight: 500, color: 'text.primary', minWidth: 0 }}
            >
              {title}
            </Typography>
            {projectName ? (
              <Typography
                component="span"
                variant="caption"
                noWrap
                sx={{
                  fontSize: '0.7rem',
                  color: 'text.secondary',
                  opacity: 0.78,
                  maxWidth: 72,
                  flexShrink: 0
                }}
              >
                · {projectName}
              </Typography>
            ) : null}
          </Box>
        )
      })}
    </Box>
  )
}

function QuickStarterPills({
  onSelectStarter
}: {
  onSelectStarter: (promptText: string) => void
}): React.JSX.Element {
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
      sx={STRIP_CONTAINER_SX}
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
          <Typography
            component="span"
            variant="caption"
            noWrap
            sx={{ fontSize: '0.76rem', fontWeight: 500, color: 'inherit' }}
          >
            {starter.label}
          </Typography>
        </Box>
      ))}
    </Box>
  )
}

export const HomeRecentStrip = memo(function HomeRecentStrip({
  recentWork,
  sessionsLoading,
  onOpenSession,
  onSelectStarter
}: {
  recentWork: HomeRecentWorkItem[]
  sessionsLoading: boolean
  onOpenSession: (path: string) => void
  onSelectStarter: (promptText: string) => void
}): React.JSX.Element | null {
  useUiLanguage()
  if (recentWork.length > 0) {
    return (
      <RecentConversationPills
        items={recentWork.slice(0, MAX_RECENT_PILLS)}
        onOpenSession={onOpenSession}
      />
    )
  }
  if (sessionsLoading) return null
  return <QuickStarterPills onSelectStarter={onSelectStarter} />
})
