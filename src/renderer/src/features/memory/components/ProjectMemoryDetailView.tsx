import { memo, useCallback, useEffect, useRef, useState } from 'react'
import {
  Box,
  Button,
  Chip,
  CircularProgress,
  FormControlLabel,
  IconButton,
  Paper,
  Stack,
  Switch,
  Tab,
  Tabs,
  Tooltip,
  Typography
} from '@mui/material'

import { formatUserFacingError } from '../../../lib/userFacingError'
import type {
  EmpiricalMemoryEntry,
  ProjectMemoryLesson,
  ProjectMemorySettings,
  ProjectMemorySnapshot
} from '../../../../../shared/projectMemoryTypes'
import { PhiIcons } from '../../../icons'
import { showAppSnackbar } from '../../../lib/appSnackbar'
import { useUiLanguage } from '../../../lib/i18n'
import type { Project } from '../../../lib/projectTypes'
import { memoryUi } from '../lib/memoryUi'
import { nextProjectMemorySettings } from '../lib/projectMemorySettings'
import { buildPromoteMemoryPrompt } from '../lib/promoteMemoryPrompt'
import {
  formatMemoryTimestamp,
  isProjectMemorySnapshotEmpty,
  resolveMemoryLayerTab,
  type MemoryLayerTab
} from '../lib/projectMemoryViewState'
import { EmpiricalMemoryList } from './EmpiricalMemoryList'

const BackArrowIcon = PhiIcons.action.arrowLeft
const DeleteIcon = PhiIcons.action.delete
const PromoteIcon = PhiIcons.action.quick

const EMPTY_EMPIRICAL_ENTRIES: readonly EmpiricalMemoryEntry[] = []

type ProjectMemoryDetailViewProps = {
  project: Project
  settings: ProjectMemorySettings
  globalPaused?: boolean
  onSettingsSaved: (project: Project) => void
  onPromoteMemory?: (prompt: string) => void
  onBack: () => void
}

const ProceduralLessonsList = memo(function ProceduralLessonsList({
  lessons,
  loading,
  onDelete,
  onPromote
}: {
  lessons: readonly ProjectMemoryLesson[]
  loading: boolean
  onDelete: (lesson: ProjectMemoryLesson) => void
  onPromote?: (lesson: ProjectMemoryLesson) => void
}): React.JSX.Element {
  useUiLanguage()
  if (lessons.length === 0) {
    return (
      <Typography variant="body2" color="text.secondary" sx={{ py: 0.5 }}>
        {memoryUi.noProceduralLessons}
      </Typography>
    )
  }

  return (
    <Stack spacing={0.75}>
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
          <Stack direction="row" spacing={0.25} sx={{ flexShrink: 0 }}>
            {onPromote && (
              <Tooltip title={memoryUi.promoteToCapabilityTooltip}>
                <span>
                  <IconButton
                    size="small"
                    aria-label={memoryUi.promoteToCapability}
                    disabled={loading}
                    onClick={() => onPromote(lesson)}
                  >
                    <PromoteIcon fontSize="small" />
                  </IconButton>
                </span>
              </Tooltip>
            )}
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
        </Stack>
      ))}
    </Stack>
  )
})

const ProjectMemoryClearBar = memo(function ProjectMemoryClearBar({
  loading,
  onConfirmClear
}: {
  loading: boolean
  onConfirmClear: () => void
}): React.JSX.Element {
  useUiLanguage()
  const [confirmingClear, setConfirmingClear] = useState(false)

  return (
    <Stack
      direction="row"
      spacing={1}
      sx={{ pt: 1, alignItems: 'center', flexWrap: 'wrap', rowGap: 1 }}
    >
      {confirmingClear ? (
        <>
          <Typography variant="body2" color="error.main">
            {memoryUi.clearingMemoryExcludesExistingConversationsFromFutureSummaries}
          </Typography>
          <Button size="small" onClick={() => setConfirmingClear(false)}>
            {memoryUi.cancel}
          </Button>
          <Button
            size="small"
            color="error"
            variant="contained"
            disabled={loading}
            onClick={() => {
              setConfirmingClear(false)
              onConfirmClear()
            }}
          >
            {memoryUi.confirmClear}
          </Button>
        </>
      ) : (
        <Button
          size="small"
          color="error"
          variant="outlined"
          disabled={loading}
          onClick={() => setConfirmingClear(true)}
        >
          {memoryUi.clearMemory}
        </Button>
      )}
    </Stack>
  )
})

export const ProjectMemoryDetailView = memo(function ProjectMemoryDetailView({
  project,
  settings,
  globalPaused = false,
  onSettingsSaved,
  onPromoteMemory,
  onBack
}: ProjectMemoryDetailViewProps): React.JSX.Element {
  useUiLanguage()
  const [snapshot, setSnapshot] = useState<ProjectMemorySnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [selectedTab, setSelectedTab] = useState<MemoryLayerTab | null>(null)
  const operationRef = useRef(false)
  const savingRef = useRef(false)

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

  useEffect(() => {
    let cancelled = false
    void window.api
      .getProjectMemory(project.id)
      .then((result) => {
        if (!cancelled) setSnapshot(result)
      })
      .catch((failure: unknown) => {
        if (!cancelled) showAppSnackbar(formatUserFacingError(failure), 'error')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return (): void => {
      cancelled = true
    }
  }, [project.id])

  const updateSettings = async (
    key: keyof ProjectMemorySettings,
    value: boolean
  ): Promise<void> => {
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
  }

  const remote = project.location?.kind === 'ssh'
  const canPromote = Boolean(onPromoteMemory) && project.pathAvailable !== false

  const handleDeleteEmpirical = useCallback(
    (entry: EmpiricalMemoryEntry): void => {
      void run(() => window.api.deleteProjectMemoryEmpirical(project.id, entry.id))
    },
    [project.id, run]
  )

  const handlePromoteEmpirical = useCallback(
    (entry: EmpiricalMemoryEntry): void => {
      if (!onPromoteMemory) return
      onPromoteMemory(
        buildPromoteMemoryPrompt({
          projectName: project.name,
          kind: 'empirical',
          text: entry.statement,
          evidencePaths: entry.evidencePaths,
          stalePaths: entry.stalePaths
        })
      )
    },
    [onPromoteMemory, project.name]
  )

  const handleDeleteLesson = useCallback(
    (lesson: ProjectMemoryLesson): void => {
      void run(() => window.api.deleteProjectMemoryLesson(project.id, lesson.index, lesson.text))
    },
    [project.id, run]
  )

  const handlePromoteLesson = useCallback(
    (lesson: ProjectMemoryLesson): void => {
      if (!onPromoteMemory) return
      onPromoteMemory(
        buildPromoteMemoryPrompt({
          projectName: project.name,
          kind: 'procedural',
          text: lesson.text
        })
      )
    },
    [onPromoteMemory, project.name]
  )

  const handleConfirmClear = useCallback((): void => {
    setSelectedTab(null)
    void run(() => window.api.clearProjectMemory(project.id))
  }, [project.id, run])

  const empty = isProjectMemorySnapshotEmpty(snapshot)
  const activeTab = snapshot ? resolveMemoryLayerTab(selectedTab, snapshot) : 'empirical'
  const empiricalEntries = snapshot?.empirical ?? EMPTY_EMPIRICAL_ENTRIES

  return (
    <Stack spacing={2.5}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
        <Button size="small" startIcon={<BackArrowIcon />} onClick={onBack} sx={{ ml: -0.5 }}>
          {memoryUi.backToMemoryList}
        </Button>
      </Stack>

      <Paper variant="outlined" sx={{ p: 2, borderRadius: 1.5 }}>
        <Stack spacing={1.25}>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <Typography variant="h6" sx={{ fontWeight: 700, minWidth: 0 }}>
              {project.name}
            </Typography>
            <Chip
              size="small"
              variant="outlined"
              label={remote ? memoryUi.remoteProject : memoryUi.localProject}
            />
            {globalPaused && settings.enabled && (
              <Chip
                size="small"
                color="warning"
                variant="outlined"
                label={memoryUi.pausedGloballyChip}
              />
            )}
          </Stack>

          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' }}
          >
            {project.workingDirectory}
          </Typography>

          <Stack direction="row" spacing={2.5} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <FormControlLabel
              sx={{ m: 0 }}
              control={
                <Switch
                  size="small"
                  checked={settings.enabled}
                  disabled={saving}
                  onChange={(event) => void updateSettings('enabled', event.target.checked)}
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
                  disabled={saving || !settings.enabled}
                  onChange={(event) => void updateSettings('learn', event.target.checked)}
                />
              }
              label={
                <Typography variant="body2">{memoryUi.allowTheAgentToRecordLessons}</Typography>
              }
            />
          </Stack>
        </Stack>
      </Paper>

      <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 1.5 }}>
        {loading && snapshot === null ? (
          <Box sx={{ py: 3, display: 'flex', justifyContent: 'center' }}>
            <CircularProgress size={22} />
          </Box>
        ) : empty ? (
          <Typography variant="body2" color="text.secondary">
            {memoryUi.noMemoryYetWhenEnabledPhiGeneratesA}
          </Typography>
        ) : snapshot ? (
          <Stack spacing={2.5}>
            {snapshot.summary && (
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
                    mt: 0.75,
                    p: 1.5,
                    maxHeight: 360,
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
            )}

            <Box>
              <Tabs
                value={activeTab}
                onChange={(_, value: MemoryLayerTab) => setSelectedTab(value)}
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
                <Tab
                  value="empirical"
                  label={memoryUi.empiricalTabCount(empiricalEntries.length)}
                />
                <Tab
                  value="procedural"
                  label={memoryUi.proceduralTabCount(snapshot.lessons.length)}
                />
              </Tabs>

              <Box sx={{ pt: 1.5 }}>
                {activeTab === 'empirical' ? (
                  <EmpiricalMemoryList
                    entries={empiricalEntries}
                    loading={loading}
                    onDelete={handleDeleteEmpirical}
                    onPromote={canPromote ? handlePromoteEmpirical : undefined}
                  />
                ) : (
                  <ProceduralLessonsList
                    lessons={snapshot.lessons}
                    loading={loading}
                    onDelete={handleDeleteLesson}
                    onPromote={canPromote ? handlePromoteLesson : undefined}
                  />
                )}
              </Box>
            </Box>

            <ProjectMemoryClearBar loading={loading} onConfirmClear={handleConfirmClear} />
          </Stack>
        ) : null}
      </Paper>
    </Stack>
  )
})
