import { useUiLanguage } from '../../../lib/i18n'
import { analysisCopy } from '../lib/analysisUiCopy'
import { memo, useCallback, useDeferredValue, useMemo, useState, type MouseEvent } from 'react'
import { Box, Button, Checkbox, InputBase, Menu, MenuItem, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { TbColumns3 } from 'react-icons/tb'
import { PhiIcons } from '../../../icons'
import { parseHtmlTable } from '../lib/notebookHtmlTable'
import { filterNotebookTableRows } from '../lib/notebookTableSearch'
import NotebookHtmlFrameOutput from './NotebookFrameOutput'

function csvEscape(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

function downloadCsv(headers: readonly string[], rows: readonly string[][]): void {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof Blob === 'undefined'
  ) {
    return
  }

  const csv = [headers, ...rows]
    .map((row) => row.map((value) => csvEscape(value ?? '')).join(','))
    .join('\n')
  const blobUrl = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = blobUrl
  link.download = 'notebook-table.csv'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
}

const INITIAL_TABLE_ROW_LIMIT = 200
const TABLE_ROW_LOAD_STEP = 300

const NotebookTableToolbar = memo(function NotebookTableToolbar({
  query,
  onQueryChange,
  onOpenColumns,
  onExport
}: {
  query: string
  onQueryChange: (nextQuery: string) => void
  onOpenColumns: (event: MouseEvent<HTMLButtonElement>) => void
  onExport: () => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Box
      sx={{
        alignItems: 'center',
        display: 'flex',
        gap: 1,
        minHeight: 42,
        px: 1,
        borderBottom: 1,
        borderColor: (theme) => alpha(theme.palette.text.primary, 0.08)
      }}
    >
      <Box sx={{ alignItems: 'center', display: 'flex', flex: 1, gap: 0.75, minWidth: 160 }}>
        <PhiIcons.action.search color="action" fontSize="small" />
        <InputBase
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder={analysisCopy.search}
          inputProps={{ 'aria-label': analysisCopy.searchTableRows }}
          sx={{
            flex: 1,
            minWidth: 0,
            fontSize: '0.82rem',
            color: 'text.primary',
            '& input::placeholder': { color: 'text.secondary', opacity: 0.85 }
          }}
        />
      </Box>
      <Button
        size="small"
        color="inherit"
        onClick={onOpenColumns}
        startIcon={<TbColumns3 size={15} />}
        sx={{ minWidth: 0, px: 1, color: 'text.secondary', textTransform: 'none' }}
      >
        {analysisCopy.columns}
      </Button>
      <Button
        size="small"
        color="inherit"
        onClick={onExport}
        startIcon={<PhiIcons.action.download fontSize="small" />}
        sx={{ minWidth: 0, px: 1, color: 'text.secondary', textTransform: 'none' }}
      >
        {analysisCopy.export}
      </Button>
    </Box>
  )
})

const NotebookTableGrid = memo(function NotebookTableGrid({
  headers,
  columnTypes,
  numericColumns,
  visibleColumnIndexes,
  renderedRows
}: {
  headers: readonly string[]
  columnTypes: readonly string[]
  numericColumns: readonly boolean[]
  visibleColumnIndexes: readonly number[]
  renderedRows: readonly string[][]
}): React.JSX.Element {
  return (
    <Box sx={{ maxHeight: 460, overflow: 'auto' }}>
      <Box
        component="table"
        sx={{
          width: '100%',
          borderCollapse: 'separate',
          borderSpacing: 0,
          tableLayout: 'fixed',
          fontFamily: 'var(--font-sans)',
          fontSize: '0.82rem',
          '& td': {
            p: '7px 10px',
            borderRight: '1px solid',
            borderBottom: '1px solid',
            borderColor: (theme) => alpha(theme.palette.text.primary, 0.08),
            color: 'text.primary',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            textAlign: 'left'
          },
          '& td[data-numeric="true"]': {
            textAlign: 'right',
            fontVariantNumeric: 'tabular-nums'
          },
          '& td:last-of-type': {
            borderRight: 0
          }
        }}
      >
        <Box component="thead">
          <Box component="tr">
            {visibleColumnIndexes.map((columnIndex) => (
              <Box
                key={columnIndex}
                component="th"
                sx={{
                  p: '9px 10px',
                  textAlign: 'left',
                  verticalAlign: 'bottom',
                  borderRight: 1,
                  borderBottom: 1,
                  borderColor: (theme) => alpha(theme.palette.text.primary, 0.08),
                  color: 'text.secondary',
                  fontWeight: 700,
                  bgcolor: (theme) => alpha(theme.palette.background.default, 0.72),
                  '&:last-of-type': { borderRight: 0 }
                }}
              >
                <Typography component="div" sx={{ fontSize: '0.82rem', fontWeight: 700 }}>
                  {headers[columnIndex]}
                </Typography>
                <Typography
                  component="div"
                  sx={{ mt: 0.25, fontSize: '0.72rem', color: 'text.secondary' }}
                >
                  {columnTypes[columnIndex]}
                </Typography>
              </Box>
            ))}
          </Box>
        </Box>
        <tbody>
          {renderedRows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {visibleColumnIndexes.map((columnIndex) => (
                <td
                  key={columnIndex}
                  data-numeric={numericColumns[columnIndex] ? 'true' : undefined}
                >
                  {row[columnIndex] ?? ''}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </Box>
    </Box>
  )
})

const NotebookHtmlTableOutput = memo(function NotebookHtmlTableOutput({
  html,
  notebookPath
}: {
  html: string
  notebookPath?: string | null
}): React.JSX.Element {
  useUiLanguage()
  const parsedTable = useMemo(() => parseHtmlTable(html), [html])
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const [rowLimitState, setRowLimitState] = useState<{ scope: string; limit: number }>({
    scope: '',
    limit: INITIAL_TABLE_ROW_LIMIT
  })
  const [columnsAnchor, setColumnsAnchor] = useState<HTMLElement | null>(null)
  const [hiddenColumns, setHiddenColumns] = useState<Set<number>>(() => new Set())
  const visibleColumnIndexes = useMemo(
    () =>
      parsedTable
        ? parsedTable.headers.map((_, index) => index).filter((index) => !hiddenColumns.has(index))
        : [],
    [hiddenColumns, parsedTable]
  )
  const normalizedQuery = deferredQuery.trim().toLowerCase()
  const filteredRows = useMemo(
    () => filterNotebookTableRows(parsedTable, normalizedQuery, visibleColumnIndexes),
    [normalizedQuery, parsedTable, visibleColumnIndexes]
  )
  const numericColumns = useMemo(
    () =>
      parsedTable
        ? parsedTable.columnTypes.map((type) => type === 'float64' || type === 'int64')
        : [],
    [parsedTable]
  )

  const openColumns = useCallback((event: MouseEvent<HTMLButtonElement>): void => {
    setColumnsAnchor(event.currentTarget)
  }, [])

  const handleExport = useCallback((): void => {
    if (!parsedTable) return
    downloadCsv(parsedTable.headers, filteredRows)
  }, [filteredRows, parsedTable])

  const limitScope = `${html.length}:${normalizedQuery}`
  const rowLimit =
    rowLimitState.scope === limitScope ? rowLimitState.limit : INITIAL_TABLE_ROW_LIMIT
  const renderedRows = useMemo(
    () => (filteredRows.length > rowLimit ? filteredRows.slice(0, rowLimit) : filteredRows),
    [filteredRows, rowLimit]
  )

  if (!parsedTable) {
    return <NotebookHtmlFrameOutput html={html} notebookPath={notebookPath} />
  }

  const table = parsedTable
  const remainingRows = Math.max(0, filteredRows.length - renderedRows.length)

  function toggleColumn(columnIndex: number): void {
    setHiddenColumns((current) => {
      const next = new Set(current)
      if (next.has(columnIndex)) {
        next.delete(columnIndex)
      } else if (next.size < table.headers.length - 1) {
        next.add(columnIndex)
      }
      return next
    })
  }

  return (
    <Box
      data-phi-notebook-output-kind="text/html"
      data-phi-notebook-output-table="true"
      sx={{
        border: 1,
        borderColor: (theme) => alpha(theme.palette.text.primary, 0.1),
        borderRadius: 1.25,
        overflow: 'hidden',
        bgcolor: 'background.paper'
      }}
    >
      <NotebookTableToolbar
        query={query}
        onQueryChange={setQuery}
        onOpenColumns={openColumns}
        onExport={handleExport}
      />
      <NotebookTableGrid
        headers={table.headers}
        columnTypes={table.columnTypes}
        numericColumns={numericColumns}
        visibleColumnIndexes={visibleColumnIndexes}
        renderedRows={renderedRows}
      />
      <Box
        sx={{
          alignItems: 'center',
          color: 'text.secondary',
          display: 'flex',
          fontSize: '0.75rem',
          gap: 1,
          justifyContent: 'space-between',
          minHeight: 34,
          px: 1
        }}
      >
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {analysisCopy.tableShape(filteredRows.length, visibleColumnIndexes.length)}
        </Typography>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          {remainingRows > 0 ? (
            <Button
              size="small"
              color="inherit"
              onClick={() =>
                setRowLimitState({
                  scope: limitScope,
                  limit: rowLimit + TABLE_ROW_LOAD_STEP
                })
              }
              sx={{ minWidth: 0, px: 0.75, py: 0.125, fontSize: '0.74rem', textTransform: 'none' }}
            >
              +{Math.min(remainingRows, TABLE_ROW_LOAD_STEP)}
            </Button>
          ) : null}
          <Typography variant="caption" sx={{ color: 'text.secondary', fontStyle: 'italic' }}>
            {analysisCopy.noSelection}
          </Typography>
        </Box>
      </Box>
      {columnsAnchor ? (
        <Menu anchorEl={columnsAnchor} open onClose={() => setColumnsAnchor(null)}>
          {table.headers.map((header, columnIndex) => (
            <MenuItem key={columnIndex} onClick={() => toggleColumn(columnIndex)} dense>
              <Checkbox
                size="small"
                checked={!hiddenColumns.has(columnIndex)}
                disabled={
                  !hiddenColumns.has(columnIndex) && hiddenColumns.size >= table.headers.length - 1
                }
              />
              {header}
            </MenuItem>
          ))}
        </Menu>
      ) : null}
    </Box>
  )
})

export default NotebookHtmlTableOutput
