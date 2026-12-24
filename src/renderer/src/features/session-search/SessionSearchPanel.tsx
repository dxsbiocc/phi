import { forwardRef, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { formatUserFacingError } from '../../lib/userFacingError'
import {
  Box,
  Chip,
  Dialog,
  Divider,
  Grow,
  InputAdornment,
  List,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import type { TransitionProps } from '@mui/material/transitions'
import { alpha, type Theme } from '@mui/material/styles'
import { GoSearch } from 'react-icons/go'
import type { SearchScope } from '../../../../shared/searchTypes'
import { setUiLanguage, useUiLanguage } from '../../lib/i18n'
import {
  MOTION_EASE_OUT,
  MOTION_POPOVER_ENTER_MS,
  MOTION_POPOVER_EXIT_MS
} from '../../lib/motionTokens'
import { navigationCopy } from '../../lib/navigationCopy'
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
import { readRecentSearchQueries, saveRecentSearchQuery } from './lib/recentSearchQueries'

const SearchDialogTransition = forwardRef(function SearchDialogTransition(
  props: TransitionProps & { children: ReactElement },
  ref: React.Ref<unknown>
) {
  return (
    <Grow
      ref={ref}
      {...props}
      easing={{ enter: MOTION_EASE_OUT, exit: 'cubic-bezier(0.4, 0, 1, 1)' }}
    />
  )
})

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

export function SessionSearchPanel({
  open = true,
  translucent = false,
  onClose,
  sessions,
  projects,
  activeProjectId = null,
  activeCwd = '',
  onFetchProjectSessions,
  onSelectSession,
  onOpenWorkspaceFile,
  onNewConversation,
  onOpenSettings,
  commands
}: SessionSearchPanelProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()
  const requestSearchJump = useSearchJumpStore((state) => state.requestSearchJump)
  const clearSearchJump = useSearchJumpStore((state) => state.clearSearchJump)

  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<SearchScope>('all')
  const [isComposing, setIsComposing] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(-1)
  const [recentQueries, setRecentQueries] = useState<string[]>(() => readRecentSearchQueries())
  const [openingItem, setOpeningItem] = useState(false)
  const [selectionError, setSelectionError] = useState<string | null>(null)
  const resultListRef = useRef<HTMLUListElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const { mode, innerQuery } = useMemo(() => parseDomainPrefix(query), [query])
  const { sessionHits, fileHits, indexStatus, hasPendingFallback, hasUnavailableProjects } =
    useSessionSearchData({
      sessions,
      projects,
      activeProjectId,
      activeCwd,
      mode,
      innerQuery,
      scope,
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

  const matchedCommands = useMemo<MatchedPaletteCommand[]>(() => {
    if (resolvedCommands.length === 0) return []
    if (mode === 'commands') return filterPaletteCommands(resolvedCommands, innerQuery)
    if (mode === 'unified' && innerQuery.trim().length >= 2) {
      return filterPaletteCommands(resolvedCommands, innerQuery).slice(0, 3)
    }
    return []
  }, [innerQuery, mode, resolvedCommands])

  const unifiedRows = useMemo<UnifiedSearchRow[]>(() => {
    if (mode === 'commands') {
      return matchedCommands.map((hit) => ({ kind: 'command', id: `cmd:${hit.command.id}`, hit }))
    }
    if (mode === 'files') {
      return fileHits.map((hit) => ({ kind: 'file', id: `file:${hit.path}`, hit }))
    }
    const rows: UnifiedSearchRow[] = sessionHits.map((hit) => ({
      kind: 'session',
      id: `session:${hit.sessionPath}`,
      hit
    }))
    if (mode === 'unified') {
      for (const hit of fileHits) rows.push({ kind: 'file', id: `file:${hit.path}`, hit })
      for (const hit of matchedCommands) {
        rows.push({ kind: 'command', id: `cmd:${hit.command.id}`, hit })
      }
    }
    return rows
  }, [fileHits, matchedCommands, mode, sessionHits])

  const effectiveSelectedIndex =
    unifiedRows.length === 0
      ? -1
      : selectedIndex >= 0 && selectedIndex < unifiedRows.length
        ? selectedIndex
        : 0

  useEffect(() => {
    resultListRef.current
      ?.querySelector('[data-phi-search-selected="true"]')
      ?.scrollIntoView({ block: 'nearest' })
  }, [effectiveSelectedIndex, unifiedRows])

  const activateRow = async (row: UnifiedSearchRow): Promise<void> => {
    if (openingItem) return
    setOpeningItem(true)
    setSelectionError(null)
    try {
      if (query.trim().length >= 2 && mode !== 'commands') {
        setRecentQueries(saveRecentSearchQuery(query))
      }
      if (row.kind === 'session') {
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
      setOpeningItem(false)
    }
  }

  const scopes: Array<{ value: SearchScope; label: string; disabled?: boolean }> = [
    { value: 'all', label: navigationCopy.scopeAll },
    {
      value: 'current_project',
      label: navigationCopy.scopeCurrentProject,
      disabled: !activeProjectId
    },
    { value: 'title_only', label: navigationCopy.scopeTitleOnly }
  ]

  return (
    <Dialog
      open={open}
      onClose={onClose}
      aria-label={navigationCopy.findConversations}
      fullWidth
      maxWidth="sm"
      slots={{ transition: SearchDialogTransition }}
      transitionDuration={{ enter: MOTION_POPOVER_ENTER_MS, exit: MOTION_POPOVER_EXIT_MS }}
      slotProps={{
        transition: {
          onEntered: () => {
            inputRef.current?.focus()
          },
          onExited: () => {
            setQuery('')
            setSelectedIndex(-1)
            setSelectionError(null)
          }
        }
      }}
      data-phi-session-search-dialog="true"
      sx={{
        '& .MuiBackdrop-root': (theme: Theme) =>
          translucent
            ? {
                backgroundColor:
                  theme.palette.mode === 'dark' ? 'rgba(4, 8, 22, 0.28)' : 'rgba(15, 23, 42, 0.12)',
                backdropFilter: 'blur(6px)',
                WebkitBackdropFilter: 'blur(6px)'
              }
            : {},
        '& .MuiDialog-container': { alignItems: 'flex-start' },
        '& .MuiDialog-paper': (theme: Theme) => {
          const dark = theme.palette.mode === 'dark'
          return {
            mt: 'min(10vh, 90px)',
            mx: 2,
            borderRadius: 3,
            overflow: 'hidden',
            transformOrigin: 'top center !important',
            ...(translucent
              ? {
                  backgroundImage: 'none',
                  backgroundColor: alpha(theme.palette.background.paper, dark ? 0.28 : 0.48),
                  backdropFilter: 'blur(28px) saturate(170%)',
                  WebkitBackdropFilter: 'blur(28px) saturate(170%)',
                  border: 1,
                  borderColor: dark
                    ? alpha(theme.palette.common.white, 0.14)
                    : alpha(theme.palette.common.black, 0.09),
                  boxShadow: dark
                    ? '0 24px 60px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.10)'
                    : '0 20px 50px rgba(15, 23, 42, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.68)'
                }
              : {})
          }
        }
      }}
    >
      <Box sx={{ px: 2.25, pt: 2, pb: 1.25 }}>
        <TextField
          inputRef={inputRef}
          autoFocus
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
                color={scope === item.value ? 'primary' : 'default'}
                variant={scope === item.value ? 'filled' : 'outlined'}
                onClick={() => {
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
      <Divider
        sx={
          translucent
            ? {
                borderColor: (theme) =>
                  theme.palette.mode === 'dark'
                    ? alpha(theme.palette.common.white, 0.1)
                    : alpha(theme.palette.common.black, 0.08)
              }
            : undefined
        }
      />
      <Box sx={{ px: 1, py: 1, maxHeight: 'min(60vh, 520px)', overflowY: 'auto' }}>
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
        {indexStatus?.state === 'indexing' && (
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
            sessionHits={sessionHits}
            fileHits={fileHits}
            commandHits={matchedCommands}
            selectedIndex={effectiveSelectedIndex}
            openingItem={openingItem}
            onSelectIndex={setSelectedIndex}
            onActivateRow={(row) => void activateRow(row)}
          />
        </List>
        {unifiedRows.length === 0 && (
          <Typography variant="body2" color="text.secondary" sx={{ px: 1.5, py: 2 }}>
            {hasPendingFallback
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
      <Divider />
      <Box sx={{ px: 2, py: 0.85, bgcolor: 'action.hover' }}>
        <Typography variant="caption" color="text.secondary" sx={{ fontSize: '0.72rem' }}>
          {navigationCopy.searchTips}
        </Typography>
      </Box>
    </Dialog>
  )
}
