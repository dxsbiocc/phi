import { memo, useCallback, useDeferredValue, useMemo, useState } from 'react'
import {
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
import { formatUserFacingError } from '../../lib/userFacingError'
import { showAppSnackbar } from '../../lib/appSnackbar'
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
  type MemoryProjectFilter,
  type ProjectMemorySummaryCounts
} from './lib/projectMemoryFilter'
import { projectMemorySettings } from './lib/projectMemorySettings'

const EMPTY_SELECTED_IDS: readonly string[] = []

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

const MemoryGlobalControlsCard = memo(function MemoryGlobalControlsCard({
  enabledCount,
  totalCount,
  projectMemoryEnabled,
  defaultProjectMemoryEnabled,
  isSavingAppSettings,
  onUpdateAppSettings
}: {
  enabledCount: number
  totalCount: number
  projectMemoryEnabled: boolean
  defaultProjectMemoryEnabled: boolean
  isSavingAppSettings: boolean
  onUpdateAppSettings: (patch: PhiAppSettingsPatch) => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Paper variant="outlined" sx={{ p: 2, borderRadius: 1.5 }}>
      <Stack spacing={1.5}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            {memoryUi.globalControlsTitle}
          </Typography>
          <Chip
            size="small"
            variant="outlined"
            label={memoryUi.enabledSummary(enabledCount, totalCount)}
          />
        </Stack>

        <Box>
          <FormControlLabel
            sx={{ m: 0 }}
            control={
              <Switch
                checked={projectMemoryEnabled}
                disabled={isSavingAppSettings}
                onChange={(event) => {
                  const enabled = event.target.checked
                  onUpdateAppSettings({ projectMemoryEnabled: enabled })
                  if (!enabled) {
                    showAppSnackbar(memoryUi.globalPausedBanner, 'warning')
                  }
                }}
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
      </Stack>
    </Paper>
  )
})

const MemoryFilterToolbar = memo(function MemoryFilterToolbar({
  query,
  filter,
  counts,
  onQueryChange,
  onFilterChange
}: {
  query: string
  filter: MemoryProjectFilter
  counts: ProjectMemorySummaryCounts
  onQueryChange: (nextQuery: string) => void
  onFilterChange: (nextFilter: MemoryProjectFilter) => void
}): React.JSX.Element {
  useUiLanguage()
  const filterChips: ReadonlyArray<{ id: MemoryProjectFilter; label: string }> = [
    { id: 'all', label: memoryUi.filterAll(counts.total) },
    { id: 'enabled', label: memoryUi.filterEnabled(counts.enabled) },
    { id: 'disabled', label: memoryUi.filterDisabled(counts.disabled) },
    { id: 'local', label: memoryUi.filterLocal(counts.local) },
    { id: 'remote', label: memoryUi.filterRemote(counts.remote) }
  ]

  return (
    <Stack
      direction={{ xs: 'column', sm: 'row' }}
      spacing={1.25}
      sx={{ alignItems: { sm: 'center' } }}
    >
      <TextField
        size="small"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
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
            onClick={() => onFilterChange(chip.id)}
          />
        ))}
      </Stack>
    </Stack>
  )
})

const MemoryBatchActionsBar = memo(function MemoryBatchActionsBar({
  selectedCount,
  filteredCount,
  batchBusy,
  onToggleSelectAll,
  onBatchEnable,
  onBatchDisable,
  onBatchClear
}: {
  selectedCount: number
  filteredCount: number
  batchBusy: boolean
  onToggleSelectAll: (checked: boolean) => void
  onBatchEnable: () => void
  onBatchDisable: () => void
  onBatchClear: () => void
}): React.JSX.Element {
  useUiLanguage()
  const [confirmingBatchClear, setConfirmingBatchClear] = useState(false)
  const effectiveConfirming = confirmingBatchClear && selectedCount > 0
  const allVisibleSelected = filteredCount > 0 && selectedCount === filteredCount
  const someVisibleSelected = selectedCount > 0 && selectedCount < filteredCount

  return (
    <Paper variant="outlined" sx={{ px: 2, py: 1, borderRadius: 1.5 }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 1 }}>
        <FormControlLabel
          sx={{ m: 0 }}
          control={
            <Checkbox
              size="small"
              checked={allVisibleSelected}
              indeterminate={someVisibleSelected}
              disabled={batchBusy || filteredCount === 0}
              onChange={(_, checked) => {
                setConfirmingBatchClear(false)
                onToggleSelectAll(checked)
              }}
              sx={{ p: 0.5, ml: -0.5 }}
            />
          }
          label={
            <Typography variant="body2">
              {selectedCount > 0
                ? memoryUi.selectedCount(selectedCount)
                : memoryUi.selectAllVisible}
            </Typography>
          }
        />

        <Box sx={{ flex: 1 }} />

        {effectiveConfirming ? (
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <Typography variant="body2" color="error.main">
              {memoryUi.batchClearConfirm(selectedCount)}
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
              onClick={() => {
                setConfirmingBatchClear(false)
                onBatchClear()
              }}
            >
              {memoryUi.confirmClear}
            </Button>
          </Stack>
        ) : (
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <Button
              size="small"
              variant="outlined"
              disabled={batchBusy || selectedCount === 0}
              onClick={() => {
                setConfirmingBatchClear(false)
                onBatchEnable()
              }}
            >
              {memoryUi.batchEnable(selectedCount)}
            </Button>
            <Button
              size="small"
              variant="outlined"
              disabled={batchBusy || selectedCount === 0}
              onClick={() => {
                setConfirmingBatchClear(false)
                onBatchDisable()
              }}
            >
              {memoryUi.batchDisable(selectedCount)}
            </Button>
            <Button
              size="small"
              color="error"
              variant="outlined"
              disabled={batchBusy || selectedCount === 0}
              onClick={() => setConfirmingBatchClear(true)}
            >
              {memoryUi.batchClear(selectedCount)}
            </Button>
          </Stack>
        )}
      </Stack>
    </Paper>
  )
})

export const MemorySettingsPanel = memo(function MemorySettingsPanel({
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
  const deferredQuery = useDeferredValue(query)
  const [page, setPage] = useState(1)
  const [inspectedProjectId, setInspectedProjectId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [batchBusy, setBatchBusy] = useState(false)

  const counts = useMemo(() => summarizeProjectMemoryCounts(projects), [projects])
  const filteredProjects = useMemo(
    () => filterMemoryProjects(projects, filter, deferredQuery),
    [projects, filter, deferredQuery]
  )
  const paginated = useMemo(
    () => paginateMemoryProjects(filteredProjects, page, DEFAULT_MEMORY_PAGE_SIZE),
    [filteredProjects, page]
  )

  const visibleSelectedIds = useMemo(() => {
    if (selectedIds.size === 0 || filteredProjects.length === 0) return EMPTY_SELECTED_IDS
    const visibleIds = new Set(filteredProjects.map((project) => project.id))
    return [...selectedIds].filter((id) => visibleIds.has(id))
  }, [filteredProjects, selectedIds])

  const handleQueryChange = useCallback((nextQuery: string): void => {
    setQuery(nextQuery)
    setPage(1)
  }, [])

  const handleFilterChange = useCallback((nextFilter: MemoryProjectFilter): void => {
    setFilter(nextFilter)
    setPage(1)
  }, [])

  const toggleProjectSelection = useCallback((projectId: string, checked: boolean): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (checked) next.add(projectId)
      else next.delete(projectId)
      return next
    })
  }, [])

  const handleInspectProject = useCallback((target: Project): void => {
    setInspectedProjectId(target.id)
  }, [])

  const toggleSelectAllVisible = useCallback(
    (checked: boolean): void => {
      setSelectedIds((prev) => {
        const next = new Set(prev)
        for (const project of filteredProjects) {
          if (checked) next.add(project.id)
          else next.delete(project.id)
        }
        return next
      })
    },
    [filteredProjects]
  )

  const applyBatchToggle = useCallback(
    async (enabled: boolean): Promise<void> => {
      if (batchBusy || visibleSelectedIds.length === 0) return
      setBatchBusy(true)
      try {
        const updated = await window.api.updateProjectsMemoryBatch([...visibleSelectedIds], {
          enabled
        })
        if (onProjectsUpdated) {
          onProjectsUpdated(updated)
        } else {
          for (const project of updated) onProjectUpdated(project)
        }
      } catch (failure) {
        showAppSnackbar(formatUserFacingError(failure), 'error')
      } finally {
        setBatchBusy(false)
      }
    },
    [batchBusy, onProjectUpdated, onProjectsUpdated, visibleSelectedIds]
  )

  const handleBatchEnable = useCallback((): void => {
    void applyBatchToggle(true)
  }, [applyBatchToggle])

  const handleBatchDisable = useCallback((): void => {
    void applyBatchToggle(false)
  }, [applyBatchToggle])

  const handleBatchClear = useCallback((): void => {
    if (batchBusy || visibleSelectedIds.length === 0) return
    setBatchBusy(true)
    void window.api
      .clearProjectsMemoryBatch([...visibleSelectedIds])
      .then((result) => {
        if (result.failed.length > 0) {
          showAppSnackbar(
            memoryUi.batchClearPartialError(result.cleared.length, result.failed.length),
            'warning'
          )
        } else {
          showAppSnackbar(memoryUi.batchClearedSuccess(result.cleared.length), 'success')
        }
      })
      .catch((failure: unknown) => {
        showAppSnackbar(formatUserFacingError(failure), 'error')
      })
      .finally(() => {
        setBatchBusy(false)
      })
  }, [batchBusy, visibleSelectedIds])

  const inspectedProject = useMemo(
    () =>
      inspectedProjectId
        ? (projects.find((project) => project.id === inspectedProjectId) ?? null)
        : null,
    [projects, inspectedProjectId]
  )

  const handleBackFromInspect = useCallback((): void => {
    setInspectedProjectId(null)
  }, [])

  const handlePromoteInspected = useCallback(
    (prompt: string): void => {
      if (inspectedProject && onPromoteMemory) {
        onPromoteMemory(inspectedProject, prompt)
      }
    },
    [inspectedProject, onPromoteMemory]
  )

  if (inspectedProject) {
    return (
      <ProjectMemoryDetailView
        key={inspectedProject.id}
        project={inspectedProject}
        settings={projectMemorySettings(inspectedProject)}
        globalPaused={!projectMemoryEnabled}
        onSettingsSaved={onProjectUpdated}
        onPromoteMemory={onPromoteMemory ? handlePromoteInspected : undefined}
        onBack={handleBackFromInspect}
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
        <MemoryGlobalControlsCard
          enabledCount={counts.enabled}
          totalCount={counts.total}
          projectMemoryEnabled={projectMemoryEnabled}
          defaultProjectMemoryEnabled={defaultProjectMemoryEnabled}
          isSavingAppSettings={isSavingAppSettings}
          onUpdateAppSettings={onUpdateAppSettings}
        />
      )}

      {projects.length > 0 && (
        <Stack spacing={1.25}>
          <MemoryFilterToolbar
            query={query}
            filter={filter}
            counts={counts}
            onQueryChange={handleQueryChange}
            onFilterChange={handleFilterChange}
          />

          <MemoryBatchActionsBar
            key={`${filter}:${visibleSelectedIds.length === 0 ? 'empty' : 'selected'}`}
            selectedCount={visibleSelectedIds.length}
            filteredCount={filteredProjects.length}
            batchBusy={batchBusy}
            onToggleSelectAll={toggleSelectAllVisible}
            onBatchEnable={handleBatchEnable}
            onBatchDisable={handleBatchDisable}
            onBatchClear={handleBatchClear}
          />
        </Stack>
      )}

      <Paper variant="outlined" sx={{ borderRadius: 1.5, overflow: 'hidden' }}>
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
                onInspect={handleInspectProject}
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
})
