import { useMemo, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  Divider,
  FormControlLabel,
  Pagination,
  Paper,
  Stack,
  Switch,
  TextField,
  Typography
} from '@mui/material'

import type { PhiAppSettingsPatch } from '../../../../shared/appSettingsTypes'
import { errorMessage } from '../../../../shared/errorCodes'
import { useUiLanguage } from '../../lib/i18n'
import type { Project } from '../../lib/projectTypes'
import { ProjectMemoryCard } from './components/ProjectMemoryCard'
import { ProjectMemoryDetailView } from './components/ProjectMemoryDetailView'
import { memoryUi } from './lib/memoryUi'
import {
  DEFAULT_MEMORY_PAGE_SIZE,
  filterMemoryProjects,
  paginateMemoryProjects,
  summarizeProjectMemoryCounts,
  type MemoryProjectFilter
} from './lib/projectMemoryFilter'
import { projectMemorySettings } from './lib/projectMemorySettings'

type MemorySettingsPanelProps = {
  projects: Project[]
  projectMemoryEnabled?: boolean
  defaultProjectMemoryEnabled?: boolean
  isSavingAppSettings?: boolean
  onUpdateAppSettings?: (patch: PhiAppSettingsPatch) => void
  onProjectUpdated: (project: Project) => void
  onProjectsUpdated?: (updated: readonly Project[]) => void
  onPromoteMemory?: (project: Project, prompt: string) => void
}

export function MemorySettingsPanel({
  projects,
  projectMemoryEnabled = true,
  defaultProjectMemoryEnabled = true,
  isSavingAppSettings = false,
  onUpdateAppSettings,
  onProjectUpdated,
  onProjectsUpdated,
  onPromoteMemory
}: MemorySettingsPanelProps): React.JSX.Element {
  useUiLanguage()
  const [filter, setFilter] = useState<MemoryProjectFilter>('all')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const [inspectedProjectId, setInspectedProjectId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [batchBusy, setBatchBusy] = useState(false)
  const [confirmingBatchClear, setConfirmingBatchClear] = useState(false)
  const [batchNotice, setBatchNotice] = useState<{
    severity: 'success' | 'warning' | 'error'
    text: string
  } | null>(null)

  const counts = useMemo(() => summarizeProjectMemoryCounts(projects), [projects])
  const filteredProjects = useMemo(
    () => filterMemoryProjects(projects, filter, query),
    [projects, filter, query]
  )
  const paginated = useMemo(
    () => paginateMemoryProjects(filteredProjects, page, DEFAULT_MEMORY_PAGE_SIZE),
    [filteredProjects, page]
  )

  const visibleSelectedIds = useMemo(() => {
    const visibleIds = new Set(filteredProjects.map((project) => project.id))
    return [...selectedIds].filter((id) => visibleIds.has(id))
  }, [filteredProjects, selectedIds])

  const allVisibleSelected =
    filteredProjects.length > 0 && visibleSelectedIds.length === filteredProjects.length
  const someVisibleSelected =
    visibleSelectedIds.length > 0 && visibleSelectedIds.length < filteredProjects.length

  const toggleProjectSelection = (projectId: string, checked: boolean): void => {
    setConfirmingBatchClear(false)
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (checked) next.add(projectId)
      else next.delete(projectId)
      return next
    })
  }

  const toggleSelectAllVisible = (checked: boolean): void => {
    setConfirmingBatchClear(false)
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const project of filteredProjects) {
        if (checked) next.add(project.id)
        else next.delete(project.id)
      }
      return next
    })
  }

  const applyBatchToggle = async (enabled: boolean): Promise<void> => {
    if (batchBusy || visibleSelectedIds.length === 0) return
    setBatchBusy(true)
    setConfirmingBatchClear(false)
    setBatchNotice(null)
    try {
      const updated = await window.api.updateProjectsMemoryBatch(visibleSelectedIds, { enabled })
      if (onProjectsUpdated) {
        onProjectsUpdated(updated)
      } else {
        for (const project of updated) onProjectUpdated(project)
      }
    } catch (failure) {
      setBatchNotice({ severity: 'error', text: errorMessage(failure) })
    } finally {
      setBatchBusy(false)
    }
  }

  const applyBatchClear = async (): Promise<void> => {
    if (batchBusy || visibleSelectedIds.length === 0) return
    setBatchBusy(true)
    setConfirmingBatchClear(false)
    setBatchNotice(null)
    try {
      const result = await window.api.clearProjectsMemoryBatch(visibleSelectedIds)
      if (result.failed.length > 0) {
        setBatchNotice({
          severity: 'warning',
          text: memoryUi.batchClearPartialError(result.cleared.length, result.failed.length)
        })
      } else {
        setBatchNotice({
          severity: 'success',
          text: memoryUi.batchClearedSuccess(result.cleared.length)
        })
      }
    } catch (failure) {
      setBatchNotice({ severity: 'error', text: errorMessage(failure) })
    } finally {
      setBatchBusy(false)
    }
  }

  const inspectedProject = useMemo(
    () =>
      inspectedProjectId
        ? (projects.find((project) => project.id === inspectedProjectId) ?? null)
        : null,
    [projects, inspectedProjectId]
  )

  const filterChips: ReadonlyArray<{ id: MemoryProjectFilter; label: string }> = [
    { id: 'all', label: memoryUi.filterAll(counts.total) },
    { id: 'enabled', label: memoryUi.filterEnabled(counts.enabled) },
    { id: 'disabled', label: memoryUi.filterDisabled(counts.disabled) },
    { id: 'local', label: memoryUi.filterLocal(counts.local) },
    { id: 'remote', label: memoryUi.filterRemote(counts.remote) }
  ]

  if (inspectedProject) {
    return (
      <ProjectMemoryDetailView
        key={inspectedProject.id}
        project={inspectedProject}
        settings={projectMemorySettings(inspectedProject)}
        globalPaused={!projectMemoryEnabled}
        onSettingsSaved={onProjectUpdated}
        onPromoteMemory={
          onPromoteMemory
            ? (prompt) => {
                onPromoteMemory(inspectedProject, prompt)
              }
            : undefined
        }
        onBack={() => setInspectedProjectId(null)}
      />
    )
  }

  return (
    <Stack spacing={2.5}>
      <Box>
        <Typography variant="h5">{memoryUi.memory}</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75, maxWidth: 760 }}>
          {memoryUi.withProjectMemoryEnabledPhiSummarizesCompletedProject}
        </Typography>
      </Box>

      {onUpdateAppSettings && (
        <Paper variant="outlined" sx={{ p: 2, borderRadius: 1 }}>
          <Stack spacing={1.5}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
              <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                {memoryUi.globalControlsTitle}
              </Typography>
              <Chip
                size="small"
                variant="outlined"
                label={memoryUi.enabledSummary(counts.enabled, counts.total)}
              />
            </Stack>

            <Box>
              <FormControlLabel
                sx={{ m: 0 }}
                control={
                  <Switch
                    checked={projectMemoryEnabled}
                    disabled={isSavingAppSettings}
                    onChange={(event) =>
                      onUpdateAppSettings({ projectMemoryEnabled: event.target.checked })
                    }
                  />
                }
                label={memoryUi.globalEnableMemory}
              />
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', pl: 6 }}>
                {memoryUi.globalEnableMemoryHint}
              </Typography>
            </Box>

            <Box>
              <FormControlLabel
                sx={{ m: 0 }}
                control={
                  <Switch
                    checked={defaultProjectMemoryEnabled}
                    disabled={isSavingAppSettings}
                    onChange={(event) =>
                      onUpdateAppSettings({ defaultProjectMemoryEnabled: event.target.checked })
                    }
                  />
                }
                label={memoryUi.defaultNewProjectMemory}
              />
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', pl: 6 }}>
                {memoryUi.defaultNewProjectMemoryHint}
              </Typography>
            </Box>

            {!projectMemoryEnabled && (
              <Alert severity="warning" variant="outlined" sx={{ borderRadius: 1 }}>
                {memoryUi.globalPausedBanner}
              </Alert>
            )}
          </Stack>
        </Paper>
      )}

      {projects.length > 0 && (
        <Stack spacing={1.25}>
          <Stack
            direction={{ xs: 'column', sm: 'row' }}
            spacing={1.25}
            sx={{ alignItems: { sm: 'center' } }}
          >
            <TextField
              size="small"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setPage(1)
              }}
              placeholder={memoryUi.searchProjectsPlaceholder}
              sx={{ flex: 1, minWidth: 220 }}
            />
            <Stack direction="row" spacing={0.75} sx={{ flexWrap: 'wrap', rowGap: 0.75 }}>
              {filterChips.map((chip) => (
                <Chip
                  key={chip.id}
                  size="small"
                  clickable
                  color={filter === chip.id ? 'primary' : 'default'}
                  variant={filter === chip.id ? 'filled' : 'outlined'}
                  label={chip.label}
                  onClick={() => {
                    setFilter(chip.id)
                    setPage(1)
                    setConfirmingBatchClear(false)
                  }}
                />
              ))}
            </Stack>
          </Stack>

          <Paper variant="outlined" sx={{ px: 2, py: 1, borderRadius: 1 }}>
            <Stack
              direction="row"
              spacing={1}
              sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 1 }}
            >
              <FormControlLabel
                sx={{ m: 0 }}
                control={
                  <Checkbox
                    size="small"
                    checked={allVisibleSelected}
                    indeterminate={someVisibleSelected}
                    disabled={batchBusy || filteredProjects.length === 0}
                    onChange={(_, checked) => toggleSelectAllVisible(checked)}
                    sx={{ p: 0.5, ml: -0.5 }}
                  />
                }
                label={
                  <Typography variant="body2">
                    {visibleSelectedIds.length > 0
                      ? memoryUi.selectedCount(visibleSelectedIds.length)
                      : memoryUi.selectAllVisible}
                  </Typography>
                }
              />

              <Box sx={{ flex: 1 }} />

              {confirmingBatchClear ? (
                <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                  <Typography variant="body2" color="error.main">
                    {memoryUi.batchClearConfirm(visibleSelectedIds.length)}
                  </Typography>
                  <Button
                    size="small"
                    disabled={batchBusy}
                    onClick={() => setConfirmingBatchClear(false)}
                  >
                    {memoryUi.cancel}
                  </Button>
                  <Button
                    size="small"
                    color="error"
                    variant="contained"
                    disabled={batchBusy}
                    onClick={() => void applyBatchClear()}
                  >
                    {memoryUi.confirmClear}
                  </Button>
                </Stack>
              ) : (
                <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                  <Button
                    size="small"
                    variant="outlined"
                    disabled={batchBusy || visibleSelectedIds.length === 0}
                    onClick={() => void applyBatchToggle(true)}
                  >
                    {memoryUi.batchEnable(visibleSelectedIds.length)}
                  </Button>
                  <Button
                    size="small"
                    variant="outlined"
                    disabled={batchBusy || visibleSelectedIds.length === 0}
                    onClick={() => void applyBatchToggle(false)}
                  >
                    {memoryUi.batchDisable(visibleSelectedIds.length)}
                  </Button>
                  <Button
                    size="small"
                    color="error"
                    variant="outlined"
                    disabled={batchBusy || visibleSelectedIds.length === 0}
                    onClick={() => setConfirmingBatchClear(true)}
                  >
                    {memoryUi.batchClear(visibleSelectedIds.length)}
                  </Button>
                </Stack>
              )}
            </Stack>
          </Paper>

          {batchNotice && (
            <Alert
              severity={batchNotice.severity}
              variant="outlined"
              onClose={() => setBatchNotice(null)}
              sx={{ borderRadius: 1 }}
            >
              {batchNotice.text}
            </Alert>
          )}
        </Stack>
      )}

      <Paper variant="outlined" sx={{ borderRadius: 1, overflow: 'hidden' }}>
        {projects.length === 0 ? (
          <Box sx={{ p: 3 }}>
            <Typography color="text.secondary">{memoryUi.noProjectsYet}</Typography>
          </Box>
        ) : filteredProjects.length === 0 ? (
          <Box sx={{ p: 3 }}>
            <Typography color="text.secondary">{memoryUi.noMatchingProjects}</Typography>
          </Box>
        ) : (
          <Stack divider={<Divider flexItem />}>
            {paginated.items.map((project) => (
              <ProjectMemoryCard
                key={project.id}
                project={project}
                settings={projectMemorySettings(project)}
                onInspect={(target) => setInspectedProjectId(target.id)}
                selected={selectedIds.has(project.id)}
                onToggleSelect={toggleProjectSelection}
                globalPaused={!projectMemoryEnabled}
                batchBusy={batchBusy}
                onSettingsSaved={onProjectUpdated}
              />
            ))}
          </Stack>
        )}
      </Paper>

      {paginated.total > 0 && paginated.pageCount > 1 && (
        <Stack
          direction="row"
          spacing={1.5}
          sx={{
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            rowGap: 1
          }}
        >
          <Typography variant="caption" color="text.secondary">
            {memoryUi.pageRangeSummary(paginated.startIndex, paginated.endIndex, paginated.total)}
          </Typography>
          <Pagination
            size="small"
            shape="rounded"
            count={paginated.pageCount}
            page={paginated.page}
            onChange={(_, nextPage) => setPage(nextPage)}
          />
        </Stack>
      )}
    </Stack>
  )
}
