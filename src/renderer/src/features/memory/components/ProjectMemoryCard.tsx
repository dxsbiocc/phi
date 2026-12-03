import { memoryUi } from '../lib/memoryUi'
import { useUiLanguage } from '../../../lib/i18n'
import { useCallback, useRef, useState } from 'react'
import {
  Alert,
  Box,
  Button,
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
import type { Project } from '../../../lib/projectTypes'
import { errorMessage } from '../../../../../shared/errorCodes'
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

type ProjectMemoryCardProps = {
  project: Project
  settings: ProjectMemorySettings
  onSettingsSaved: (project: Project) => void
}

type MemoryCardActions = {
  saving: boolean
  expanded: boolean
  snapshot: ProjectMemorySnapshot | null
  loading: boolean
  confirmingClear: boolean
  error: string | null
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
  const [error, setError] = useState<string | null>(null)

  const run = useCallback(async (action: () => Promise<ProjectMemorySnapshot>) => {
    if (operationRef.current) return
    operationRef.current = true
    setLoading(true)
    setError(null)
    try {
      setSnapshot(await action())
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      operationRef.current = false
      setLoading(false)
    }
  }, [])

  const updateSettings = async (
    key: keyof ProjectMemorySettings,
    value: boolean
  ): Promise<void> => {
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setError(null)
    try {
      onSettingsSaved(
        await window.api.updateProjectMemory(
          project.id,
          nextProjectMemorySettings(settings, key, value)
        )
      )
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return {
    saving,
    expanded,
    snapshot,
    loading,
    confirmingClear,
    error,
    activeTab: snapshot ? resolveMemoryLayerTab(selectedTab, snapshot) : 'empirical',
    empty: isProjectMemorySnapshotEmpty(snapshot),
    setSelectedTab,
    setConfirmingClear,
    toggleExpanded: () => {
      const next = !expanded
      setExpanded(next)
      if (next) void run(() => window.api.getProjectMemory(project.id))
    },
    updateSettings,
    deleteLesson: (lesson) => {
      void run(() => window.api.deleteProjectMemoryLesson(project.id, lesson.index, lesson.text))
    },
    deleteEmpirical: (entry) => {
      void run(() => window.api.deleteProjectMemoryEmpirical(project.id, entry.id))
    },
    clearMemory: () => {
      setConfirmingClear(false)
      setSelectedTab(null)
      void run(() => window.api.clearProjectMemory(project.id))
    }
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
        sx={{
          m: 0,
          mt: 0.5,
          p: 1.5,
          maxHeight: 280,
          overflow: 'auto',
          borderRadius: 1,
          bgcolor: 'action.hover',
          fontFamily: 'var(--font-mono)',
          fontSize: '0.8rem',
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere'
        }}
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

export function ProjectMemoryCard({
  project,
  settings,
  onSettingsSaved
}: ProjectMemoryCardProps): React.JSX.Element {
  useUiLanguage()
  const state = useProjectMemoryCardState(project, settings, onSettingsSaved)
  const remote = project.location?.kind === 'ssh'

  return (
    <Box sx={{ p: 2.5 }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 1 }}>
        <Typography variant="subtitle1" sx={{ fontWeight: 700, minWidth: 0 }}>
          {project.name}
        </Typography>
        <Chip
          size="small"
          variant="outlined"
          label={remote ? memoryUi.remoteProject : memoryUi.localProject}
        />
        <Box sx={{ flex: 1 }} />
        <Button
          size="small"
          onClick={state.toggleExpanded}
          endIcon={state.expanded ? <CollapseIcon /> : <ExpandIcon />}
        >
          {state.expanded ? memoryUi.collapse : memoryUi.viewMemory}
        </Button>
      </Stack>

      <Stack direction={{ xs: 'column', md: 'row' }} spacing={{ xs: 0.5, md: 3 }} sx={{ mt: 1 }}>
        <FormControlLabel
          control={
            <Switch
              checked={settings.enabled}
              disabled={state.saving}
              onChange={(event) => void state.updateSettings('enabled', event.target.checked)}
            />
          }
          label={memoryUi.projectMemory}
        />
        <FormControlLabel
          control={
            <Switch
              checked={settings.learn}
              disabled={state.saving || !settings.enabled}
              onChange={(event) => void state.updateSettings('learn', event.target.checked)}
            />
          }
          label={memoryUi.allowTheAgentToRecordLessons}
        />
      </Stack>

      {state.error && (
        <Alert severity="error" variant="outlined" sx={{ mt: 1.5, borderRadius: 1 }}>
          {state.error}
        </Alert>
      )}

      <Collapse in={state.expanded} unmountOnExit>
        <Box sx={{ mt: 1.5 }}>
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
    </Box>
  )
}
