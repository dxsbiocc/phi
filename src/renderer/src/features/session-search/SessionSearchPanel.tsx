import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatUserFacingError } from '../../lib/userFacingError'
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
import { GoSearch } from 'react-icons/go'
import type { SearchScope } from '../../../../shared/searchTypes'
import { setUiLanguage, useUiLanguage } from '../../lib/i18n'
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
import { filterMatchedProjects, type MatchedProject } from './lib/projectSearch'
import { readRecentSearchQueries, saveRecentSearchQuery } from './lib/recentSearchQueries'

const MAX_PROJECT_RESULTS = 8
const MAX_PROJECTS_ONLY_RESULTS = 20

type PanelSearchScope = SearchScope | 'projects'

type SessionSearchPanelProps = {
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

export function SessionSearchPanel({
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
    if (!onSelectProject || mode !== 'unified') return []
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
  }, [effectiveScope, innerQuery, isProjectsOnly, mode, onSelectProject, projects])

  const matchedCommands = useMemo<MatchedPaletteCommand[]>(() => {
    if (resolvedCommands.length === 0) return []
    if (mode === 'commands') return filterPaletteCommands(resolvedCommands, innerQuery)
    if (
      mode === 'unified' &&
      !isProjectsOnly &&
      effectiveScope !== 'title_only' &&
      innerQuery.trim().length >= 2
    ) {
      return filterPaletteCommands(resolvedCommands, innerQuery).slice(0, 3)
    }
    return []
  }, [effectiveScope, innerQuery, isProjectsOnly, mode, resolvedCommands])

  const unifiedRows = useMemo<UnifiedSearchRow[]>(() => {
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
  }, [fileHits, matchedCommands, matchedProjects, mode, sessionHits])

  const effectiveSelectedIndex =
    unifiedRows.length === 0
      ? -1
      : selectedIndex >= 0 && selectedIndex < unifiedRows.length
        ? selectedIndex
        : 0

  useEffect(() => {
    if (effectiveSelectedIndex < 0) return
    resultListRef.current
      ?.querySelector('[data-phi-search-selected="true"]')
      ?.scrollIntoView({ block: 'nearest' })
  }, [effectiveSelectedIndex, unifiedRows])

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
      open
      onClose={onClose}
      aria-label={navigationCopy.findConversations}
      fullWidth
      maxWidth="sm"
      data-phi-session-search-dialog="true"
      sx={{
        '& .MuiDialog-container': { alignItems: 'flex-start' },
        '& .MuiDialog-paper': { mt: 'min(10vh, 90px)', mx: 2, borderRadius: 3, overflow: 'hidden' }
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
      <Divider />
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
      <Divider />
      <Box sx={{ px: 2, py: 0.85, bgcolor: 'action.hover' }}>
        <Typography variant="caption" color="text.secondary" sx={{ fontSize: '0.72rem' }}>
          {navigationCopy.searchTips}
        </Typography>
      </Box>
    </Dialog>
  )
}
