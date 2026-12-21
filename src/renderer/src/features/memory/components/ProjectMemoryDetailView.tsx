import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Alert,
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

import { errorMessage } from '../../../../../shared/errorCodes'
import type {
  EmpiricalMemoryEntry,
  ProjectMemoryLesson,
  ProjectMemorySettings,
  ProjectMemorySnapshot
} from '../../../../../shared/projectMemoryTypes'
import { PhiIcons } from '../../../icons'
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

type ProjectMemoryDetailViewProps = {
  project: Project
  settings: ProjectMemorySettings
  globalPaused?: boolean
  onSettingsSaved: (project: Project) => void
  onPromoteMemory?: (prompt: string) => void
  onBack: () => void
}

export function ProjectMemoryDetailView({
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
  const [confirmingClear, setConfirmingClear] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const operationRef = useRef(false)
  const savingRef = useRef(false)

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

  useEffect(() => {
    let cancelled = false
    void window.api
      .getProjectMemory(project.id)
      .then((result) => {
        if (!cancelled) setSnapshot(result)
      })
      .catch((failure: unknown) => {
        if (!cancelled) setError(errorMessage(failure))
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

  const remote = project.location?.kind === 'ssh'
  const canPromote = Boolean(onPromoteMemory) && project.pathAvailable !== false
  const empty = isProjectMemorySnapshotEmpty(snapshot)
  const activeTab = snapshot ? resolveMemoryLayerTab(selectedTab, snapshot) : 'empirical'
  const empiricalEntries = snapshot?.empirical ?? []

  return (
    <Stack spacing={2.5}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
        <Button size="small" startIcon={<BackArrowIcon />} onClick={onBack} sx={{ ml: -0.5 }}>
          {memoryUi.backToMemoryList}
        </Button>
      </Stack>

      <Paper variant="outlined" sx={{ p: 2, borderRadius: 1 }}>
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

      {error && (
        <Alert severity="error" variant="outlined" sx={{ borderRadius: 1 }}>
          {error}
        </Alert>
      )}

      <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 1 }}>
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
                    onDelete={(entry: EmpiricalMemoryEntry) => {
                      void run(() => window.api.deleteProjectMemoryEmpirical(project.id, entry.id))
                    }}
                    onPromote={
                      canPromote && onPromoteMemory
                        ? (entry: EmpiricalMemoryEntry) => {
                            onPromoteMemory(
                              buildPromoteMemoryPrompt({
                                projectName: project.name,
                                kind: 'empirical',
                                text: entry.statement,
                                evidencePaths: entry.evidencePaths,
                                stalePaths: entry.stalePaths
                              })
                            )
                          }
                        : undefined
                    }
                  />
                ) : snapshot.lessons.length === 0 ? (
                  <Typography variant="body2" color="text.secondary" sx={{ py: 0.5 }}>
                    {memoryUi.noProceduralLessons}
                  </Typography>
                ) : (
                  <Stack spacing={0.75}>
                    {snapshot.lessons.map((lesson: ProjectMemoryLesson) => (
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
                          {canPromote && onPromoteMemory && (
                            <Tooltip title={memoryUi.promoteToCapabilityTooltip}>
                              <span>
                                <IconButton
                                  size="small"
                                  aria-label={memoryUi.promoteToCapability}
                                  disabled={loading}
                                  onClick={() => {
                                    onPromoteMemory(
                                      buildPromoteMemoryPrompt({
                                        projectName: project.name,
                                        kind: 'procedural',
                                        text: lesson.text
                                      })
                                    )
                                  }}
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
                                onClick={() => {
                                  void run(() =>
                                    window.api.deleteProjectMemoryLesson(
                                      project.id,
                                      lesson.index,
                                      lesson.text
                                    )
                                  )
                                }}
                              >
                                <DeleteIcon fontSize="small" />
                              </IconButton>
                            </span>
                          </Tooltip>
                        </Stack>
                      </Stack>
                    ))}
                  </Stack>
                )}
              </Box>
            </Box>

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
                      setSelectedTab(null)
                      void run(() => window.api.clearProjectMemory(project.id))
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
          </Stack>
        ) : null}
      </Paper>
    </Stack>
  )
}
