import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import {
  Button,
  Card,
  Checkbox,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  InputAdornment,
  Stack,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TablePagination,
  TableRow,
  Tabs,
  TextField,
  Typography
} from '@mui/material'
import { GoSearch } from 'react-icons/go'

import { formatUserFacingError } from '../../../lib/userFacingError'
import type {
  HomeSkillCandidate,
  HomeSkillSource,
  HomeSkillSourceStatus
} from '../../../../../shared/homeSkillImportTypes'
import { showAppSnackbar } from '../../../lib/appSnackbar'
import { useUiLanguage } from '../../../lib/i18n'
import {
  EXTERNAL_SKILL_SOURCE_ORDER,
  collectSelectedImportTargets,
  countSelectedKeys,
  externalSkillCandidateKey,
  filterExternalSkillCandidates,
  summarizeExternalSkillSourceCounts
} from '../lib/externalSkillsImportFilter'
import { settingsUi } from '../lib/settingsUi'
import { TabLabel } from './TabCountBadge'

const SETTINGS_DIALOG_MAX_HEIGHT = 'min(720px, calc(100vh - 96px))'
const ROWS_PER_PAGE_OPTIONS = [8, 16, 32]

function sourceLabel(source: HomeSkillSource): string {
  switch (source) {
    case 'agents':
      return settingsUi.externalSkillSourceAgents
    case 'claude':
      return settingsUi.externalSkillSourceClaude
    case 'codex':
      return settingsUi.externalSkillSourceCodex
    case 'cursor':
      return settingsUi.externalSkillSourceCursor
  }
}

const ExternalSkillsSourceTabs = memo(function ExternalSkillsSourceTabs({
  source,
  sourceCounts,
  onSelectSource
}: {
  source: HomeSkillSource
  sourceCounts: Readonly<Record<HomeSkillSource, number>>
  onSelectSource: (next: HomeSkillSource) => void
}): React.JSX.Element {
  return (
    <Tabs
      value={source}
      onChange={(_, value: HomeSkillSource) => onSelectSource(value)}
      variant="scrollable"
      scrollButtons="auto"
      aria-label={settingsUi.importExternalSkillsSourceTabs}
      sx={{ px: 2, borderBottom: 1, borderColor: 'divider', minHeight: 48 }}
    >
      {EXTERNAL_SKILL_SOURCE_ORDER.map((item) => (
        <Tab
          key={item}
          value={item}
          label={<TabLabel text={sourceLabel(item)} count={sourceCounts[item]} />}
        />
      ))}
    </Tabs>
  )
})

const ExternalSkillsSearchToolbar = memo(function ExternalSkillsSearchToolbar({
  query,
  disabled,
  canSelectAll,
  canClear,
  onQueryChange,
  onSelectAll,
  onClear
}: {
  query: string
  disabled: boolean
  canSelectAll: boolean
  canClear: boolean
  onQueryChange: (value: string) => void
  onSelectAll: () => void
  onClear: () => void
}): React.JSX.Element {
  return (
    <Stack
      direction={{ xs: 'column', sm: 'row' }}
      spacing={1.5}
      sx={{
        px: 2,
        py: 1.5,
        borderBottom: 1,
        borderColor: 'divider',
        alignItems: { sm: 'center' }
      }}
    >
      <TextField
        fullWidth
        size="small"
        value={query}
        disabled={disabled}
        placeholder={settingsUi.importExternalSkillsSearch}
        onChange={(event) => onQueryChange(event.target.value)}
        slotProps={{
          input: {
            startAdornment: (
              <InputAdornment position="start">
                <GoSearch size={17} />
              </InputAdornment>
            )
          }
        }}
      />
      <Stack direction="row" spacing={1} sx={{ flexShrink: 0 }}>
        <Button size="small" onClick={onSelectAll} disabled={disabled || !canSelectAll}>
          {settingsUi.importExternalSkillsSelectAll}
        </Button>
        <Button size="small" onClick={onClear} disabled={disabled || !canClear}>
          {settingsUi.importExternalSkillsClear}
        </Button>
      </Stack>
    </Stack>
  )
})

const ExternalSkillCandidateRow = memo(function ExternalSkillCandidateRow({
  candidate,
  isSelected,
  importing,
  onToggle
}: {
  candidate: HomeSkillCandidate
  isSelected: boolean
  importing: boolean
  onToggle: (candidate: HomeSkillCandidate, checked: boolean) => void
}): React.JSX.Element {
  return (
    <TableRow hover selected={isSelected}>
      <TableCell padding="checkbox">
        <Checkbox
          size="small"
          checked={candidate.installed || isSelected}
          disabled={candidate.installed || importing}
          onChange={(event) => onToggle(candidate, event.target.checked)}
          slotProps={{
            input: { 'aria-label': candidate.title }
          }}
        />
      </TableCell>
      <TableCell>
        <Typography variant="body2" sx={{ fontWeight: 600 }}>
          {candidate.title}
        </Typography>
        <Typography
          variant="caption"
          color="text.secondary"
          sx={{ fontFamily: 'var(--font-mono)' }}
        >
          {candidate.id}
        </Typography>
      </TableCell>
      <TableCell>
        <Typography
          variant="body2"
          color="text.secondary"
          sx={{
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden'
          }}
        >
          {candidate.summary || '—'}
        </Typography>
      </TableCell>
      <TableCell>
        <Chip
          size="small"
          color={candidate.installed ? 'default' : 'success'}
          label={
            candidate.installed
              ? settingsUi.importExternalSkillsInstalled
              : settingsUi.importExternalSkillsAvailable
          }
        />
      </TableCell>
    </TableRow>
  )
})

export const ExternalSkillsImportDialog = memo(function ExternalSkillsImportDialog({
  open,
  onClose
}: {
  open: boolean
  onClose: () => void
}): React.JSX.Element {
  useUiLanguage()
  const [loading, setLoading] = useState(false)
  const [importing, setImporting] = useState(false)
  const [query, setQuery] = useState('')
  const [source, setSource] = useState<HomeSkillSource>('agents')
  const [page, setPage] = useState(0)
  const [rowsPerPage, setRowsPerPage] = useState(8)
  const [candidates, setCandidates] = useState<HomeSkillCandidate[]>([])
  const [sources, setSources] = useState<HomeSkillSourceStatus[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const [openSeen, setOpenSeen] = useState(false)
  if (open !== openSeen) {
    setOpenSeen(open)
    if (open) {
      setLoading(true)
      setQuery('')
      setPage(0)
      setSelected(new Set())
    }
  }

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void window.api
      .listHomeSkillImportCandidates()
      .then((response) => {
        if (cancelled) return
        setCandidates(response.candidates)
        setSources(response.sources)
        const counts = summarizeExternalSkillSourceCounts(response.candidates, response.sources)
        const first = EXTERNAL_SKILL_SOURCE_ORDER.find((item) => counts[item] > 0)
        setSource(first ?? 'agents')
      })
      .catch((cause) => {
        if (cancelled) return
        showAppSnackbar(formatUserFacingError(cause), 'error')
        setCandidates([])
        setSources([])
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open])

  const sourceCounts = useMemo(
    () => summarizeExternalSkillSourceCounts(candidates, sources),
    [candidates, sources]
  )

  const { filtered, selectableKeys } = useMemo(
    () => filterExternalSkillCandidates(candidates, source, query),
    [candidates, query, source]
  )

  const pageRows = useMemo(() => {
    const start = page * rowsPerPage
    return filtered.slice(start, start + rowsPerPage)
  }, [filtered, page, rowsPerPage])

  const selectedInSource = useMemo(
    () => countSelectedKeys(selectableKeys, selected),
    [selectableKeys, selected]
  )

  const handleSelectSource = useCallback((next: HomeSkillSource) => {
    setSource(next)
    setPage(0)
  }, [])

  const handleQueryChange = useCallback((value: string) => {
    setQuery(value)
    setPage(0)
  }, [])

  const toggle = useCallback((candidate: HomeSkillCandidate, checked: boolean): void => {
    if (candidate.installed) return
    const key = externalSkillCandidateKey(candidate)
    setSelected((current) => {
      if (checked ? current.has(key) : !current.has(key)) return current
      const next = new Set(current)
      if (checked) next.add(key)
      else next.delete(key)
      return next
    })
  }, [])

  const selectKeys = useCallback((keys: readonly string[], checked: boolean): void => {
    if (keys.length === 0) return
    setSelected((current) => {
      const next = new Set(current)
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]!
        if (checked) next.add(key)
        else next.delete(key)
      }
      return next
    })
  }, [])

  const handleSelectAllInSource = useCallback(() => {
    selectKeys(selectableKeys, true)
  }, [selectKeys, selectableKeys])

  const handleClearInSource = useCallback(() => {
    selectKeys(selectableKeys, false)
  }, [selectKeys, selectableKeys])

  const confirmImport = async (): Promise<void> => {
    const selections = collectSelectedImportTargets(candidates, selected)
    if (selections.length === 0) {
      showAppSnackbar(settingsUi.importExternalSkillsNoneSelected, 'warning')
      return
    }
    setImporting(true)
    try {
      const response = await window.api.importHomeSkills(selections)
      const summary = settingsUi.importExternalSkillsDone(
        response.imported.length,
        response.skipped.length,
        response.errors.length
      )
      const details =
        response.errors.length > 0
          ? `\n${response.errors.map((item) => `${item.id}: ${item.message}`).join('\n')}`
          : ''
      showAppSnackbar(`${summary}${details}`, response.errors.length > 0 ? 'warning' : 'success')
      const refreshed = await window.api.listHomeSkillImportCandidates()
      setCandidates(refreshed.candidates)
      setSources(refreshed.sources)
      setSelected(new Set())
    } catch (cause) {
      showAppSnackbar(settingsUi.importExternalSkillsFailed(formatUserFacingError(cause)), 'error')
    } finally {
      setImporting(false)
    }
  }

  const busy = loading || importing

  return (
    <Dialog
      open={open}
      onClose={importing ? undefined : onClose}
      maxWidth={false}
      slotProps={{
        paper: {
          sx: {
            width: 'min(960px, calc(100vw - 120px))',
            height: 'min(640px, calc(100vh - 160px))',
            maxHeight: SETTINGS_DIALOG_MAX_HEIGHT,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden'
          }
        }
      }}
    >
      <DialogTitle sx={{ pb: 1.5 }}>{settingsUi.importExternalSkillsTitle}</DialogTitle>
      <DialogContent
        dividers
        sx={{
          p: 0,
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
          flex: 1
        }}
      >
        <Card
          elevation={0}
          sx={{
            border: 0,
            borderRadius: 0,
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
            flex: 1
          }}
        >
          <ExternalSkillsSourceTabs
            source={source}
            sourceCounts={sourceCounts}
            onSelectSource={handleSelectSource}
          />
          <ExternalSkillsSearchToolbar
            query={query}
            disabled={busy}
            canSelectAll={selectableKeys.length > 0}
            canClear={selectedInSource > 0}
            onQueryChange={handleQueryChange}
            onSelectAll={handleSelectAllInSource}
            onClear={handleClearInSource}
          />
          <TableContainer sx={{ flex: 1, minHeight: 0 }}>
            <Table
              size="small"
              stickyHeader
              aria-label={settingsUi.importExternalSkillsTitle}
              sx={{
                minWidth: 720,
                '& th:first-of-type, & td:first-of-type': { pl: 2 },
                '& th:last-of-type, & td:last-of-type': { pr: 2 }
              }}
            >
              <TableHead>
                <TableRow>
                  <TableCell padding="checkbox" sx={{ width: 56 }}>
                    <Checkbox
                      size="small"
                      indeterminate={
                        selectedInSource > 0 && selectedInSource < selectableKeys.length
                      }
                      checked={
                        selectableKeys.length > 0 && selectedInSource === selectableKeys.length
                      }
                      disabled={busy || selectableKeys.length === 0}
                      onChange={(event) => selectKeys(selectableKeys, event.target.checked)}
                      slotProps={{
                        input: { 'aria-label': settingsUi.importExternalSkillsSelectAll }
                      }}
                    />
                  </TableCell>
                  <TableCell sx={{ width: 200 }}>
                    {settingsUi.importExternalSkillsColumnSkill}
                  </TableCell>
                  <TableCell>{settingsUi.importExternalSkillsColumnSummary}</TableCell>
                  <TableCell sx={{ width: 100 }}>
                    {settingsUi.importExternalSkillsColumnStatus}
                  </TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {loading ? (
                  <TableRow>
                    <TableCell colSpan={4}>
                      <Typography variant="body2" color="text.secondary">
                        {settingsUi.loadingSettings}
                      </Typography>
                    </TableCell>
                  </TableRow>
                ) : null}
                {!loading && pageRows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4}>
                      <Typography variant="body2" color="text.secondary">
                        {settingsUi.importExternalSkillsEmpty}
                      </Typography>
                    </TableCell>
                  </TableRow>
                ) : null}
                {pageRows.map((candidate) => {
                  const key = externalSkillCandidateKey(candidate)
                  return (
                    <ExternalSkillCandidateRow
                      key={key}
                      candidate={candidate}
                      isSelected={selected.has(key)}
                      importing={importing}
                      onToggle={toggle}
                    />
                  )
                })}
              </TableBody>
            </Table>
          </TableContainer>
          <TablePagination
            component="div"
            count={filtered.length}
            page={page}
            onPageChange={(_, next) => setPage(next)}
            rowsPerPage={rowsPerPage}
            onRowsPerPageChange={(event) => {
              setRowsPerPage(Number.parseInt(event.target.value, 10))
              setPage(0)
            }}
            rowsPerPageOptions={ROWS_PER_PAGE_OPTIONS}
            labelRowsPerPage={settingsUi.perPage}
          />
        </Card>
      </DialogContent>
      <DialogActions sx={{ px: 2, py: 1.5 }}>
        <Button onClick={onClose} disabled={importing}>
          {settingsUi.close}
        </Button>
        <Button variant="contained" onClick={() => void confirmImport()} disabled={importing}>
          {importing
            ? settingsUi.importExternalSkillsImporting
            : settingsUi.importExternalSkillsConfirm}
        </Button>
      </DialogActions>
    </Dialog>
  )
})
