import { memo, useId, useMemo, useState, type KeyboardEvent } from 'react'
import { Box, Collapse, Typography } from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'
import { PhiIcons } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import { GLASS_BACKDROP } from '../../../minimalTheme/tokens'
import type { SessionSummary } from '../../../types'
import { homeCopy } from '../lib/homeCopy'
import type { HomeRecentWorkItem } from '../lib/homeOverview'

const MAX_ACTIONABLE_ITEMS = 4
const COMPACT_STRIP_MAX_WIDTH = 420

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
    maxWidth: { xs: '100%', sm: COMPACT_STRIP_MAX_WIDTH },
    px: 1.4,
    py: 0.62,
    borderRadius: 999,
    backgroundClip: 'padding-box',
    border: 1,
    borderColor: dark
      ? alpha(theme.palette.common.white, 0.14)
      : alpha(theme.palette.common.black, 0.09),
    bgcolor: alpha(theme.palette.background.paper, dark ? 0.28 : 0.44),
    backdropFilter: GLASS_BACKDROP.heavy,
    WebkitBackdropFilter: GLASS_BACKDROP.heavy,
    boxShadow: dark
      ? '0 8px 24px rgba(0, 0, 0, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.08)'
      : '0 8px 24px rgba(15, 23, 42, 0.05)',
    color: 'text.secondary',
    cursor: 'pointer',
    transition:
      'border-color 160ms ease, background-color 160ms ease, transform 140ms ease, color 160ms ease',
    '&:hover': {
      color: 'text.primary',
      borderColor: alpha(theme.palette.primary.main, dark ? 0.45 : 0.36),
      bgcolor: alpha(theme.palette.background.paper, dark ? 0.38 : 0.58)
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

const expandedPanelSxCache = new WeakMap<Theme, Record<string, unknown>>()

function expandedPanelSx(theme: Theme): Record<string, unknown> {
  const cached = expandedPanelSxCache.get(theme)
  if (cached) return cached
  const dark = theme.palette.mode === 'dark'
  const style: Record<string, unknown> = {
    mt: 1,
    mx: 'auto',
    width: '100%',
    maxWidth: COMPACT_STRIP_MAX_WIDTH,
    p: 0.75,
    borderRadius: 3,
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    backgroundClip: 'padding-box',
    border: 1,
    borderColor: dark
      ? alpha(theme.palette.common.white, 0.14)
      : alpha(theme.palette.common.black, 0.09),
    bgcolor: alpha(theme.palette.background.paper, dark ? 0.28 : 0.44),
    backdropFilter: GLASS_BACKDROP.heavy,
    WebkitBackdropFilter: GLASS_BACKDROP.heavy,
    boxShadow: dark
      ? '0 18px 48px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.10)'
      : '0 16px 40px rgba(15, 23, 42, 0.08)'
  }
  expandedPanelSxCache.set(theme, style)
  return style
}

const listRowSxCache = new WeakMap<Theme, Record<string, unknown>>()

function listRowSx(theme: Theme): Record<string, unknown> {
  const cached = listRowSxCache.get(theme)
  if (cached) return cached
  const dark = theme.palette.mode === 'dark'
  const style: Record<string, unknown> = {
    appearance: 'none',
    font: 'inherit',
    border: 0,
    background: 'transparent',
    width: '100%',
    borderRadius: '10px',
    display: 'flex',
    alignItems: 'center',
    gap: 0.9,
    px: 1.15,
    py: 0.75,
    textAlign: 'left',
    color: 'text.secondary',
    cursor: 'pointer',
    transition: 'background-color 140ms ease, color 140ms ease',
    '&:hover': {
      color: 'text.primary',
      bgcolor: dark
        ? alpha(theme.palette.common.white, 0.08)
        : alpha(theme.palette.common.black, 0.045),
      '& [data-phi-row-arrow="true"]': {
        opacity: 0.85,
        transform: 'translateX(2px)'
      }
    },
    '&:focus-visible': {
      outline: '2px solid',
      outlineColor: theme.palette.primary.main,
      outlineOffset: -2
    },
    '@media (prefers-reduced-motion: reduce)': {
      transition: 'none',
      '&:hover [data-phi-row-arrow="true"]': { transform: 'none' }
    }
  }
  listRowSxCache.set(theme, style)
  return style
}

const projectTagSxCache = new WeakMap<Theme, Record<string, unknown>>()

function projectTagSx(theme: Theme): Record<string, unknown> {
  const cached = projectTagSxCache.get(theme)
  if (cached) return cached
  const dark = theme.palette.mode === 'dark'
  const style: Record<string, unknown> = {
    fontSize: '0.69rem',
    fontWeight: 550,
    lineHeight: 1.3,
    color: 'text.secondary',
    px: 0.7,
    py: 0.12,
    borderRadius: 1,
    bgcolor: dark
      ? alpha(theme.palette.common.white, 0.08)
      : alpha(theme.palette.common.black, 0.05),
    maxWidth: 88,
    flexShrink: 0
  }
  projectTagSxCache.set(theme, style)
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

const RECENT_CONTAINER_SX = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  width: '100%',
  mt: 1.25
} as const

const SUMMARY_PRIMARY_SX = {
  fontSize: '0.76rem',
  fontWeight: 550,
  color: 'text.primary',
  flexShrink: 0
} as const

const SUMMARY_HINT_SX = {
  fontSize: '0.73rem',
  color: 'text.secondary',
  opacity: 0.82,
  minWidth: 0,
  maxWidth: { xs: 140, sm: 200 }
} as const

const ROW_TITLE_SX = {
  fontSize: '0.77rem',
  fontWeight: 500,
  color: 'text.primary',
  flex: 1,
  minWidth: 0
} as const

const ROW_ARROW_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  color: 'text.secondary',
  opacity: 0.45,
  flexShrink: 0,
  transition: 'opacity 140ms ease, transform 140ms ease'
} as const

const STARTER_LABEL_SX = { fontSize: '0.76rem', fontWeight: 500, color: 'inherit' } as const

type EnrichedRecentItem = {
  item: HomeRecentWorkItem
  title: string
  projectName: string | undefined
  status: SessionPillStatus
}

function summarizeActionableEntries(entries: readonly EnrichedRecentItem[]): {
  tone: 'attention' | 'active'
  primary: string
  hint: string | null
} {
  const attentionEntries = entries.filter((entry) => entry.status.tone === 'attention')
  if (attentionEntries.length > 0) {
    const lead = attentionEntries[0]
    const leadLabel = lead.projectName ?? lead.title
    return {
      tone: 'attention',
      primary: homeCopy.recentAttentionSummary(attentionEntries.length),
      hint:
        attentionEntries.length > 1
          ? homeCopy.recentSummaryAndMore(leadLabel)
          : leadLabel
    }
  }

  const lead = entries[0]
  const leadLabel = lead.projectName ?? lead.title
  return {
    tone: 'active',
    primary: homeCopy.recentActiveSummary(entries.length),
    hint: entries.length > 1 ? homeCopy.recentSummaryAndMore(leadLabel) : leadLabel
  }
}

const ActionableWorkStrip = memo(function ActionableWorkStrip({
  entries,
  onOpenSession
}: {
  entries: EnrichedRecentItem[]
  onOpenSession: (path: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape' && expanded) {
      event.stopPropagation()
      setExpanded(false)
    }
  }

  if (entries.length === 1) {
    const entry = entries[0]
    const ariaLabel = homeCopy.continueValueValue(
      entry.title,
      entry.projectName ?? homeCopy.ordinaryConversation
    )
    return (
      <Box
        aria-label={homeCopy.recentStripLabel}
        data-phi-home-recent-strip="true"
        sx={RECENT_CONTAINER_SX}
      >
        <Box
          component="button"
          type="button"
          onClick={() => onOpenSession(entry.item.session.path)}
          aria-label={ariaLabel}
          data-phi-home-recent-item="true"
          data-phi-snow-cap="true"
          sx={glassPillSx}
        >
          <Box component="span" aria-hidden="true" sx={STATUS_DOT_SX_BY_TONE[entry.status.tone]} />
          {entry.projectName ? (
            <Typography component="span" variant="caption" noWrap sx={projectTagSx}>
              {entry.projectName}
            </Typography>
          ) : null}
          <Typography
            component="span"
            variant="caption"
            noWrap
            sx={{ ...SUMMARY_PRIMARY_SX, minWidth: 0, flexShrink: 1 }}
          >
            {entry.title}
          </Typography>
          {entry.status.badge ? (
            <Typography
              component="span"
              variant="caption"
              noWrap
              sx={
                entry.status.tone === 'attention'
                  ? STATUS_BADGE_SX_ATTENTION
                  : STATUS_BADGE_SX_ACTIVE
              }
            >
              {entry.status.badge}
            </Typography>
          ) : null}
          <Box component="span" aria-hidden="true" sx={ROW_ARROW_SX}>
            <PhiIcons.action.back size={13} />
          </Box>
        </Box>
      </Box>
    )
  }

  const summary = summarizeActionableEntries(entries)

  return (
    <Box
      aria-label={homeCopy.recentStripLabel}
      data-phi-home-recent-strip="true"
      onKeyDown={handleKeyDown}
      sx={RECENT_CONTAINER_SX}
    >
      <Box
        component="button"
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        aria-controls={panelId}
        data-phi-home-recent-summary="true"
        data-phi-snow-cap="true"
        sx={glassPillSx}
      >
        <Box component="span" aria-hidden="true" sx={STATUS_DOT_SX_BY_TONE[summary.tone]} />
        <Typography component="span" variant="caption" noWrap sx={SUMMARY_PRIMARY_SX}>
          {summary.primary}
        </Typography>
        {summary.hint ? (
          <Typography component="span" variant="caption" noWrap sx={SUMMARY_HINT_SX}>
            · {summary.hint}
          </Typography>
        ) : null}
        <Box
          component="span"
          aria-hidden="true"
          sx={{
            display: 'inline-flex',
            alignItems: 'center',
            color: 'text.secondary',
            opacity: 0.72,
            flexShrink: 0,
            transform: expanded ? 'rotate(180deg)' : 'rotate(0deg)',
            transition: 'transform 160ms ease',
            '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
          }}
        >
          <PhiIcons.action.expand size={14} />
        </Box>
      </Box>

      <Collapse in={expanded} timeout={180} unmountOnExit sx={{ width: '100%' }}>
        <Box id={panelId} data-phi-home-recent-list="true" sx={expandedPanelSx}>
          {entries.map((entry) => {
            const ariaLabel = homeCopy.continueValueValue(
              entry.title,
              entry.projectName ?? homeCopy.ordinaryConversation
            )
            return (
              <Box
                key={entry.item.session.path}
                component="button"
                type="button"
                onClick={() => onOpenSession(entry.item.session.path)}
                aria-label={ariaLabel}
                data-phi-home-recent-item="true"
                sx={listRowSx}
              >
                <Box
                  component="span"
                  aria-hidden="true"
                  sx={STATUS_DOT_SX_BY_TONE[entry.status.tone]}
                />
                {entry.projectName ? (
                  <Typography component="span" variant="caption" noWrap sx={projectTagSx}>
                    {entry.projectName}
                  </Typography>
                ) : null}
                <Typography component="span" variant="caption" noWrap sx={ROW_TITLE_SX}>
                  {entry.title}
                </Typography>
                {entry.status.badge ? (
                  <Typography
                    component="span"
                    variant="caption"
                    noWrap
                    sx={
                      entry.status.tone === 'attention'
                        ? STATUS_BADGE_SX_ATTENTION
                        : STATUS_BADGE_SX_ACTIVE
                    }
                  >
                    {entry.status.badge}
                  </Typography>
                ) : null}
                <Box
                  component="span"
                  aria-hidden="true"
                  data-phi-row-arrow="true"
                  sx={ROW_ARROW_SX}
                >
                  <PhiIcons.action.back size={13} />
                </Box>
              </Box>
            )
          })}
        </Box>
      </Collapse>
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
  const uiLanguage = useUiLanguage()
  const actionableEntries = useMemo(() => {
    void uiLanguage
    const entries: EnrichedRecentItem[] = []
    for (const item of recentWork) {
      const status = resolveSessionPillStatus(item.session)
      if (status.tone === 'idle') continue
      entries.push({
        item,
        title: resolveSessionLabel(item.session),
        projectName: item.project?.name,
        status
      })
      if (entries.length >= MAX_ACTIONABLE_ITEMS) break
    }
    return entries
  }, [recentWork, uiLanguage])

  return (
    <>
      <QuickStarterPills onSelectStarter={onSelectStarter} />
      {actionableEntries.length > 0 ? (
        <ActionableWorkStrip entries={actionableEntries} onOpenSession={onOpenSession} />
      ) : null}
    </>
  )
})
