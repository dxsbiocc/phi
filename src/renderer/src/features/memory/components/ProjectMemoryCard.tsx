import { memoryUi } from '../lib/memoryUi'
import { useUiLanguage } from '../../../lib/i18n'
import { memo, useCallback, useRef, useState } from 'react'
import {
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  Collapse,
  FormControlLabel,
  IconButton,
  Stack,
  Switch,
  Tab,
  Tabs,
  Tooltip,
  Typography
} from '@mui/material'

import { PhiIcons } from '../../../icons'
import { showAppSnackbar } from '../../../lib/appSnackbar'
import type { Project } from '../../../lib/projectTypes'
import { formatUserFacingError } from '../../../lib/userFacingError'
import type {
  EmpiricalMemoryEntry,
  ProjectMemoryLesson,
  ProjectMemorySettings,
  ProjectMemorySnapshot
} from '../../../../../shared/projectMemoryTypes'
import { nextProjectMemorySettings } from '../lib/projectMemorySettings'
import {
  formatMemoryTimestamp,
  isProjectMemorySnapshotEmpty,
  resolveMemoryLayerTab,
  type MemoryLayerTab
} from '../lib/projectMemoryViewState'
import { EmpiricalMemoryList } from './EmpiricalMemoryList'

const DeleteIcon = PhiIcons.action.delete
const ExpandIcon = PhiIcons.action.expand
const CollapseIcon = PhiIcons.action.collapse
const DetailChevronIcon = PhiIcons.action.back

type ProjectMemoryCardProps = {
  project: Project
  settings: ProjectMemorySettings
  onSettingsSaved: (project: Project) => void
  onInspect?: (project: Project) => void
  selected?: boolean
  onToggleSelect?: (projectId: string, selected: boolean) => void
  globalPaused?: boolean
  batchBusy?: boolean
}

type MemoryCardActions = {
  saving: boolean
  expanded: boolean
  snapshot: ProjectMemorySnapshot | null
  loading: boolean
  confirmingClear: boolean
  activeTab: MemoryLayerTab
  empty: boolean
  setSelectedTab: (tab: MemoryLayerTab) => void
  setConfirmingClear: (confirming: boolean) => void
  toggleExpanded: () => void
  updateSettings: (key: keyof ProjectMemorySettings, value: boolean) => Promise<void>
  deleteLesson: (lesson: ProjectMemoryLesson) => void
  deleteEmpirical: (entry: EmpiricalMemoryEntry) => void
  clearMemory: () => void
}

function useProjectMemoryCardState(
  project: Project,
  settings: ProjectMemorySettings,
  onSettingsSaved: (project: Project) => void
): MemoryCardActions {
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const operationRef = useRef(false)
  const [expanded, setExpanded] = useState(false)
  const [snapshot, setSnapshot] = useState<ProjectMemorySnapshot | null>(null)
  const [selectedTab, setSelectedTab] = useState<MemoryLayerTab | null>(null)
  const [loading, setLoading] = useState(false)
  const [confirmingClear, setConfirmingClear] = useState(false)

  const run = useCallback(async (action: () => Promise<ProjectMemorySnapshot>) => {
    if (operationRef.current) return
    operationRef.current = true
    setLoading(true)
    try {
      setSnapshot(await action())
    } catch (failure) {
      showAppSnackbar(formatUserFacingError(failure), 'error')
    } finally {
      operationRef.current = false
      setLoading(false)
    }
  }, [])

  const updateSettings = useCallback(
    async (key: keyof ProjectMemorySettings, value: boolean): Promise<void> => {
      if (savingRef.current) return
      savingRef.current = true
      setSaving(true)
      try {
        onSettingsSaved(
          await window.api.updateProjectMemory(
            project.id,
            nextProjectMemorySettings(settings, key, value)
          )
        )
      } catch (failure) {
        showAppSnackbar(formatUserFacingError(failure), 'error')
      } finally {
        savingRef.current = false
        setSaving(false)
      }
    },
    [onSettingsSaved, project.id, settings]
  )

  const toggleExpanded = useCallback((): void => {
    setExpanded((prev) => {
      const next = !prev
      if (next) void run(() => window.api.getProjectMemory(project.id))
      return next
    })
  }, [project.id, run])

  const deleteLesson = useCallback(
    (lesson: ProjectMemoryLesson): void => {
      void run(() => window.api.deleteProjectMemoryLesson(project.id, lesson.index, lesson.text))
    },
    [project.id, run]
  )

  const deleteEmpirical = useCallback(
    (entry: EmpiricalMemoryEntry): void => {
      void run(() => window.api.deleteProjectMemoryEmpirical(project.id, entry.id))
    },
    [project.id, run]
  )

  const clearMemory = useCallback((): void => {
    setConfirmingClear(false)
    setSelectedTab(null)
    void run(() => window.api.clearProjectMemory(project.id))
  }, [project.id, run])

  return {
    saving,
    expanded,
    snapshot,
    loading,
    confirmingClear,
    activeTab: snapshot ? resolveMemoryLayerTab(selectedTab, snapshot) : 'empirical',
    empty: isProjectMemorySnapshotEmpty(snapshot),
    setSelectedTab,
    setConfirmingClear,
    toggleExpanded,
    updateSettings,
    deleteLesson,
    deleteEmpirical,
    clearMemory
  }
}

function renderSummarySection(snapshot: ProjectMemorySnapshot): React.JSX.Element | null {
  if (!snapshot.summary) return null
  return (
    <Box>
      <Typography variant="caption" color="text.secondary">
        {memoryUi.conversationSummary}{' '}
        {snapshot.summaryUpdatedAt
          ? memoryUi.updatedValue(formatMemoryTimestamp(snapshot.summaryUpdatedAt))
          : ''}
      </Typography>
      <Typography
        component="pre"
        sx={(theme) => ({
          m: 0,
          mt: 0.5,
          p: 1.5,
          maxHeight: 280,
          overflow: 'auto',
          borderRadius: 1,
          border: '1px solid',
          borderColor: `var(--phi-workspace-border-color, ${theme.palette.divider})`,
          bgcolor: `color-mix(in srgb, ${theme.palette.primary.main} 5%, transparent)`,
          fontFamily: 'var(--font-mono)',
          fontSize: '0.8rem',
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere'
        })}
      >
        {snapshot.summary}
      </Typography>
    </Box>
  )
}

function renderProceduralLessons(
  lessons: readonly ProjectMemoryLesson[],
  loading: boolean,
  onDelete: (lesson: ProjectMemoryLesson) => void
): React.JSX.Element {
  if (lessons.length === 0) {
    return (
      <Typography variant="body2" color="text.secondary" sx={{ py: 0.5 }}>
        {memoryUi.noProceduralLessons}
      </Typography>
    )
  }

  return (
    <Stack spacing={0.5}>
      {lessons.map((lesson) => (
        <Stack
          key={`${lesson.index}:${lesson.text}`}
          direction="row"
          spacing={1}
          sx={{ alignItems: 'flex-start' }}
        >
          <Typography variant="body2" sx={{ flex: 1, overflowWrap: 'anywhere' }}>
            {lesson.text}
          </Typography>
          <Tooltip title={memoryUi.deleteThisLesson}>
            <span>
              <IconButton
                size="small"
                aria-label={memoryUi.deleteThisLesson}
                disabled={loading}
                onClick={() => onDelete(lesson)}
              >
                <DeleteIcon fontSize="small" />
              </IconButton>
            </span>
          </Tooltip>
        </Stack>
      ))}
    </Stack>
  )
}

function renderMemoryLayers(
  snapshot: ProjectMemorySnapshot,
  state: MemoryCardActions
): React.JSX.Element {
  const empiricalEntries = snapshot.empirical ?? []

  return (
    <Stack spacing={2}>
      {renderSummarySection(snapshot)}

      <Box>
        <Tabs
          value={state.activeTab}
          onChange={(_, value: MemoryLayerTab) => state.setSelectedTab(value)}
          aria-label={memoryUi.memoryLayers}
          sx={{
            minHeight: 34,
            borderBottom: 1,
            borderColor: 'divider',
            '& .MuiTab-root': {
              minHeight: 34,
              py: 0.5,
              px: 1.5,
              textTransform: 'none'
            }
          }}
        >
          <Tab value="empirical" label={memoryUi.empiricalTabCount(empiricalEntries.length)} />
          <Tab value="procedural" label={memoryUi.proceduralTabCount(snapshot.lessons.length)} />
        </Tabs>

        <Box sx={{ pt: 1.5 }}>
          {state.activeTab === 'empirical' ? (
            <EmpiricalMemoryList
              entries={empiricalEntries}
              loading={state.loading}
              onDelete={state.deleteEmpirical}
            />
          ) : (
            renderProceduralLessons(snapshot.lessons, state.loading, state.deleteLesson)
          )}
        </Box>
      </Box>
    </Stack>
  )
}

function renderClearControls(state: MemoryCardActions): React.JSX.Element {
  return (
    <Stack direction="row" spacing={1} sx={{ mt: 2, alignItems: 'center' }}>
      {state.confirmingClear ? (
        <>
          <Typography variant="body2" color="error.main">
            {memoryUi.clearingMemoryExcludesExistingConversationsFromFutureSummaries}
          </Typography>
          <Button size="small" onClick={() => state.setConfirmingClear(false)}>
            {memoryUi.cancel}
          </Button>
          <Button
            size="small"
            color="error"
            variant="contained"
            disabled={state.loading}
            onClick={state.clearMemory}
          >
            {memoryUi.confirmClear}
          </Button>
        </>
      ) : (
        <Button
          size="small"
          color="error"
          variant="outlined"
          disabled={state.loading}
          onClick={() => state.setConfirmingClear(true)}
        >
          {memoryUi.clearMemory}
        </Button>
      )}
    </Stack>
  )
}

function projectMemoryCardPropsEqual(
  prev: ProjectMemoryCardProps,
  next: ProjectMemoryCardProps
): boolean {
  return (
    prev.project === next.project &&
    (prev.selected ?? false) === (next.selected ?? false) &&
    (prev.globalPaused ?? false) === (next.globalPaused ?? false) &&
    (prev.batchBusy ?? false) === (next.batchBusy ?? false) &&
    prev.settings.enabled === next.settings.enabled &&
    prev.settings.learn === next.settings.learn &&
    prev.onSettingsSaved === next.onSettingsSaved &&
    prev.onInspect === next.onInspect &&
    prev.onToggleSelect === next.onToggleSelect
  )
}

export const ProjectMemoryCard = memo(function ProjectMemoryCard({
  project,
  settings,
  onSettingsSaved,
  onInspect,
  selected = false,
  onToggleSelect,
  globalPaused = false,
  batchBusy = false
}: ProjectMemoryCardProps): React.JSX.Element {
  useUiLanguage()
  const state = useProjectMemoryCardState(project, settings, onSettingsSaved)
  const remote = project.location?.kind === 'ssh'
  const controlsDisabled = state.saving || batchBusy

  return (
    <Box
      sx={(theme) => ({
        px: 2,
        py: 1.5,
        bgcolor: selected
          ? `color-mix(in srgb, ${theme.palette.primary.main} 7%, transparent)`
          : 'transparent',
        transition: 'background-color 150ms ease',
        '&:hover': {
          bgcolor: `color-mix(in srgb, ${theme.palette.primary.main} ${selected ? '10%' : '6%'}, transparent)`
        },
        opacity: globalPaused ? 0.78 : 1
      })}
    >
      <Stack
        direction="row"
        spacing={1}
        sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.75 }}
      >
        {onToggleSelect && (
          <Checkbox
            size="small"
            checked={selected}
            disabled={batchBusy}
            slotProps={{ input: { 'aria-label': memoryUi.selectProjectAria(project.name) } }}
            onChange={(_, checked) => onToggleSelect(project.id, checked)}
            sx={{ p: 0.5, ml: -0.5 }}
          />
        )}
        <Box sx={{ minWidth: 0, flex: '1 1 180px' }}>
          <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <Typography variant="subtitle2" sx={{ fontWeight: 700, minWidth: 0 }} noWrap>
              {project.name}
            </Typography>
            <Chip
              size="small"
              variant="outlined"
              label={remote ? memoryUi.remoteProject : memoryUi.localProject}
              sx={{ height: 20, fontSize: '0.72rem' }}
            />
            {globalPaused && settings.enabled && (
              <Chip
                size="small"
                color="warning"
                variant="outlined"
                label={memoryUi.pausedGloballyChip}
                sx={{ height: 20, fontSize: '0.72rem' }}
              />
            )}
          </Stack>
          <Typography
            variant="caption"
            color="text.secondary"
            noWrap
            sx={{ display: 'block', mt: 0.125 }}
            title={project.workingDirectory}
          >
            {project.workingDirectory}
          </Typography>
        </Box>

        <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
          <FormControlLabel
            sx={{ m: 0 }}
            control={
              <Switch
                size="small"
                checked={settings.enabled}
                disabled={controlsDisabled}
                onChange={(event) => void state.updateSettings('enabled', event.target.checked)}
              />
            }
            label={<Typography variant="body2">{memoryUi.projectMemory}</Typography>}
          />
          <FormControlLabel
            sx={{ m: 0 }}
            control={
              <Switch
                size="small"
                checked={settings.learn}
                disabled={controlsDisabled || !settings.enabled}
                onChange={(event) => void state.updateSettings('learn', event.target.checked)}
              />
            }
            label={<Typography variant="body2">{memoryUi.allowTheAgentToRecordLessons}</Typography>}
          />
          <Button
            size="small"
            onClick={() => {
              if (onInspect) onInspect(project)
              else state.toggleExpanded()
            }}
            endIcon={
              onInspect ? <DetailChevronIcon /> : state.expanded ? <CollapseIcon /> : <ExpandIcon />
            }
          >
            {!onInspect && state.expanded ? memoryUi.collapse : memoryUi.viewMemory}
          </Button>
        </Stack>
      </Stack>

      {!onInspect && (
        <Collapse in={state.expanded} unmountOnExit>
          <Box sx={{ mt: 1.5, pl: onToggleSelect ? 4 : 0 }}>
            {state.loading && state.snapshot === null ? (
              <CircularProgress size={20} />
            ) : state.empty ? (
              <Typography variant="body2" color="text.secondary">
                {memoryUi.noMemoryYetWhenEnabledPhiGeneratesA}
              </Typography>
            ) : state.snapshot ? (
              renderMemoryLayers(state.snapshot, state)
            ) : null}

            {state.snapshot && !state.empty && renderClearControls(state)}
          </Box>
        </Collapse>
      )}
    </Box>
  )
}, projectMemoryCardPropsEqual)
