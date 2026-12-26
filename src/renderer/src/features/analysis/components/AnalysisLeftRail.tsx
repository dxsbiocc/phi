import { analysisCopy } from '../lib/analysisUiCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { useMemo, type ReactNode } from 'react'
import {
  Box,
  Button,
  Divider,
  IconButton,
  List,
  ListItemButton,
  ListItemText,
  Tab,
  Tabs,
  Tooltip,
  Typography
} from '@mui/material'
import { PhiIcons, fileIconForPath } from '../../../icons'
import { compactPath, type NotebookListEntry } from '../lib/notebookViewModel'
import type { AnalysisNotebookRegistry } from '../../../types'

export type LeftPanel = 'chat' | 'notebooks'

const AddIcon = PhiIcons.action.add
const ChatIcon = PhiIcons.nav.chat
const NotebookIcon = PhiIcons.file.jupyter
const RefreshIcon = PhiIcons.action.refresh
const isMac = typeof window !== 'undefined' && window.platform === 'darwin'
const macContentTopGap = 8
const leftRailMacChromeHeight = 36
const leftRailTabWidth = 116
const collapsedRailWidth = 44

const CHAT_PANEL_ROOT_SX = {
  display: 'flex',
  minHeight: 0,
  flex: 1,
  flexDirection: 'column'
} as const
const CHAT_PANEL_PATH_WRAP_SX = { px: 1, pb: 0.75, pt: 1 } as const
const CHAT_PANEL_PATH_SX = { display: 'block', fontFamily: 'var(--font-mono)' } as const
const CHAT_PANEL_BODY_SX = { flex: 1, minHeight: 0, overflowY: 'auto', p: 1.5 } as const
const NOTEBOOK_LIST_SX = { px: 0.75, py: 0.75 } as const
const NOTEBOOK_LIST_HEADER_SX = {
  px: 0.75,
  pb: 1,
  display: 'flex',
  alignItems: 'center',
  gap: 1
} as const
const NOTEBOOK_LIST_TITLE_SX = { flex: 1, minWidth: 0 } as const
const NOTEBOOK_LIST_MESSAGE_SX = { px: 1, py: 1.5 } as const
const NOTEBOOK_LIST_INIT_BTN_SX = { mt: 1 } as const
const NOTEBOOK_LIST_TRUNCATED_SX = { display: 'block', px: 1, pb: 1 } as const
const NOTEBOOK_ITEM_SX = { alignItems: 'flex-start', mx: 0, mb: 0.5, py: 1 } as const
const NOTEBOOK_ITEM_TEXT_SLOT_PROPS = {
  primary: {
    noWrap: true,
    sx: { fontFamily: 'var(--font-mono)', fontSize: '0.82rem', fontWeight: 700 }
  },
  secondary: { sx: { fontSize: '0.76rem' } }
} as const
const LEFT_RAIL_COLLAPSED_SX = {
  width: collapsedRailWidth,
  flexShrink: 0,
  borderRight: 1,
  borderColor: 'divider',
  pt: isMac ? `${leftRailMacChromeHeight + macContentTopGap}px` : 0.75,
  display: 'flex',
  alignItems: 'center',
  flexDirection: 'column',
  gap: 0.75
} as const
const LEFT_RAIL_EXPANDED_SX = {
  flexShrink: 0,
  borderRight: 1,
  borderColor: 'divider',
  pt: isMac ? 0 : 0.75,
  display: 'flex',
  minHeight: 0,
  flexDirection: 'column',
  bgcolor: 'transparent'
} as const
const LEFT_RAIL_MAC_DRAG_SX = {
  height: leftRailMacChromeHeight,
  flexShrink: 0,
  px: 1,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  WebkitAppRegion: 'drag'
} as const
const LEFT_RAIL_TABS_WRAP_SX = { px: 1, pb: 0.5 } as const
const LEFT_RAIL_TABS_SX = {
  minHeight: 30,
  '& .MuiTabs-flexContainer': {
    justifyContent: 'center',
    gap: 5
  },
  '& .MuiTabs-indicator': {
    height: 3,
    borderRadius: 999
  },
  '& .MuiTab-root': {
    width: leftRailTabWidth,
    minWidth: leftRailTabWidth,
    minHeight: 30,
    px: 1,
    py: 0.25,
    fontSize: '0.74rem'
  }
} as const
const LEFT_RAIL_CHAT_CONTAINER_SX = {
  flex: 1,
  minHeight: 0,
  display: 'flex',
  overflow: 'hidden'
} as const

function AnalysisChatPanel({
  activeNotebookPath
}: {
  activeNotebookPath: string
}): React.JSX.Element {
  return (
    <Box sx={CHAT_PANEL_ROOT_SX}>
      <Box sx={CHAT_PANEL_PATH_WRAP_SX}>
        <Typography variant="caption" color="text.secondary" noWrap sx={CHAT_PANEL_PATH_SX}>
          {activeNotebookPath}
        </Typography>
      </Box>
      <Divider />
      <Box sx={CHAT_PANEL_BODY_SX}>
        <Typography variant="body2" color="text.secondary">
          {analysisCopy.noChatPanel}
        </Typography>
      </Box>
    </Box>
  )
}

function NotebookList({
  notebooks,
  activeNotebookPath,
  registry,
  isLoading,
  error,
  onSelectNotebook,
  onRefreshNotebooks,
  onInitializeProjectAnalysis,
  onCreateNotebook
}: {
  notebooks: NotebookListEntry[]
  activeNotebookPath: string | null
  registry?: AnalysisNotebookRegistry | null
  isLoading?: boolean
  error?: string | null
  onSelectNotebook: (notebook: NotebookListEntry) => void
  onRefreshNotebooks?: () => void
  onInitializeProjectAnalysis?: (cwd: string) => void
  onCreateNotebook?: (cwd: string) => void
}): React.JSX.Element {
  const projectCwd = registry?.projectCwd ?? null

  return (
    <List disablePadding sx={NOTEBOOK_LIST_SX}>
      <Box sx={NOTEBOOK_LIST_HEADER_SX}>
        <Typography variant="caption" color="text.secondary" sx={NOTEBOOK_LIST_TITLE_SX} noWrap>
          {registry?.projectName ?? 'Notebook registry'}
        </Typography>
        {onRefreshNotebooks ? (
          <Tooltip title={analysisCopy.refreshNotebooks}>
            <IconButton size="small" onClick={onRefreshNotebooks}>
              <RefreshIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        ) : null}
        {projectCwd && onCreateNotebook ? (
          <Tooltip title={analysisCopy.newNotebook}>
            <IconButton size="small" onClick={() => onCreateNotebook(projectCwd)}>
              <AddIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        ) : null}
      </Box>
      {isLoading ? (
        <Typography variant="body2" color="text.secondary" sx={NOTEBOOK_LIST_MESSAGE_SX}>
          {analysisCopy.scanningNotebooks}
        </Typography>
      ) : null}
      {error ? (
        <Typography variant="body2" color="error.main" sx={NOTEBOOK_LIST_MESSAGE_SX}>
          {error}
        </Typography>
      ) : null}
      {!isLoading && !error && registry?.message ? (
        <Typography variant="body2" color="text.secondary" sx={NOTEBOOK_LIST_MESSAGE_SX}>
          {registry.message}
        </Typography>
      ) : null}
      {!isLoading && !error && projectCwd && notebooks.length === 0 ? (
        <Box sx={NOTEBOOK_LIST_MESSAGE_SX}>
          <Typography variant="body2" color="text.secondary">
            {analysisCopy.noProjectNotebook}
          </Typography>
          {!registry?.initialized && onInitializeProjectAnalysis ? (
            <Button
              size="small"
              variant="outlined"
              startIcon={<AddIcon fontSize="small" />}
              sx={NOTEBOOK_LIST_INIT_BTN_SX}
              onClick={() => onInitializeProjectAnalysis(projectCwd)}
            >
              {analysisCopy.initializeAnalysis}
            </Button>
          ) : null}
        </Box>
      ) : null}
      {registry?.truncated ? (
        <Typography variant="caption" color="warning.main" sx={NOTEBOOK_LIST_TRUNCATED_SX}>
          {analysisCopy.notebookScanTruncated}
        </Typography>
      ) : null}
      {notebooks.map((notebook) => {
        const notebookIcon = fileIconForPath(notebook.path)
        const NotebookFileIcon = notebookIcon.Icon
        return (
          <ListItemButton
            key={notebook.id}
            selected={notebook.path === activeNotebookPath}
            onClick={() => onSelectNotebook(notebook)}
            sx={NOTEBOOK_ITEM_SX}
          >
            <NotebookFileIcon
              data-phi-notebook-file-list-icon={notebookIcon.materialIconName}
              fontSize="small"
              sx={{ mt: 0.2, mr: 1, color: notebookIcon.color }}
            />
            <ListItemText
              primary={compactPath(notebook.path)}
              secondary={notebook.status}
              slotProps={NOTEBOOK_ITEM_TEXT_SLOT_PROPS}
            />
          </ListItemButton>
        )
      })}
    </List>
  )
}

export function LeftRail({
  panel,
  collapsed,
  width,
  fullscreen = false,
  notebooks,
  activeNotebookPath,
  notebookRegistry,
  isLoadingNotebooks,
  notebookError,
  onPanelChange,
  onSelectNotebook,
  onRefreshNotebooks,
  onInitializeProjectAnalysis,
  onCreateNotebook,
  chatPanel,
  onToggleCollapsed
}: {
  panel: LeftPanel
  collapsed: boolean
  width: number | string
  fullscreen?: boolean
  notebooks: NotebookListEntry[]
  activeNotebookPath: string | null
  notebookRegistry?: AnalysisNotebookRegistry | null
  isLoadingNotebooks?: boolean
  notebookError?: string | null
  onPanelChange: (panel: LeftPanel) => void
  onSelectNotebook: (notebook: NotebookListEntry) => void
  onRefreshNotebooks?: () => void
  onInitializeProjectAnalysis?: (cwd: string) => void
  onCreateNotebook?: (cwd: string) => void
  chatPanel?: ReactNode
  onToggleCollapsed: () => void
}): React.JSX.Element {
  useUiLanguage()
  const expandedRailStyle = useMemo(() => ({ width }), [width])
  const tabs = [
    { value: 'chat' as const, label: analysisCopy.chat, Icon: ChatIcon },
    { value: 'notebooks' as const, label: analysisCopy.notebooks, Icon: NotebookIcon }
  ]

  if (collapsed) {
    return (
      <Box sx={LEFT_RAIL_COLLAPSED_SX}>
        {tabs.map(({ value, label, Icon }) => (
          <Tooltip key={value} title={label} placement="right">
            <IconButton
              size="small"
              color={panel === value ? 'primary' : 'default'}
              aria-label={label}
              onClick={() => {
                onPanelChange(value)
                onToggleCollapsed()
              }}
            >
              <Icon fontSize="small" />
            </IconButton>
          </Tooltip>
        ))}
      </Box>
    )
  }

  return (
    <Box style={expandedRailStyle} sx={LEFT_RAIL_EXPANDED_SX}>
      {isMac ? <Box sx={LEFT_RAIL_MAC_DRAG_SX} /> : null}
      <Box sx={LEFT_RAIL_TABS_WRAP_SX}>
        <Tabs
          value={panel}
          onChange={(_, value: LeftPanel) => onPanelChange(value)}
          variant="standard"
          centered
          sx={LEFT_RAIL_TABS_SX}
        >
          {tabs.map(({ value, label }) => (
            <Tab
              key={value}
              value={value}
              label={label}
              onClick={() => {
                if (!fullscreen && panel === value) onToggleCollapsed()
              }}
            />
          ))}
        </Tabs>
      </Box>
      {panel === 'chat' ? (
        chatPanel ? (
          <Box sx={LEFT_RAIL_CHAT_CONTAINER_SX}>{chatPanel}</Box>
        ) : (
          <AnalysisChatPanel
            activeNotebookPath={activeNotebookPath ?? analysisCopy.noNotebookSelected}
          />
        )
      ) : (
        <NotebookList
          notebooks={notebooks}
          activeNotebookPath={activeNotebookPath}
          registry={notebookRegistry}
          isLoading={isLoadingNotebooks}
          error={notebookError}
          onSelectNotebook={onSelectNotebook}
          onRefreshNotebooks={onRefreshNotebooks}
          onInitializeProjectAnalysis={onInitializeProjectAnalysis}
          onCreateNotebook={onCreateNotebook}
        />
      )}
    </Box>
  )
}
