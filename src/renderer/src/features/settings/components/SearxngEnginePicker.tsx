import { settingsUi } from '../lib/settingsUi'
import { showAppSnackbar } from '../../../lib/appSnackbar'
import { useUiLanguage } from '../../../lib/i18n'
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react'
import {
  Card,
  Chip,
  CircularProgress,
  FormControl,
  IconButton,
  InputAdornment,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  Switch,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TablePagination,
  TableRow,
  TableSortLabel,
  Tabs,
  TextField,
  Tooltip,
  Typography
} from '@mui/material'
import { GoSearch, GoSync } from 'react-icons/go'
import type { SearxngEngineOption } from '../../../../../shared/webSearchSettingsTypes'
import { formatUserFacingError } from '../../../lib/userFacingError'
import {
  isSearxngEngineUnavailable,
  listSearxngEnginePage,
  mergeSearxngEngines,
  SEARXNG_DEFAULT_ENGINES,
  type SearxngDisplayEngine,
  type SearxngSelectionFilter,
  type SearxngStatusFilter,
  toggleSearxngEngine
} from '../lib/searxngEngines'
import { TabLabel } from './TabCountBadge'

function engineNames(value: string): string[] {
  return value
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
}

const SearxngEngineRow = memo(function SearxngEngineRow({
  engine,
  checked,
  switchDisabled,
  onToggle
}: {
  engine: SearxngDisplayEngine
  checked: boolean
  switchDisabled: boolean
  onToggle: (name: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const unavailable = isSearxngEngineUnavailable(engine)
  const status =
    engine.available === false
      ? settingsUi.notProvidedByInstance
      : engine.inactive
        ? settingsUi.instanceSetupRequired
        : engine.enabled
          ? settingsUi.enabledByDefault
          : settingsUi.disabledByDefault
  return (
    <TableRow hover>
      <TableCell padding="checkbox">
        <Switch
          size="small"
          checked={checked}
          disabled={switchDisabled}
          onChange={() => onToggle(engine.name)}
          slotProps={{
            input: { 'aria-label': settingsUi.enableValueEngine(engine.name) }
          }}
        />
      </TableCell>
      <TableCell sx={{ fontWeight: 600 }}>{engine.name}</TableCell>
      <TableCell>
        {engine.shortcut && <Chip size="small" variant="outlined" label={engine.shortcut} />}
      </TableCell>
      <TableCell>
        <Chip
          size="small"
          label={status}
          color={unavailable ? 'default' : engine.enabled ? 'success' : 'warning'}
        />
      </TableCell>
    </TableRow>
  )
})

export const SearxngEnginePicker = memo(function SearxngEnginePicker({
  endpoint,
  engines,
  onChange,
  disabled = false,
  catalog,
  onConnectionChange
}: {
  endpoint: string
  engines: string
  onChange: (value: string) => void
  disabled?: boolean
  catalog?: SearxngEngineOption[]
  onConnectionChange?: (reachable: boolean) => void
}): React.JSX.Element {
  useUiLanguage()
  const [loaded, setLoaded] = useState<SearxngDisplayEngine[]>(
    catalog ? mergeSearxngEngines(catalog) : SEARXNG_DEFAULT_ENGINES
  )
  const [fromInstance, setFromInstance] = useState(Boolean(catalog))
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState('')
  const deferredFilter = useDeferredValue(filter)
  const [selectionFilter, setSelectionFilter] = useState<SearxngSelectionFilter>('all')
  const [statusFilter, setStatusFilter] = useState<SearxngStatusFilter>('all')
  const [page, setPage] = useState(0)
  const [rowsPerPage, setRowsPerPage] = useState(10)
  const [nameOrder, setNameOrder] = useState<'original' | 'asc' | 'desc'>('original')

  const catalogMeta = useMemo(() => {
    const enabledNames: string[] = []
    const availableEngines: SearxngDisplayEngine[] = []
    const reachableNames = new Set<string>()
    for (let i = 0; i < loaded.length; i += 1) {
      const engine = loaded[i]!
      if (engine.available !== false) reachableNames.add(engine.name)
      if (!isSearxngEngineUnavailable(engine)) {
        availableEngines.push(engine)
        if (engine.enabled) enabledNames.push(engine.name)
      }
    }
    return {
      enabledNames,
      availableEngines,
      reachableNames,
      unavailableCount: loaded.length - availableEngines.length
    }
  }, [loaded])

  const selected = useMemo(() => engineNames(engines), [engines])
  const effectiveSelected = selected.length ? selected : catalogMeta.enabledNames
  const selectedNames = useMemo(() => new Set(effectiveSelected), [effectiveSelected])
  const unknownNames = useMemo(
    () => (fromInstance ? selected.filter((name) => !catalogMeta.reachableNames.has(name)) : []),
    [catalogMeta.reachableNames, fromInstance, selected]
  )
  const selectedCount = useMemo(() => {
    let count = 0
    for (let i = 0; i < catalogMeta.availableEngines.length; i += 1) {
      if (selectedNames.has(catalogMeta.availableEngines[i]!.name)) count += 1
    }
    return count
  }, [catalogMeta.availableEngines, selectedNames])
  const unavailableCount = catalogMeta.unavailableCount
  const availableEngines = catalogMeta.availableEngines
  const result = useMemo(
    () =>
      listSearxngEnginePage(loaded, {
        query: deferredFilter,
        selection: selectionFilter,
        status: statusFilter,
        selectedNames,
        page,
        rowsPerPage,
        nameOrder
      }),
    [
      deferredFilter,
      loaded,
      nameOrder,
      page,
      rowsPerPage,
      selectedNames,
      selectionFilter,
      statusFilter
    ]
  )

  async function refresh(): Promise<void> {
    setLoading(true)
    try {
      setLoaded(mergeSearxngEngines(await window.api.listSearxngEngines()))
      setFromInstance(true)
      onConnectionChange?.(true)
    } catch (cause) {
      showAppSnackbar(
        `${settingsUi.unableToLoadInstanceEngines}${formatUserFacingError(cause)}`,
        'warning'
      )
      setLoaded(SEARXNG_DEFAULT_ENGINES)
      setFromInstance(false)
      onConnectionChange?.(false)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (catalog || !endpoint) return
    let active = true
    void window.api
      .listSearxngEngines()
      .then((result) => {
        if (active) {
          setLoaded(mergeSearxngEngines(result))
          setFromInstance(true)
          onConnectionChange?.(true)
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          showAppSnackbar(
            `${settingsUi.unableToLoadInstanceEngines}${formatUserFacingError(cause)}`,
            'warning'
          )
          setLoaded(SEARXNG_DEFAULT_ENGINES)
          setFromInstance(false)
          onConnectionChange?.(false)
        }
      })
    return () => {
      active = false
    }
  }, [catalog, endpoint, onConnectionChange])

  const toggle = useCallback(
    (name: string): void => {
      const next = toggleSearxngEngine(selected, catalogMeta.enabledNames, name)
      if (next !== null) onChange(next)
    },
    [catalogMeta.enabledNames, onChange, selected]
  )

  return (
    <Stack spacing={2}>
      <Card sx={{ borderRadius: 1.5 }}>
        <Tabs
          value={selectionFilter}
          onChange={(_, value: SearxngSelectionFilter) => {
            setSelectionFilter(value)
            setPage(0)
          }}
          variant="scrollable"
          scrollButtons="auto"
          aria-label={settingsUi.filterSearchEnginesBySelection}
          sx={{ px: 3, borderBottom: 1, borderColor: 'divider' }}
        >
          <Tab value="all" label={<TabLabel text={settingsUi.all} count={loaded.length} />} />
          <Tab
            value="selected"
            label={<TabLabel text={settingsUi.selected} count={selectedCount} tone="success" />}
          />
          <Tab
            value="unselected"
            label={
              <TabLabel
                text={settingsUi.notSelected}
                count={availableEngines.length - selectedCount}
                tone="warning"
              />
            }
          />
          <Tab
            value="unavailable"
            label={<TabLabel text={settingsUi.unavailable} count={unavailableCount} tone="error" />}
          />
        </Tabs>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={2}
          sx={{ px: 3, py: 2.5, borderBottom: 1, borderColor: 'divider', alignItems: 'center' }}
        >
          <FormControl size="small" sx={{ minWidth: 160 }}>
            <InputLabel id="searxng-status-filter-label">{settingsUi.defaultStatus}</InputLabel>
            <Select
              labelId="searxng-status-filter-label"
              label={settingsUi.defaultStatus}
              value={statusFilter}
              onChange={(event) => {
                setStatusFilter(event.target.value as SearxngStatusFilter)
                setPage(0)
              }}
            >
              <MenuItem value="all">{settingsUi.allStatuses}</MenuItem>
              <MenuItem value="default-on">{settingsUi.enabledByDefault}</MenuItem>
              <MenuItem value="default-off">{settingsUi.disabledByDefault}</MenuItem>
              <MenuItem value="admin-required">{settingsUi.instanceSetupRequired}</MenuItem>
              <MenuItem value="instance-missing" disabled={!fromInstance}>
                {settingsUi.notProvidedByInstance}
              </MenuItem>
            </Select>
          </FormControl>
          <TextField
            fullWidth
            size="small"
            placeholder={settingsUi.searchNameOrShortcut}
            value={filter}
            onChange={(event) => {
              setFilter(event.target.value)
              setPage(0)
            }}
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
          {Boolean(endpoint) && (
            <Tooltip title={settingsUi.refreshInstanceEngines}>
              <span>
                <IconButton
                  size="small"
                  aria-label={settingsUi.refreshInstanceEngines}
                  disabled={disabled || loading || Boolean(catalog)}
                  onClick={() => void refresh()}
                >
                  {loading ? <CircularProgress size={16} /> : <GoSync size={17} />}
                </IconButton>
              </span>
            </Tooltip>
          )}
        </Stack>
        <TableContainer>
          <Table
            size="small"
            sx={{
              minWidth: 570,
              '& th:first-of-type, & td:first-of-type': { pl: 3 },
              '& th:last-of-type, & td:last-of-type': { pr: 3 }
            }}
            aria-label={settingsUi.searXNGSearchEngines}
          >
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: 76 }}>{settingsUi.use}</TableCell>
                <TableCell>
                  <TableSortLabel
                    active={nameOrder !== 'original'}
                    direction={nameOrder === 'desc' ? 'desc' : 'asc'}
                    onClick={() => {
                      setNameOrder(nameOrder === 'asc' ? 'desc' : 'asc')
                      setPage(0)
                    }}
                  >
                    {settingsUi.searchEngine}
                  </TableSortLabel>
                </TableCell>
                <TableCell sx={{ width: 100 }}>{settingsUi.shortcut}</TableCell>
                <TableCell sx={{ width: 122 }}>{settingsUi.status}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {result.rows.map((engine) => {
                const checked = selectedNames.has(engine.name)
                const unavailable = isSearxngEngineUnavailable(engine)
                return (
                  <SearxngEngineRow
                    key={engine.name}
                    engine={engine}
                    checked={checked}
                    switchDisabled={Boolean(
                      disabled || unavailable || (checked && effectiveSelected.length === 1)
                    )}
                    onToggle={toggle}
                  />
                )
              })}
              {result.rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4} align="center" sx={{ py: 3, color: 'text.secondary' }}>
                    {settingsUi.noMatchingSearchEngines}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </TableContainer>
        <TablePagination
          component="div"
          count={result.total}
          page={result.page}
          onPageChange={(_, nextPage) => setPage(nextPage)}
          rowsPerPage={rowsPerPage}
          onRowsPerPageChange={(event) => {
            setRowsPerPage(Number(event.target.value))
            setPage(0)
          }}
          rowsPerPageOptions={[10, 20, 50]}
          labelRowsPerPage={settingsUi.perPage}
          labelDisplayedRows={({ from, to, count }) => `${from}–${to} / ${count}`}
          sx={{ '& .MuiTablePagination-toolbar': { pl: 3 } }}
        />
      </Card>
      {unknownNames.length > 0 && (
        <Typography variant="caption" color="warning.main">
          {settingsUi.enginesNotListedByTheInstance}
          {unknownNames.join('、')}
        </Typography>
      )}
    </Stack>
  )
})
