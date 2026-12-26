import {
  cloneElement,
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement
} from 'react'
import { Transition } from 'react-transition-group'
import { formatUserFacingError } from '../../lib/userFacingError'
import { GLASS_BACKDROP } from '../../minimalTheme/tokens'
import {
  Box,
  Chip,
  Dialog,
  Divider,
  InputAdornment,
  List,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import type { TransitionProps } from '@mui/material/transitions'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import { GoSearch } from 'react-icons/go'
import type { SearchScope } from '../../../../shared/searchTypes'
import { setUiLanguage, useUiLanguage } from '../../lib/i18n'
import {
  acquireUiTransitionBudget,
  MOTION_EASE_EXIT,
  MOTION_EASE_OUT,
  MOTION_SEARCH_SCROLL_ENTER_MS,
  MOTION_SEARCH_SCROLL_EXIT_MS,
  prefersReducedMotion
} from '../../lib/motionTokens'
import { navigationCopy } from '../../lib/navigationCopy'
import {
  workspaceGlassBackdropSx,
  workspaceGlassDialogSurface
} from '../../lib/workspaceAtmosphere'
import { useSearchJumpStore } from '../../lib/searchJumpStore'
import type { Project, SessionSummary } from '../../types'
import {
  SearchResultRows,
  type SearchDomainMode,
  type UnifiedSearchRow
} from './components/SearchResultRows'
import { useSessionSearchData } from './hooks/useSessionSearchData'
import {
  filterPaletteCommands,
  type MatchedPaletteCommand,
  type PaletteCommandItem
} from './lib/commandRegistry'
import { filterMatchedProjects, type MatchedProject } from './lib/projectSearch'
import { readRecentSearchQueries, saveRecentSearchQuery } from './lib/recentSearchQueries'

const EMPTY_MATCHED_COMMANDS: MatchedPaletteCommand[] = []
const EMPTY_UNIFIED_ROWS: UnifiedSearchRow[] = []
const MAX_PROJECT_RESULTS = 8
const MAX_PROJECTS_ONLY_RESULTS = 20

type PanelSearchScope = SearchScope | 'projects'

/**
 * Top-down hanging-scroll unfurl transition for the Search dialog.
 *
 * Animates `clip-path`, `transform`, and `opacity` directly on `.MuiDialog-paper`
 * via the Web Animations API (compositor thread, 0 forced synchronous reflow)
 * instead of `.MuiDialog-container` so Chromium keeps `backdrop-filter` intact.
 * On close, rolls up and fades out as a single unified layer (`fill: 'forwards'`)
 * to avoid any inner-content desync or flash.
 */
const SearchDialogTransition = forwardRef(function SearchDialogTransition(
  props: TransitionProps & {
    children: ReactElement<{ ref?: React.Ref<HTMLElement>; style?: CSSProperties }>
  },
  ref: React.Ref<HTMLElement>
) {
  const {
    appear = true,
    children,
    in: inProp,
    mountOnEnter,
    unmountOnExit,
    onEnter,
    onEntered,
    onEntering,
    onExit,
    onExited,
    onExiting,
    timeout = { enter: MOTION_SEARCH_SCROLL_ENTER_MS, exit: MOTION_SEARCH_SCROLL_EXIT_MS }
  } = props
  const nodeRef = useRef<HTMLElement | null>(null)
  const animationsRef = useRef<Animation[]>([])
  const budgetReleaseRef = useRef<(() => void) | null>(null)

  const cancelAll = (): void => {
    for (const animation of animationsRef.current) {
      animation.cancel()
    }
    animationsRef.current = []
    budgetReleaseRef.current?.()
    budgetReleaseRef.current = null
  }

  useEffect(() => () => cancelAll(), [])

  const setMergedRef = (node: HTMLElement | null): void => {
    nodeRef.current = node
    if (typeof ref === 'function') {
      ref(node)
    } else if (ref && typeof ref === 'object') {
      ;(ref as React.MutableRefObject<HTMLElement | null>).current = node
    }
  }

  const enterMs =
    typeof timeout === 'number' ? timeout : (timeout.enter ?? MOTION_SEARCH_SCROLL_ENTER_MS)
  const exitMs =
    typeof timeout === 'number' ? timeout : (timeout.exit ?? MOTION_SEARCH_SCROLL_EXIT_MS)

  const handleEnter = (isAppearing: boolean): void => {
    const container = nodeRef.current
    const paper = container?.querySelector('.MuiDialog-paper') as HTMLElement | null
    cancelAll()
    if (paper) {
      paper.style.opacity = '1'
      paper.style.transformOrigin = '50% 0%'
      paper.style.transform = 'translate3d(0, 0, 0) scaleY(1)'
      paper.style.clipPath = 'none'
      if (!prefersReducedMotion() && typeof paper.animate === 'function') {
        budgetReleaseRef.current = acquireUiTransitionBudget(enterMs)
        const paperAnim = paper.animate(
          [
            {
              opacity: 0,
              clipPath: 'inset(0% 0% 94% 0% round 0 0 16px 16px)',
              transform: 'translate3d(0, -10px, 0) scaleY(0.92)'
            },
            {
              offset: 0.38,
              opacity: 1,
              clipPath: 'inset(0% 0% 34% 0% round 0 0 16px 16px)',
              transform: 'translate3d(0, -2px, 0) scaleY(0.985)'
            },
            {
              opacity: 1,
              clipPath: 'inset(0% 0% 0% 0% round 0 0 16px 16px)',
              transform: 'translate3d(0, 0, 0) scaleY(1)'
            }
          ],
          { duration: enterMs, easing: MOTION_EASE_OUT }
        )
        const releaseEnterBudget = (): void => {
          budgetReleaseRef.current?.()
          budgetReleaseRef.current = null
        }
        paperAnim.onfinish = releaseEnterBudget
        paperAnim.oncancel = releaseEnterBudget
        animationsRef.current.push(paperAnim)

        const scrollBody = paper.querySelector(
          '[data-phi-search-scroll-body="true"]'
        ) as HTMLElement | null
        if (scrollBody && typeof scrollBody.animate === 'function') {
          animationsRef.current.push(
            scrollBody.animate(
              [
                { opacity: 0, transform: 'translate3d(0, -6px, 0)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0)' }
              ],
              {
                duration: Math.max(160, enterMs - 90),
                delay: 80,
                easing: MOTION_EASE_OUT,
                fill: 'backwards'
              }
            )
          )
        }

        const roller = paper.querySelector(
          '[data-phi-search-scroll-roller="true"]'
        ) as HTMLElement | null
        if (roller && typeof roller.animate === 'function') {
          animationsRef.current.push(
            roller.animate(
              [
                { opacity: 0, transform: 'translate3d(0, -100%, 0)' },
                { offset: 0.25, opacity: 0.85, transform: 'translate3d(0, 20%, 0)' },
                { offset: 0.82, opacity: 0.45, transform: 'translate3d(0, 92%, 0)' },
                { opacity: 0, transform: 'translate3d(0, 110%, 0)' }
              ],
              { duration: enterMs, easing: MOTION_EASE_OUT }
            )
          )
        }
      }
    }
    if (container) onEnter?.(container, isAppearing)
  }

  const handleExit = (): void => {
    const container = nodeRef.current
    const paper = container?.querySelector('.MuiDialog-paper') as HTMLElement | null
    cancelAll()
    if (paper) {
      paper.style.transformOrigin = '50% 0%'
      if (!prefersReducedMotion() && typeof paper.animate === 'function') {
        budgetReleaseRef.current = acquireUiTransitionBudget(exitMs)
        const exitAnim = paper.animate(
          [
            {
              opacity: 1,
              clipPath: 'inset(0% 0% 0% 0% round 0 0 16px 16px)',
              transform: 'translate3d(0, 0, 0) scaleY(1)'
            },
            {
              opacity: 0,
              clipPath: 'inset(0% 0% 78% 0% round 0 0 16px 16px)',
              transform: 'translate3d(0, -6px, 0) scaleY(0.96)'
            }
          ],
          { duration: exitMs, easing: MOTION_EASE_EXIT, fill: 'forwards' }
        )
        const releaseExitBudget = (): void => {
          budgetReleaseRef.current?.()
          budgetReleaseRef.current = null
        }
        exitAnim.onfinish = releaseExitBudget
        exitAnim.oncancel = releaseExitBudget
        animationsRef.current.push(exitAnim)
      } else {
        paper.style.opacity = '0'
      }
    }
    if (container) onExit?.(container)
  }

  return (
    <Transition
      appear={appear}
      in={inProp}
      mountOnEnter={mountOnEnter}
      unmountOnExit={unmountOnExit}
      nodeRef={nodeRef}
      timeout={timeout}
      onEnter={handleEnter}
      onEntering={(isAppearing) => {
        if (nodeRef.current) onEntering?.(nodeRef.current, isAppearing)
      }}
      onEntered={(isAppearing) => {
        if (nodeRef.current) onEntered?.(nodeRef.current, isAppearing)
      }}
      onExit={handleExit}
      onExiting={() => {
        if (nodeRef.current) onExiting?.(nodeRef.current)
      }}
      onExited={() => {
        if (nodeRef.current) onExited?.(nodeRef.current)
      }}
    >
      {(state) =>
        cloneElement(children, {
          ref: setMergedRef,
          style: {
            ...children.props.style,
            visibility: state === 'exited' && !inProp ? 'hidden' : undefined
          }
        })
      }
    </Transition>
  )
})

const SEARCH_DIALOG_SLOTS = { transition: SearchDialogTransition } as const
const SEARCH_TRANSITION_DURATION = {
  enter: MOTION_SEARCH_SCROLL_ENTER_MS,
  exit: MOTION_SEARCH_SCROLL_EXIT_MS
} as const

const SEARCH_PAPER_BASE_SX = {
  position: 'relative',
  mt: 'min(10vh, 90px)',
  mx: 2,
  borderRadius: 3,
  overflow: 'hidden'
} as const

const SEARCH_DIALOG_SX_TRANSLUCENT = {
  '& .MuiBackdrop-root': (theme: Theme) => ({
    backgroundColor:
      theme.palette.mode === 'dark' ? 'rgba(4, 8, 22, 0.30)' : 'rgba(15, 23, 42, 0.12)',
    backdropFilter: 'none',
    WebkitBackdropFilter: 'none'
  }),
  '& .MuiDialog-container': { alignItems: 'flex-start' },
  '& .MuiDialog-paper': (theme: Theme) => {
    const dark = theme.palette.mode === 'dark'
    return {
      ...SEARCH_PAPER_BASE_SX,
      backgroundImage: 'none',
      backgroundColor: alpha(theme.palette.background.paper, dark ? 0.28 : 0.48),
      backdropFilter: GLASS_BACKDROP.heavy,
      WebkitBackdropFilter: GLASS_BACKDROP.heavy,
      border: 1,
      borderColor: dark
        ? alpha(theme.palette.common.white, 0.14)
        : alpha(theme.palette.common.black, 0.09),
      boxShadow: dark
        ? '0 24px 60px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.10)'
        : '0 20px 50px rgba(15, 23, 42, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.68)'
    }
  }
} as const

const SEARCH_DIALOG_SX_GLASS = {
  '& .MuiBackdrop-root': (theme: Theme) => workspaceGlassBackdropSx(theme),
  '& .MuiDialog-container': { alignItems: 'flex-start' },
  '& .MuiDialog-paper': (theme: Theme) => ({
    ...SEARCH_PAPER_BASE_SX,
    ...workspaceGlassDialogSurface(theme)
  })
} as const

const SEARCH_ROLLER_SX: SxProps<Theme> = (theme) => ({
  position: 'absolute',
  inset: 0,
  pointerEvents: 'none',
  zIndex: 2,
  opacity: 0,
  backgroundImage: `linear-gradient(180deg, transparent 0%, ${alpha(
    theme.palette.mode === 'dark' ? theme.palette.common.white : theme.palette.text.primary,
    theme.palette.mode === 'dark' ? 0.08 : 0.045
  )} 88%, ${alpha(
    theme.palette.common.white,
    theme.palette.mode === 'dark' ? 0.16 : 0.45
  )} 97%, transparent 100%)`
})

const SEARCH_TRANSLUCENT_DIVIDER_SX = {
  borderColor: (theme: Theme) =>
    theme.palette.mode === 'dark'
      ? alpha(theme.palette.common.white, 0.1)
      : alpha(theme.palette.common.black, 0.08)
} as const

type SessionSearchPanelProps = {
  open?: boolean
  translucent?: boolean
  onClose: () => void
  sessions: SessionSummary[]
  projects: Project[]
  activeProjectId?: string | null
  activeCwd?: string
  onFetchProjectSessions: (
    workingDirectory: string,
    projectId?: string
  ) => Promise<SessionSummary[]>
  onSelectSession: (path: string) => Promise<void>
  onSelectProject?: (project: Project) => void | Promise<void>
  onOpenWorkspaceFile?: (path: string) => void | Promise<void>
  onNewConversation?: () => void | Promise<void>
  onOpenSettings?: () => void
  commands?: PaletteCommandItem[]
}

function parseDomainPrefix(rawQuery: string): { mode: SearchDomainMode; innerQuery: string } {
  const trimmed = rawQuery.trimStart()
  if (trimmed.startsWith('>')) return { mode: 'commands', innerQuery: trimmed.slice(1).trimStart() }
  if (trimmed.startsWith('@')) return { mode: 'files', innerQuery: trimmed.slice(1).trimStart() }
  if (trimmed.startsWith('#')) return { mode: 'sessions', innerQuery: trimmed.slice(1).trimStart() }
  return { mode: 'unified', innerQuery: rawQuery }
}

function buildDefaultCommands(
  uiLanguage: string,
  onNewConversation?: () => void | Promise<void>,
  onOpenSettings?: () => void
): PaletteCommandItem[] {
  const items: PaletteCommandItem[] = []
  if (onNewConversation) {
    items.push({
      id: 'new-conversation',
      label: navigationCopy.commandNewConversation,
      keywords: ['new', 'chat', 'session', 'conversation', '新建', '对话', '会话'],
      shortcut: '⌘N',
      run: onNewConversation
    })
  }
  if (onOpenSettings) {
    items.push({
      id: 'open-settings',
      label: navigationCopy.commandOpenSettings,
      keywords: ['settings', 'preferences', 'config', '设置', '偏好'],
      shortcut: '⌘,',
      run: onOpenSettings
    })
  }
  items.push({
    id: 'switch-language',
    label: navigationCopy.commandSwitchLanguage,
    keywords: ['language', 'english', 'chinese', 'i18n', '语言', '中文', '英文'],
    run: () => setUiLanguage(uiLanguage === 'zh-CN' ? 'en' : 'zh-CN')
  })
  return items
}

export const SessionSearchPanel = memo(function SessionSearchPanel({
  open = true,
  translucent = false,
  onClose,
  sessions,
  projects,
  activeProjectId = null,
  activeCwd = '',
  onFetchProjectSessions,
  onSelectSession,
  onSelectProject,
  onOpenWorkspaceFile,
  onNewConversation,
  onOpenSettings,
  commands
}: SessionSearchPanelProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()
  const requestSearchJump = useSearchJumpStore((state) => state.requestSearchJump)
  const clearSearchJump = useSearchJumpStore((state) => state.clearSearchJump)

  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<PanelSearchScope>('all')
  const [isComposing, setIsComposing] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(-1)
  const [recentQueries, setRecentQueries] = useState<string[]>(() => readRecentSearchQueries())
  const [openingItem, setOpeningItem] = useState(false)
  const [selectionError, setSelectionError] = useState<string | null>(null)
  const resultScrollRef = useRef<HTMLDivElement | null>(null)
  const resultListRef = useRef<HTMLUListElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const openingItemRef = useRef(false)

  const { mode, innerQuery } = useMemo(() => parseDomainPrefix(query), [query])
  const canFilterProjects = projects.length > 0 && Boolean(onSelectProject)
  const effectiveScope: PanelSearchScope =
    (scope === 'current_project' && !activeProjectId) ||
    (scope === 'projects' && (!canFilterProjects || mode === 'sessions'))
      ? 'all'
      : scope
  const isProjectsOnly = mode === 'unified' && effectiveScope === 'projects'

  const { sessionHits, fileHits, indexStatus, hasPendingFallback, hasUnavailableProjects } =
    useSessionSearchData({
      open,
      sessions,
      projects,
      activeProjectId,
      activeCwd,
      mode,
      innerQuery,
      scope: effectiveScope,
      canOpenWorkspaceFile: Boolean(onOpenWorkspaceFile),
      onFetchProjectSessions
    })

  const resolvedCommands = useMemo(
    () =>
      commands && commands.length > 0
        ? commands
        : buildDefaultCommands(uiLanguage, onNewConversation, onOpenSettings),
    [commands, onNewConversation, onOpenSettings, uiLanguage]
  )

  const matchedProjects = useMemo<MatchedProject[]>(() => {
    if (!open || !onSelectProject || mode !== 'unified') return []
    if (effectiveScope === 'current_project' || effectiveScope === 'title_only') return []
    const limit = isProjectsOnly ? MAX_PROJECTS_ONLY_RESULTS : MAX_PROJECT_RESULTS
    if (!innerQuery.trim()) {
      if (!isProjectsOnly) return []
      return projects.slice(0, limit).map((project) => ({
        project,
        nameHighlights: [],
        score: 1
      }))
    }
    return filterMatchedProjects(projects, innerQuery, limit)
  }, [effectiveScope, innerQuery, isProjectsOnly, mode, onSelectProject, open, projects])

  const matchedCommands = useMemo<MatchedPaletteCommand[]>(() => {
    if (!open || resolvedCommands.length === 0) return EMPTY_MATCHED_COMMANDS
    if (mode === 'commands') return filterPaletteCommands(resolvedCommands, innerQuery)
    if (
      mode === 'unified' &&
      !isProjectsOnly &&
      effectiveScope !== 'title_only' &&
      innerQuery.trim().length >= 2
    ) {
      return filterPaletteCommands(resolvedCommands, innerQuery).slice(0, 3)
    }
    return EMPTY_MATCHED_COMMANDS
  }, [effectiveScope, innerQuery, isProjectsOnly, mode, open, resolvedCommands])

  const unifiedRows = useMemo<UnifiedSearchRow[]>(() => {
    if (!open) return EMPTY_UNIFIED_ROWS
    if (mode === 'commands') {
      return matchedCommands.map((hit) => ({ kind: 'command', id: `cmd:${hit.command.id}`, hit }))
    }
    if (mode === 'files') {
      return fileHits.map((hit) => ({ kind: 'file', id: `file:${hit.path}`, hit }))
    }
    const rows: UnifiedSearchRow[] = []
    if (mode === 'unified') {
      for (const hit of matchedProjects) {
        rows.push({ kind: 'project', id: `project:${hit.project.id}`, hit })
      }
    }
    for (const hit of sessionHits) {
      rows.push({ kind: 'session', id: `session:${hit.sessionPath}`, hit })
    }
    if (mode === 'unified') {
      for (const hit of fileHits) rows.push({ kind: 'file', id: `file:${hit.path}`, hit })
      for (const hit of matchedCommands) {
        rows.push({ kind: 'command', id: `cmd:${hit.command.id}`, hit })
      }
    }
    return rows
  }, [fileHits, matchedCommands, matchedProjects, mode, open, sessionHits])

  const effectiveSelectedIndex =
    unifiedRows.length === 0
      ? -1
      : selectedIndex >= 0 && selectedIndex < unifiedRows.length
        ? selectedIndex
        : 0

  useEffect(() => {
    if (!open) return
    const rafId = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [open])

  useEffect(() => {
    if (!open || selectedIndex < 0) return
    const container = resultScrollRef.current
    if (!container) return
    if (effectiveSelectedIndex === 0 && container.scrollTop === 0) return
    const selectedEl = resultListRef.current?.querySelector(
      '[data-phi-search-selected="true"]'
    ) as HTMLElement | null
    if (!selectedEl) return
    const itemTop = selectedEl.offsetTop
    const itemBottom = itemTop + selectedEl.offsetHeight
    if (itemTop < container.scrollTop) {
      container.scrollTop = itemTop
    } else if (itemBottom > container.scrollTop + container.clientHeight) {
      container.scrollTop = itemBottom - container.clientHeight
    }
  }, [effectiveSelectedIndex, open, selectedIndex, unifiedRows])

  const dialogSlotProps = useMemo(
    () => ({
      transition: {
        onEntered: () => {
          inputRef.current?.focus({ preventScroll: true })
        },
        onExited: () => {
          setQuery('')
          setScope('all')
          setSelectedIndex(-1)
          setSelectionError(null)
        }
      }
    }),
    []
  )

  const activateRow = useCallback(
    async (row: UnifiedSearchRow): Promise<void> => {
      if (openingItemRef.current) return
      openingItemRef.current = true
      setOpeningItem(true)
      setSelectionError(null)
      try {
        if (query.trim().length >= 2 && mode !== 'commands') {
          setRecentQueries(saveRecentSearchQuery(query))
        }
        if (row.kind === 'project' && onSelectProject) {
          await onSelectProject(row.hit.project)
          onClose()
        } else if (row.kind === 'session') {
          if (row.hit.snippet?.eventId) {
            requestSearchJump({
              sessionPath: row.hit.sessionPath,
              eventId: row.hit.snippet.eventId,
              highlightQuery: innerQuery.trim()
            })
          }
          await onSelectSession(row.hit.sessionPath)
          onClose()
        } else if (row.kind === 'file' && onOpenWorkspaceFile) {
          await onOpenWorkspaceFile(row.hit.path)
          onClose()
        } else if (row.kind === 'command') {
          await row.hit.command.run()
          onClose()
        }
      } catch (error) {
        if (row.kind === 'session') clearSearchJump()
        setSelectionError(formatUserFacingError(error, navigationCopy.unableToOpenConversation))
      } finally {
        openingItemRef.current = false
        setOpeningItem(false)
      }
    },
    [
      clearSearchJump,
      innerQuery,
      mode,
      onClose,
      onOpenWorkspaceFile,
      onSelectProject,
      onSelectSession,
      query,
      requestSearchJump
    ]
  )

  const handleActivateRow = useCallback(
    (row: UnifiedSearchRow): void => {
      void activateRow(row)
    },
    [activateRow]
  )

  const scopes: Array<{ value: PanelSearchScope; label: string; disabled?: boolean }> = [
    { value: 'all', label: navigationCopy.scopeAll },
    {
      value: 'current_project',
      label: navigationCopy.scopeCurrentProject,
      disabled: !activeProjectId
    },
    { value: 'title_only', label: navigationCopy.scopeTitleOnly },
    {
      value: 'projects',
      label: navigationCopy.scopeProjectsOnly,
      disabled: !canFilterProjects
    }
  ]

  return (
    <Dialog
      open={open}
      onClose={onClose}
      disableScrollLock
      aria-label={navigationCopy.findConversations}
      fullWidth
      maxWidth="sm"
      slots={SEARCH_DIALOG_SLOTS}
      transitionDuration={SEARCH_TRANSITION_DURATION}
      slotProps={dialogSlotProps}
      data-phi-session-search-dialog="true"
      sx={translucent ? SEARCH_DIALOG_SX_TRANSLUCENT : SEARCH_DIALOG_SX_GLASS}
    >
      <Box aria-hidden data-phi-search-scroll-roller="true" sx={SEARCH_ROLLER_SX} />
      <Box sx={{ px: 2.25, pt: 2, pb: 1.25 }}>
        <TextField
          inputRef={inputRef}
          fullWidth
          variant="standard"
          placeholder={navigationCopy.searchAllPlaceholder}
          value={query}
          onCompositionStart={() => setIsComposing(true)}
          onCompositionEnd={() => setIsComposing(false)}
          onChange={(event) => {
            setQuery(event.target.value)
            setSelectedIndex(0)
            setSelectionError(null)
          }}
          onKeyDown={(event) => {
            if (isComposing || event.nativeEvent.isComposing) return
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              setSelectedIndex((index) => {
                if (unifiedRows.length === 0) return -1
                const current = index >= 0 && index < unifiedRows.length ? index : 0
                return (
                  (current + (event.key === 'ArrowDown' ? 1 : -1) + unifiedRows.length) %
                  unifiedRows.length
                )
              })
            } else if (
              event.key === 'Enter' &&
              effectiveSelectedIndex >= 0 &&
              effectiveSelectedIndex < unifiedRows.length
            ) {
              event.preventDefault()
              void activateRow(unifiedRows[effectiveSelectedIndex])
            }
          }}
          slotProps={{
            htmlInput: { 'aria-label': navigationCopy.searchConversations },
            input: {
              disableUnderline: true,
              startAdornment: (
                <InputAdornment position="start">
                  <GoSearch size={20} />
                </InputAdornment>
              ),
              sx: { fontSize: '1.02rem' }
            }
          }}
        />
        {mode !== 'commands' && mode !== 'files' && (
          <Stack direction="row" spacing={0.75} sx={{ mt: 1 }}>
            {scopes.map((item) => (
              <Chip
                key={item.value}
                size="small"
                label={item.label}
                disabled={item.disabled}
                color={effectiveScope === item.value ? 'primary' : 'default'}
                variant={effectiveScope === item.value ? 'filled' : 'outlined'}
                onClick={() => {
                  if (item.value === 'projects' && mode === 'sessions') {
                    setQuery(innerQuery)
                  }
                  setScope(item.value)
                  setSelectedIndex(0)
                  setSelectionError(null)
                  inputRef.current?.focus()
                }}
                sx={{ height: 24, fontSize: '0.75rem' }}
              />
            ))}
          </Stack>
        )}
      </Box>
      <Divider sx={translucent ? SEARCH_TRANSLUCENT_DIVIDER_SX : undefined} />
      <Box
        ref={resultScrollRef}
        data-phi-search-scroll-body="true"
        sx={{
          position: 'relative',
          px: 1,
          py: 1,
          maxHeight: 'min(60vh, 520px)',
          overflowY: 'auto'
        }}
      >
        {!query.trim() && recentQueries.length > 0 && (
          <Box sx={{ px: 1.5, pb: 1 }}>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
              {navigationCopy.recentSearches}
            </Typography>
            <Stack direction="row" spacing={0.75} useFlexGap sx={{ mt: 0.5, flexWrap: 'wrap' }}>
              {recentQueries.map((recent) => (
                <Chip
                  key={recent}
                  size="small"
                  label={recent}
                  variant="outlined"
                  onClick={() => {
                    setQuery(recent)
                    setSelectedIndex(0)
                    inputRef.current?.focus()
                  }}
                  sx={{ height: 22, fontSize: '0.74rem' }}
                />
              ))}
            </Stack>
          </Box>
        )}
        {indexStatus?.state === 'indexing' && !isProjectsOnly && (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ display: 'block', px: 1.5, pb: 0.75 }}
          >
            {navigationCopy.indexingProgress(
              indexStatus.indexedSessions,
              indexStatus.totalSessions
            )}
          </Typography>
        )}
        <List ref={resultListRef} dense disablePadding>
          <SearchResultRows
            mode={mode}
            innerQuery={innerQuery}
            projectHits={matchedProjects}
            sessionHits={sessionHits}
            fileHits={fileHits}
            commandHits={matchedCommands}
            selectedIndex={effectiveSelectedIndex}
            openingItem={openingItem}
            onSelectIndex={setSelectedIndex}
            onActivateRow={handleActivateRow}
          />
        </List>
        {unifiedRows.length === 0 && (
          <Typography variant="body2" color="text.secondary" sx={{ px: 1.5, py: 2 }}>
            {isProjectsOnly
              ? navigationCopy.noMatchingProjects
              : hasPendingFallback
                ? navigationCopy.findingProjectConversations
                : navigationCopy.noMatchingConversations}
          </Typography>
        )}
        {hasUnavailableProjects && (
          <Typography variant="caption" color="warning.main" sx={{ px: 1.5, py: 1 }}>
            {navigationCopy.someProjectsAreTemporarilyUnavailable}
          </Typography>
        )}
        {selectionError && (
          <Typography variant="body2" color="error.main" sx={{ px: 1.5, py: 1 }}>
            {selectionError}
          </Typography>
        )}
      </Box>
      <Divider sx={translucent ? SEARCH_TRANSLUCENT_DIVIDER_SX : undefined} />
      <Box sx={{ px: 2, py: 0.85, bgcolor: 'action.hover' }}>
        <Typography variant="caption" color="text.secondary" sx={{ fontSize: '0.72rem' }}>
          {navigationCopy.searchTips}
        </Typography>
      </Box>
    </Dialog>
  )
})
