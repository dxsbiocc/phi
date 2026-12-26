import { memo } from 'react'
import { homeCopy } from '../lib/homeCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { Box, Button, Chip, Skeleton, Typography } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'

import { ResourceIcon, type ResourceIconProps } from '../../../components/ResourceIcon'
import { PhiIcons } from '../../../icons'
import { sessionDisplayTitle } from '../../../lib/sessionTitles'
import type { SessionStatus, SessionSummary } from '../../../types'
import { formatSessionActivity } from '../lib/homeActivity'
import {
  HOME_RECENT_WORK_LIMIT,
  type HomeRecentWorkItem,
  type HomeResourceCounts,
  type RankedWrapper
} from '../lib/homeOverview'
import { HomeResourceCategoryIcon } from './HomeResourceCategoryIcon'
import { HomeWrapperRanking } from './HomeWrapperRanking'
import { resourceCatalogCopy, resourceUi } from '../../../lib/resourceUi'

export interface HomeOverviewCardsProps {
  sessionsLoading?: boolean
  resourcesLoading?: boolean
  projectCount: number
  ordinaryConversationCount: number
  projectConversationCount: number
  projectConversationsLoading: boolean
  projectConversationsIncomplete: boolean
  runningCount: number
  attentionCount: number
  recentWork: HomeRecentWorkItem[]
  resources: HomeResourceCounts
  wrapperRanking: RankedWrapper[]
  wrapperRunCount: number
  onOpenSession: (path: string) => void
}

type HomeResourceKind = Exclude<ResourceIconProps['kind'], 'agent'>

const RESOURCE_PREVIEW_BOX_SX = {
  width: 42,
  height: 34,
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center'
} as const
const FALLBACK_KIND_COLOR: Record<HomeResourceKind, string> = {
  skill: 'primary.main',
  wrapper: 'info.main',
  mcp: 'warning.main',
  plugin: 'secondary.main'
}
const FALLBACK_ICON_BOX_SX: Record<HomeResourceKind, SxProps<Theme>> = {
  skill: {
    width: 32,
    height: 32,
    display: 'grid',
    placeItems: 'center',
    borderRadius: 1.25,
    bgcolor: 'action.hover',
    color: FALLBACK_KIND_COLOR.skill
  },
  wrapper: {
    width: 32,
    height: 32,
    display: 'grid',
    placeItems: 'center',
    borderRadius: 1.25,
    bgcolor: 'action.hover',
    color: FALLBACK_KIND_COLOR.wrapper
  },
  mcp: {
    width: 32,
    height: 32,
    display: 'grid',
    placeItems: 'center',
    borderRadius: 1.25,
    bgcolor: 'action.hover',
    color: FALLBACK_KIND_COLOR.mcp
  },
  plugin: {
    width: 32,
    height: 32,
    display: 'grid',
    placeItems: 'center',
    borderRadius: 1.25,
    bgcolor: 'action.hover',
    color: FALLBACK_KIND_COLOR.plugin
  }
}
const RECENT_CARD_SX = {
  width: '100%',
  height: '100%',
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
  border: 1,
  borderColor: 'divider',
  borderRadius: 3,
  bgcolor: 'background.paper',
  p: { xs: 2, md: 2.5 }
} as const
const RECENT_LIST_SX = {
  display: 'flex',
  flex: 1,
  flexDirection: 'column',
  gap: 0.75,
  // Keep space for the same four rows while loading or showing an empty state.
  minHeight: HOME_RECENT_WORK_LIMIT * 62 + (HOME_RECENT_WORK_LIMIT - 1) * 6
} as const
const RECENT_WORK_BUTTON_SX: SxProps<Theme> = {
  minWidth: 0,
  minHeight: 62,
  px: 1.25,
  py: 0.75,
  display: 'flex',
  alignItems: 'center',
  gap: 1.25,
  border: 1,
  borderColor: 'divider',
  borderRadius: 2,
  bgcolor: 'background.paper',
  color: 'text.primary',
  textAlign: 'left',
  textTransform: 'none',
  '&:hover, &.Mui-focusVisible': {
    borderColor: 'primary.main',
    bgcolor: (theme) => alpha(theme.palette.primary.main, 0.06)
  }
}
const RECENT_WORK_ICON_BOX_SX: SxProps<Theme> = {
  width: 32,
  height: 32,
  flexShrink: 0,
  display: 'grid',
  placeItems: 'center',
  borderRadius: 1.5,
  bgcolor: (theme) => alpha(theme.palette.primary.main, 0.1),
  color: 'primary.main'
}
const RECENT_CHAT_ICON_SX = { fontSize: 17 } as const
const RECENT_CONTENT_SX = { flex: 1, minWidth: 0 } as const
const RECENT_TITLE_SX = { fontWeight: 700 } as const
const RECENT_STATUS_CHIP_SX = {
  width: 88,
  flexShrink: 0,
  alignSelf: 'center',
  '& .MuiChip-label': { width: '100%', textAlign: 'center' }
} as const
const RECENT_ARROW_ICON_SX = { fontSize: 17, color: 'text.secondary' } as const
const SKELETON_ROW_SX = {
  minHeight: 62,
  px: 1.25,
  py: 0.75,
  display: 'flex',
  alignItems: 'center',
  gap: 1.25,
  border: 1,
  borderColor: 'divider',
  borderRadius: 2,
  bgcolor: 'background.paper'
} as const
const FLEX_SHRINK_ZERO_SX = { flexShrink: 0 } as const
const EMPTY_RECENT_BOX_SX = {
  flex: 1,
  display: 'grid',
  placeContent: 'center',
  textAlign: 'center',
  p: 2
} as const
const EMPTY_RECENT_HINT_SX = { mt: 0.5 } as const
const RESOURCES_CARD_SX = {
  minWidth: 0,
  border: 1,
  borderColor: 'divider',
  height: '100%',
  borderRadius: 3,
  bgcolor: 'background.paper',
  px: { xs: 2, md: 2.5 },
  py: 1.5
} as const
const RESOURCES_HEADER_SX = { fontWeight: 750 } as const
const RESOURCES_LIST_SX = { mt: 0.75, display: 'block' } as const
const RESOURCE_ROW_SX = {
  display: 'flex',
  alignItems: 'center',
  gap: 1.25,
  py: 0.5,
  borderBottom: 1,
  borderColor: 'divider'
} as const
const RESOURCE_ROW_LAST_SX = {
  display: 'flex',
  alignItems: 'center',
  gap: 1.25,
  py: 0.5,
  borderBottom: 0,
  borderColor: 'divider'
} as const
const INLINE_SKELETON_SX = { display: 'inline-block', verticalAlign: 'top' } as const
const COUNT_SKELETON_SX = {
  display: 'inline-block',
  verticalAlign: 'top',
  justifySelf: 'end'
} as const
const RESOURCE_COUNT_GRID_SX = {
  width: 144,
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) 5em',
  columnGap: 0.5,
  alignItems: 'center',
  flexShrink: 0
} as const
const RESOURCE_COUNT_NUM_SX = {
  fontSize: 23,
  fontWeight: 750,
  fontVariantNumeric: 'tabular-nums',
  lineHeight: 1,
  textAlign: 'right',
  whiteSpace: 'nowrap'
} as const
const RESOURCE_ACTIVE_LABEL_SX = {
  width: '5em',
  display: 'flex',
  justifyContent: 'space-between',
  whiteSpace: 'nowrap',
  fontSize: '0.75rem',
  lineHeight: 1.2,
  color: 'text.secondary'
} as const
const OVERVIEW_GRID_SX = {
  display: 'grid',
  gridTemplateColumns: { xs: '1fr', lg: 'minmax(0, 1.75fr) minmax(290px, 0.85fr)' },
  gap: 2,
  mt: 2,
  alignItems: 'start'
} as const

const resourceRows = [
  {
    key: 'skills',
    get label() {
      return resourceUi.skills
    },
    get activeLabel() {
      return resourceUi.enabled
    },
    kind: 'skill'
  },
  {
    key: 'wrappers',
    get label() {
      return resourceUi.wrappers
    },
    get activeLabel() {
      return resourceCatalogCopy.available
    },
    kind: 'wrapper'
  },
  {
    key: 'connectors',
    get label() {
      return resourceUi.connectors
    },
    get activeLabel() {
      return resourceUi.enabled
    },
    kind: 'mcp'
  },
  {
    key: 'plugins',
    get label() {
      return resourceUi.plugins
    },
    get activeLabel() {
      return resourceUi.enabled
    },
    kind: 'plugin'
  }
] as const satisfies ReadonlyArray<{
  key: keyof HomeResourceCounts
  label: string
  activeLabel: string
  kind: HomeResourceKind
}>

const statusPresentation: Record<
  SessionStatus,
  { label: string; color: 'default' | 'success' | 'warning' | 'error' | 'info' }
> = {
  idle: {
    get label() {
      return homeCopy.readyToContinue
    },
    color: 'default'
  },
  queued: {
    get label() {
      return homeCopy.queued
    },
    color: 'default'
  },
  running: {
    get label() {
      return homeCopy.inProgress
    },
    color: 'info'
  },
  needs_approval: {
    get label() {
      return homeCopy.awaitingApproval
    },
    color: 'warning'
  },
  needs_input: {
    get label() {
      return homeCopy.awaitingReply
    },
    color: 'warning'
  },
  failed: {
    get label() {
      return homeCopy.needsAttention
    },
    color: 'error'
  },
  completed_unread: {
    get label() {
      return homeCopy.completed
    },
    color: 'success'
  }
}

function recentSessionStatus(session: SessionSummary): (typeof statusPresentation)[SessionStatus] {
  if (
    session.backgroundRunning &&
    session.status !== 'queued' &&
    session.status !== 'running' &&
    session.status !== 'needs_approval' &&
    session.status !== 'needs_input'
  ) {
    return { label: homeCopy.backgroundRunning, color: 'info' }
  }
  if (session.status === 'queued' && typeof session.queuePosition === 'number') {
    return { label: homeCopy.queuedPosition(session.queuePosition), color: 'default' }
  }
  if (session.status === 'idle' && session.lastRunOutcome === 'completed') {
    return { label: homeCopy.completed, color: 'success' }
  }
  return statusPresentation[session.status]
}

const ResourcePreview = memo(function ResourcePreview({
  resource,
  loading,
  kind
}: {
  resource: HomeResourceCounts[keyof HomeResourceCounts]
  loading: boolean
  kind: HomeResourceKind
}): React.JSX.Element {
  useUiLanguage()
  const icons = resource.icons ?? []
  return (
    <Box data-phi-home-resource-icon={kind} sx={RESOURCE_PREVIEW_BOX_SX}>
      {loading && icons.length === 0 ? (
        <Skeleton variant="rounded" width={32} height={32} />
      ) : icons.length > 0 ? (
        icons.map((icon, index) => (
          <Box
            key={icon.key}
            sx={{
              width: 32,
              height: 32,
              flexShrink: 0,
              border: 1,
              borderColor: 'divider',
              borderRadius: 1.25,
              bgcolor: 'background.paper',
              ml: index === 0 ? 0 : -1.75,
              zIndex: icons.length - index,
              overflow: 'hidden'
            }}
          >
            <ResourceIcon icon={icon} kind={kind} size={30} fallbackSize={18} />
          </Box>
        ))
      ) : (
        <Box sx={FALLBACK_ICON_BOX_SX[kind]}>
          <HomeResourceCategoryIcon kind={kind} />
        </Box>
      )}
    </Box>
  )
})

export const HomeRecentWorkCard = memo(function HomeRecentWorkCard({
  sessionsLoading = false,
  projectConversationsLoading,
  recentWork,
  onOpenSession
}: HomeOverviewCardsProps): React.JSX.Element {
  useUiLanguage()
  const conversationsLoading = sessionsLoading || projectConversationsLoading

  return (
    <Box data-phi-home-primary-card="true" sx={RECENT_CARD_SX}>
      <Box
        data-phi-home-recent-state={
          conversationsLoading ? 'loading' : recentWork.length > 0 ? 'ready' : 'empty'
        }
        aria-busy={conversationsLoading}
        sx={RECENT_LIST_SX}
      >
        {recentWork.map(({ session, project }) => {
          const title = sessionDisplayTitle(session)
          const status = recentSessionStatus(session)
          const scope = project
            ? `${project.name} · ${project.location.kind === 'ssh' ? homeCopy.remote : homeCopy.local}`
            : homeCopy.ordinaryConversation
          return (
            <Button
              key={session.path}
              aria-label={homeCopy.continueValueValue(title, scope)}
              onClick={() => onOpenSession(session.path)}
              sx={RECENT_WORK_BUTTON_SX}
            >
              <Box sx={RECENT_WORK_ICON_BOX_SX}>
                <PhiIcons.nav.chat sx={RECENT_CHAT_ICON_SX} />
              </Box>
              <Box data-phi-home-session-content="true" sx={RECENT_CONTENT_SX}>
                <Typography noWrap sx={RECENT_TITLE_SX}>
                  {title}
                </Typography>
                <Typography variant="caption" color="text.secondary" noWrap title={scope}>
                  {scope} · {formatSessionActivity(session)} ·{' '}
                  {`${session.messageCount} ${homeCopy.messages}`}
                </Typography>
              </Box>
              <Chip
                data-phi-home-session-status="true"
                size="small"
                color={status.color}
                variant="soft"
                label={status.label}
                sx={RECENT_STATUS_CHIP_SX}
              />
              <PhiIcons.action.back sx={RECENT_ARROW_ICON_SX} />
            </Button>
          )
        })}
        {conversationsLoading ? (
          Array.from(
            { length: Math.max(0, HOME_RECENT_WORK_LIMIT - recentWork.length) },
            (_, index) => (
              <Box
                key={`loading-${index}`}
                data-phi-home-session-skeleton="true"
                aria-hidden="true"
                sx={SKELETON_ROW_SX}
              >
                <Skeleton variant="rounded" width={32} height={32} sx={FLEX_SHRINK_ZERO_SX} />
                <Box sx={RECENT_CONTENT_SX}>
                  <Skeleton width="70%" height={24} />
                  <Skeleton width="50%" height={18} />
                </Box>
                <Skeleton variant="rounded" width={88} height={24} sx={FLEX_SHRINK_ZERO_SX} />
                <Skeleton variant="circular" width={17} height={17} sx={FLEX_SHRINK_ZERO_SX} />
              </Box>
            )
          )
        ) : recentWork.length === 0 ? (
          <Box sx={EMPTY_RECENT_BOX_SX}>
            <Typography variant="body2" color="text.secondary">
              {homeCopy.noConversationsToContinue}
            </Typography>
            <Typography variant="caption" color="text.secondary" sx={EMPTY_RECENT_HINT_SX}>
              {homeCopy.chooseAProjectOrStartANewConversation}
            </Typography>
          </Box>
        ) : null}
      </Box>
    </Box>
  )
})

export const HomeResourcesCard = memo(function HomeResourcesCard({
  resourcesLoading = false,
  resources,
  wrapperRanking,
  wrapperRunCount
}: HomeOverviewCardsProps): React.JSX.Element {
  useUiLanguage()
  return (
    <Box data-phi-home-resources-card="true" sx={RESOURCES_CARD_SX}>
      <Typography variant="subtitle1" sx={RESOURCES_HEADER_SX}>
        {resourceCatalogCopy.resourceOverview}
      </Typography>
      <Typography variant="caption" color="text.secondary">
        {resourceCatalogCopy.resourceOverviewScope}
      </Typography>
      <Box sx={RESOURCES_LIST_SX}>
        {resourceRows.map(({ key, label, activeLabel, kind }, index) => {
          const resource = resources[key]
          const isLoading = Boolean(resourcesLoading || resource.loading)
          return (
            <Box
              key={key}
              data-phi-home-resource={key}
              data-phi-home-resource-loading={isLoading ? 'true' : undefined}
              sx={index < resourceRows.length - 1 ? RESOURCE_ROW_SX : RESOURCE_ROW_LAST_SX}
            >
              <ResourcePreview resource={resource} loading={isLoading} kind={kind} />
              <Box sx={RECENT_CONTENT_SX}>
                <Typography variant="body2" sx={RECENT_TITLE_SX}>
                  {label}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {isLoading ? (
                    <Skeleton component="span" width={48} height={18} sx={INLINE_SKELETON_SX} />
                  ) : (
                    resourceCatalogCopy.total(resource.total)
                  )}
                </Typography>
              </Box>
              <Box
                aria-label={
                  isLoading
                    ? resourceCatalogCopy.resourceLoading(label)
                    : resourceCatalogCopy.resourceCounts(
                        label,
                        resource.active,
                        activeLabel,
                        resource.total
                      )
                }
                sx={RESOURCE_COUNT_GRID_SX}
              >
                <Typography component="span" sx={RESOURCE_COUNT_NUM_SX}>
                  {isLoading ? (
                    <Skeleton component="span" width={28} height={23} sx={COUNT_SKELETON_SX} />
                  ) : (
                    resource.active
                  )}
                </Typography>
                <Box component="span" sx={RESOURCE_ACTIVE_LABEL_SX}>
                  {Array.from(activeLabel, (character, characterIndex) => (
                    <Box component="span" key={`${key}-${characterIndex}`}>
                      {character}
                    </Box>
                  ))}
                </Box>
              </Box>
            </Box>
          )
        })}
      </Box>
      <HomeWrapperRanking ranking={wrapperRanking} totalRuns={wrapperRunCount} embedded />
    </Box>
  )
})

export const HomeOverviewCards = memo(function HomeOverviewCards(
  props: HomeOverviewCardsProps
): React.JSX.Element {
  return (
    <Box sx={OVERVIEW_GRID_SX}>
      <HomeRecentWorkCard {...props} />
      <HomeResourcesCard {...props} />
    </Box>
  )
})
