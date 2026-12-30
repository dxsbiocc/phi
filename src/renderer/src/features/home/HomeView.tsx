import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Box, Button, IconButton, Stack, Typography, useMediaQuery } from '@mui/material'
import { alpha, useTheme } from '@mui/material/styles'
import { PhiIcons } from '../../icons'
import { useUiLanguage } from '../../lib/i18n'
import { GLASS_BACKDROP } from '../../minimalTheme/tokens'
import { homeCopy } from './lib/homeCopy'

import type { ModelOption, Project, SessionSummary, ThinkingLevel } from '../../types'
import GlowCursor from './components/GlowCursor'
import { HomeAtmosphericSkyStage } from './components/HomeCelestialBackdrop'
import { HomeWeatherAtmosphereCanvas } from './components/HomeWeatherAtmosphereCanvas'
import { HomeWeatherHeader } from './components/HomeWeatherCapsule'
import { HomeRecentStrip } from './components/HomeRecentStrip'
import { HOME_COLUMN_MAX_WIDTH } from './lib/homeColumn'
import {
  HomePrompt,
  type HomeComposerResources,
  type HomeExternalDraft,
  type HomePromptRequest
} from './components/HomePrompt'
import { useSessionBackgroundActivity } from '../jobs/hooks/useBackgroundJobsData'
import { withSessionBackgroundActivity } from '../jobs/lib/sessionBackgroundActivity'
import { useSessionStore } from '../../stores/sessionStore'
import type { HomeProjectSelection } from './hooks/useHomePrompt'
import { resolveHomePromptModel } from './lib/homePromptModel'
import { selectHomeRecentWork, type HomeRecentWorkItem } from './lib/homeOverview'

interface HomeViewProps {
  sessions: SessionSummary[]
  sessionsLoading: boolean
  projects: Project[]
  projectSessionRefreshKey?: number
  onFetchProjectSessions: (project: Project) => Promise<SessionSummary[]>
  lastClosedSessionPath: string | null
  models: ModelOption[]
  selectedModel: ModelOption | null
  savedSelectedModel?: ModelOption | null
  thinkingLevel: ThinkingLevel
  busy: boolean
  onSelectModel: (model: ModelOption | null) => void
  onSelectThinkingLevel: (level: ThinkingLevel) => void
  projectSelection: HomeProjectSelection | null
  onNewProject: () => void
  onOpenSession: (path: string) => void
  onStartPrompt: (request: HomePromptRequest) => Promise<void>
  composerResources?: HomeComposerResources
  personaMarkdown?: string | null
  showPersonaSetupHint?: boolean
  onOpenPersonaSetup?: () => void
  onDismissPersonaSetup?: () => void
  /** Left inset applied when Home sky bleeds behind the translucent left chrome. */
  contentLeftInsetPx?: number
  /** Right inset applied when Home sky bleeds behind a docked translucent right panel. */
  contentRightInsetPx?: number
  /** Synchronized inset transition when side panels animate open or closed. */
  insetTransition?: string
  /** When false (theme-all background style), hides the weather/time sky stage so the unified theme canvas takes over. */
  useSkyBackdrop?: boolean
  /** True when the app window shell already mounts the persistent atmospheric sky stage. */
  skyProvidedByShell?: boolean
}

const EMPTY_PROJECT_WORK: HomeRecentWorkItem[] = []
let cachedHomeProjectWorkResult: { key: string; work: HomeRecentWorkItem[] } | null = null

function recentWorkItemSignature(item: HomeRecentWorkItem): string {
  const { session, project } = item
  return [
    session.path,
    session.name ?? '',
    session.firstMessage ?? '',
    session.status ?? '',
    session.unreadKind ?? '',
    session.backgroundRunning ? '1' : '0',
    String(session.messageCount ?? 0),
    session.lastActivityAt ?? '',
    session.modified ?? '',
    project?.id ?? '',
    project?.name ?? ''
  ].join('\0')
}

function areRecentWorkListsEqual(prev: HomeRecentWorkItem[], next: HomeRecentWorkItem[]): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  return prev.every(
    (item, index) => recentWorkItemSignature(item) === recentWorkItemSignature(next[index])
  )
}

function useHomeRecentWork(
  sessions: SessionSummary[],
  projects: Project[],
  projectSessionRefreshKey: number,
  onFetchProjectSessions: (project: Project) => Promise<SessionSummary[]>,
  lastClosedSessionPath: string | null
): HomeRecentWorkItem[] {
  const sessionBackgroundActivity = useSessionBackgroundActivity()
  const storeRefreshSequence = useSessionStore((state) => state.projectSessionRefreshSequence)
  const effectiveRefreshKey = projectSessionRefreshKey + storeRefreshSequence
  const projectScopeKey = `${effectiveRefreshKey}|${projects.map((project) => project.id).join('|')}`
  const projectsRef = useRef(projects)
  useLayoutEffect(() => {
    projectsRef.current = projects
  }, [projects])
  const [projectResult, setProjectResult] = useState<{
    key: string
    work: HomeRecentWorkItem[]
  } | null>(() => cachedHomeProjectWorkResult)
  // Stale-while-revalidate: keep showing the last fetched project sessions while
  // background refresh fetches the new snapshot so Home reminder pills never unmount/flicker.
  const activeProjectIds = useMemo(() => new Set(projects.map((project) => project.id)), [projects])
  const projectWork = useMemo(() => {
    if (projects.length === 0) return EMPTY_PROJECT_WORK
    const source =
      projectResult?.key === projectScopeKey
        ? projectResult.work
        : cachedHomeProjectWorkResult?.key === projectScopeKey
          ? cachedHomeProjectWorkResult.work
          : (projectResult?.work ?? cachedHomeProjectWorkResult?.work ?? EMPTY_PROJECT_WORK)
    if (source.length === 0) return EMPTY_PROJECT_WORK
    if (source.every((item) => !item.project || activeProjectIds.has(item.project.id))) {
      return source
    }
    return source.filter((item) => !item.project || activeProjectIds.has(item.project.id))
  }, [activeProjectIds, projectResult, projectScopeKey, projects.length])

  useEffect(() => {
    if (cachedHomeProjectWorkResult?.key === projectScopeKey) return
    const currentProjects = projectsRef.current
    if (currentProjects.length === 0) return
    let active = true
    void Promise.allSettled(
      currentProjects.map(async (project): Promise<HomeRecentWorkItem[]> => {
        const projectSessions = await onFetchProjectSessions(project)
        return projectSessions.map((session) => ({ session, project }))
      })
    ).then((results) => {
      if (!active) return
      const nextWork = results.flatMap((result) =>
        result.status === 'fulfilled' ? result.value : []
      )
      setProjectResult((prev) => {
        const stableWork =
          prev && areRecentWorkListsEqual(prev.work, nextWork) ? prev.work : nextWork
        const next = { key: projectScopeKey, work: stableWork }
        cachedHomeProjectWorkResult = next
        return next
      })
    })
    return () => {
      active = false
    }
  }, [onFetchProjectSessions, projectScopeKey])

  return useMemo(() => {
    const enrichedSessions = sessions.map((session) =>
      withSessionBackgroundActivity(session, sessionBackgroundActivity)
    )
    const enrichedProjectWork = projectWork.map(({ session, project }) => ({
      session: withSessionBackgroundActivity(session, sessionBackgroundActivity),
      project
    }))
    return selectHomeRecentWork(enrichedSessions, enrichedProjectWork, lastClosedSessionPath)
  }, [lastClosedSessionPath, projectWork, sessionBackgroundActivity, sessions])
}

const PERSONA_HINT_PILL_SX = {
  pointerEvents: 'auto',
  width: 'fit-content',
  maxWidth: HOME_COLUMN_MAX_WIDTH,
  px: 1.5,
  py: 0.65,
  borderRadius: 999,
  backgroundClip: 'padding-box',
  alignItems: 'center',
  justifyContent: 'space-between',
  border: 1,
  borderColor: (theme: { palette: { mode: string; common: { white: string; black: string } } }) =>
    theme.palette.mode === 'dark'
      ? alpha(theme.palette.common.white, 0.11)
      : alpha(theme.palette.common.black, 0.08),
  bgcolor: (theme: { palette: { mode: string; background: { paper: string } } }) =>
    alpha(theme.palette.background.paper, theme.palette.mode === 'dark' ? 0.56 : 0.78),
  backdropFilter: GLASS_BACKDROP.light,
  WebkitBackdropFilter: GLASS_BACKDROP.light,
  boxShadow: (theme: { palette: { mode: string } }) =>
    theme.palette.mode === 'dark'
      ? '0 8px 24px rgba(0, 0, 0, 0.28)'
      : '0 8px 24px rgba(15, 23, 42, 0.08)'
} as const

const PERSONA_HINT_WRAPPER_SX = {
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: { xs: 16, sm: 22 },
  zIndex: 2,
  display: 'flex',
  justifyContent: 'center',
  px: { xs: 2, sm: 3 },
  pointerEvents: 'none',
  '@media (prefers-reduced-motion: reduce)': {
    transition: 'none !important'
  }
} as const

/**
 * Floating bottom-anchored persona hint. Positioned out of normal document flow
 * so showing or dismissing it causes 0px reflow to the hero, composer, or recent strip.
 */
const HomePersonaHintBanner = memo(function HomePersonaHintBanner({
  onOpenPersonaSetup,
  onDismissPersonaSetup,
  leftInsetPx = 0,
  rightInsetPx = 0,
  insetTransition
}: {
  onOpenPersonaSetup: () => void
  onDismissPersonaSetup?: () => void
  leftInsetPx?: number
  rightInsetPx?: number
  insetTransition?: string
}): React.JSX.Element {
  const horizontalShiftPx = (leftInsetPx - rightInsetPx) / 2
  const wrapperStyle = useMemo(
    () => ({
      transform: horizontalShiftPx !== 0 ? `translate3d(${horizontalShiftPx}px, 0, 0)` : 'none',
      willChange: horizontalShiftPx !== 0 ? 'transform' : undefined,
      transition: insetTransition
    }),
    [horizontalShiftPx, insetTransition]
  )
  return (
    <Box style={wrapperStyle} sx={PERSONA_HINT_WRAPPER_SX}>
      <Stack
        direction="row"
        spacing={1}
        data-phi-home-persona-hint="true"
        sx={PERSONA_HINT_PILL_SX}
      >
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', minWidth: 0 }}>
          <PhiIcons.settings.persona
            fontSize="small"
            sx={{ color: 'primary.main', flexShrink: 0 }}
          />
          <Typography variant="body2" color="text.secondary" noWrap>
            {homeCopy.personaHintTitle}
          </Typography>
        </Stack>
        <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', flexShrink: 0 }}>
          <Button size="small" onClick={onOpenPersonaSetup}>
            {homeCopy.personaHintAction}
          </Button>
          {onDismissPersonaSetup ? (
            <IconButton
              size="small"
              aria-label={homeCopy.dismissPersonaHint}
              onClick={onDismissPersonaSetup}
              sx={{ color: 'text.secondary' }}
            >
              <PhiIcons.action.close fontSize="small" />
            </IconButton>
          ) : null}
        </Stack>
      </Stack>
    </Box>
  )
})

const DARK_GLOW_STYLE = {
  position: 'fixed',
  inset: 0,
  zIndex: 0,
  pointerEvents: 'none',
  opacity: 0.55
} as const

const LIGHT_GLOW_STYLE = {
  position: 'fixed',
  inset: 0,
  zIndex: 0,
  pointerEvents: 'none',
  opacity: 0.65
} as const

const HOME_ROOT_SX = {
  flex: 1,
  minWidth: 0,
  minHeight: 0,
  position: 'relative',
  overflow: 'hidden'
} as const

const HomeGlowLayer = memo(function HomeGlowLayer({
  prefersReducedMotion
}: {
  prefersReducedMotion: boolean
}): React.JSX.Element | null {
  const muiTheme = useTheme()
  if (prefersReducedMotion) return null
  const darkTheme = muiTheme.palette.mode === 'dark'
  return (
    <GlowCursor
      data-phi-home-glow="true"
      color={muiTheme.palette.primary.main}
      secondaryColor={muiTheme.palette.primary.light}
      intensity={darkTheme ? 0.85 : 0.8}
      trailWidth={2.6}
      linger={1.2}
      glow={darkTheme ? 0.78 : 0.7}
      clickBurst
      theme={muiTheme.palette.mode}
      blendMode={darkTheme ? 'screen' : 'normal'}
      style={darkTheme ? DARK_GLOW_STYLE : LIGHT_GLOW_STYLE}
    />
  )
})

function useAskWeatherForecast(
  models: ModelOption[],
  selectedModel: ModelOption | null,
  onStartPrompt: (request: HomePromptRequest) => Promise<void>
): (promptText: string) => Promise<void> {
  return useCallback(
    async (promptText: string): Promise<void> => {
      const resolved = resolveHomePromptModel(models, selectedModel, null)
      await onStartPrompt({
        text: promptText,
        projectId: null,
        permissionMode: 'auto',
        workMode: 'auto',
        model: resolved.selectedModel
          ? {
              providerId: resolved.selectedModel.providerId,
              modelId: resolved.selectedModel.modelId
            }
          : null
      })
    },
    [models, onStartPrompt, selectedModel]
  )
}

const HOME_SCROLL_SX = {
  position: 'absolute',
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  zIndex: 1,
  overflowY: 'auto',
  px: { xs: 2, sm: 3, lg: 4 },
  overflowX: 'clip'
} as const

/**
 * Top-anchored column (`justifyContent: 'flex-start'`) instead of vertical flexbox
 * centering so dynamically inserted/dismissed elements below the composer (recent strip,
 * starters, hints) never shift the weather capsule, greeting, or prompt box vertically.
 */
const HOME_COLUMN_SX = {
  boxSizing: 'border-box',
  minHeight: '100%',
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'flex-start',
  width: '100%',
  maxWidth: HOME_COLUMN_MAX_WIDTH,
  mx: 'auto',
  pt: { xs: '17vh', sm: '22vh' },
  pb: { xs: 10, sm: 12 },
  '@media (prefers-reduced-motion: reduce)': {
    transition: 'none !important'
  }
} as const

export const HomeView = memo(function HomeView(props: HomeViewProps): React.JSX.Element {
  useUiLanguage()
  const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)')
  const [externalDraft, setExternalDraft] = useState<HomeExternalDraft | null>(null)
  const recentWork = useHomeRecentWork(
    props.sessions,
    props.projects,
    props.projectSessionRefreshKey ?? 0,
    props.onFetchProjectSessions,
    props.lastClosedSessionPath
  )
  const effectiveSelectedModel =
    props.savedSelectedModel !== undefined ? props.savedSelectedModel : props.selectedModel
  const handleAskWeatherForecast = useAskWeatherForecast(
    props.models,
    effectiveSelectedModel,
    props.onStartPrompt
  )
  const handleSelectStarter = useCallback((promptText: string): void => {
    setExternalDraft((prev) => ({ key: (prev?.key ?? 0) + 1, text: promptText }))
  }, [])

  const contentLeftInsetPx = props.contentLeftInsetPx ?? 0
  const contentRightInsetPx = props.contentRightInsetPx ?? 0
  const insetTransition = props.insetTransition
  const horizontalShiftPx = (contentLeftInsetPx - contentRightInsetPx) / 2
  const totalHorizontalInsetPx = contentLeftInsetPx + contentRightInsetPx
  const useSkyBackdrop = props.useSkyBackdrop ?? true
  const skyProvidedByShell = props.skyProvidedByShell ?? false
  const columnStyle = useMemo(
    () => ({
      maxWidth:
        totalHorizontalInsetPx > 0
          ? `min(${HOME_COLUMN_MAX_WIDTH}px, calc(100% - ${totalHorizontalInsetPx}px))`
          : HOME_COLUMN_MAX_WIDTH,
      transform: horizontalShiftPx !== 0 ? `translate3d(${horizontalShiftPx}px, 0, 0)` : 'none',
      willChange: horizontalShiftPx !== 0 ? 'transform' : undefined,
      transition: insetTransition
    }),
    [horizontalShiftPx, insetTransition, totalHorizontalInsetPx]
  )

  return (
    <Box component="section" aria-labelledby="home-heading" sx={HOME_ROOT_SX}>
      {useSkyBackdrop && !skyProvidedByShell ? (
        <HomeAtmosphericSkyStage prefersReducedMotion={prefersReducedMotion} />
      ) : null}
      <HomeGlowLayer prefersReducedMotion={prefersReducedMotion} />
      <Box sx={HOME_SCROLL_SX}>
        <Box style={columnStyle} sx={HOME_COLUMN_SX}>
          <HomeWeatherHeader disabled={props.busy} onAskForecast={handleAskWeatherForecast} />
          <HomePrompt
            projects={props.projects}
            models={props.models}
            selectedModel={effectiveSelectedModel}
            thinkingLevel={props.thinkingLevel}
            busy={props.busy}
            onSelectModel={props.onSelectModel}
            onSelectThinkingLevel={props.onSelectThinkingLevel}
            projectSelection={props.projectSelection}
            externalDraft={externalDraft}
            personaMarkdown={props.personaMarkdown}
            onNewProject={props.onNewProject}
            onStart={props.onStartPrompt}
            composerResources={props.composerResources}
          />
          <HomeRecentStrip
            recentWork={recentWork}
            onOpenSession={props.onOpenSession}
            onSelectStarter={handleSelectStarter}
          />
        </Box>
      </Box>
      {useSkyBackdrop ? (
        <HomeWeatherAtmosphereCanvas prefersReducedMotion={prefersReducedMotion} />
      ) : null}
      {props.showPersonaSetupHint && props.onOpenPersonaSetup ? (
        <HomePersonaHintBanner
          onOpenPersonaSetup={props.onOpenPersonaSetup}
          onDismissPersonaSetup={props.onDismissPersonaSetup}
          leftInsetPx={contentLeftInsetPx}
          rightInsetPx={contentRightInsetPx}
          insetTransition={insetTransition}
        />
      ) : null}
    </Box>
  )
})
