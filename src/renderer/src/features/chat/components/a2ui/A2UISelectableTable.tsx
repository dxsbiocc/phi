import {
  Box,
  Checkbox,
  Chip,
  FormHelperText,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TableSortLabel,
  Typography
} from '@mui/material'
import type { SxProps, Theme } from '@mui/material/styles'
import type React from 'react'
import { memo, useMemo, useState } from 'react'
import type {
  A2UIDataValue,
  A2UISelectableTableNode,
  A2UITableCellValue,
  A2UITableColumn,
  A2UITableRow
} from '../../../../../../shared/a2uiTypes'
import { getUiLocale, useUiLanguage } from '../../../../lib/i18n'
import {
  formatA2UIFieldError,
  getCachedNodeAllowedSet,
  sanitizeAllowedA2UIStringList,
  sortA2UISelectableRows,
  type A2UIFieldError,
  type A2UITableSortState
} from '../../lib/a2uiModel'
import { chatCopy } from '../../lib/chatCopy'
import type { TableSortDirection } from '../../lib/uiBlocks'
import type { A2UIRenderMode } from './A2UIInputControls'

const TABLE_HEAD_HEIGHT = 36

function tableHeadColor(theme: Theme): string {
  return theme.palette.mode === 'dark' ? theme.palette.grey[800] : theme.palette.grey[100]
}

function buildTableSx(columnCount: number): SxProps<Theme> {
  return {
    minWidth: Math.max(240, columnCount * 105),
    borderCollapse: 'collapse',
    '& .MuiTableCell-head': {
      position: 'sticky',
      top: 0,
      zIndex: 2,
      height: TABLE_HEAD_HEIGHT,
      py: 0,
      boxSizing: 'border-box',
      bgcolor: tableHeadColor,
      borderBottom: '1px solid',
      borderBottomColor: 'divider'
    },
    '& .MuiTableBody-root .MuiTableRow-root:last-of-type .MuiTableCell-root': {
      borderBottom: 0
    }
  }
}

function displayCell(value: A2UITableCellValue | undefined): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}

function sortSelectableRows(
  rows: readonly A2UITableRow[],
  key: string,
  direction: TableSortDirection
): A2UITableRow[] {
  return sortA2UISelectableRows(rows, key, direction, getUiLocale())
}

function SelectableTableTitleBar({
  title,
  required,
  selectedCount,
  maxSelect
}: {
  title?: string
  required?: boolean
  selectedCount: number
  maxSelect?: number
}): React.JSX.Element {
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 1,
        mb: 0.5,
        flexWrap: 'wrap'
      }}
    >
      {title ? (
        <Typography variant="body2" sx={{ fontWeight: 700 }}>
          {title}
          {required ? ' *' : ''}
        </Typography>
      ) : (
        <span />
      )}
      <Chip
        size="small"
        variant="outlined"
        color={selectedCount > 0 ? 'primary' : 'default'}
        label={chatCopy.a2uiSelectedCountValue(selectedCount, maxSelect)}
      />
    </Box>
  )
}

function SelectableTableHeadRow({
  columns,
  canToggleAll,
  selectedCount,
  totalCount,
  sortKey,
  direction,
  onToggleAll,
  onSortBy
}: {
  columns: readonly A2UITableColumn[]
  canToggleAll: boolean
  selectedCount: number
  totalCount: number
  sortKey: string | null
  direction: TableSortDirection
  onToggleAll: () => void
  onSortBy: (key: string) => void
}): React.JSX.Element {
  return (
    <TableHead>
      <TableRow>
        <TableCell padding="checkbox" sx={{ width: 40, pl: 0.75 }}>
          {canToggleAll ? (
            <Checkbox
              size="small"
              indeterminate={selectedCount > 0 && selectedCount < totalCount}
              checked={totalCount > 0 && selectedCount === totalCount}
              onChange={onToggleAll}
              slotProps={{ input: { 'aria-label': chatCopy.a2uiSelectAllRows } }}
            />
          ) : null}
        </TableCell>
        {columns.map((column) => (
          <TableCell
            key={column.key}
            align={column.align ?? 'left'}
            sortDirection={sortKey === column.key ? direction : false}
            sx={{
              height: TABLE_HEAD_HEIGHT,
              py: 0,
              px: 1.25,
              fontWeight: 700,
              whiteSpace: 'nowrap'
            }}
          >
            <TableSortLabel
              active={sortKey === column.key}
              direction={sortKey === column.key ? direction : 'asc'}
              onClick={() => onSortBy(column.key)}
            >
              {column.label}
            </TableSortLabel>
          </TableCell>
        ))}
      </TableRow>
    </TableHead>
  )
}

function SelectableTableBodyRows({
  columns,
  rows,
  selectedSet,
  mode,
  reachedMax,
  singleSelect,
  onToggleRow
}: {
  columns: readonly A2UITableColumn[]
  rows: readonly A2UITableRow[]
  selectedSet: ReadonlySet<string>
  mode: A2UIRenderMode
  reachedMax: boolean
  singleSelect: boolean
  onToggleRow: (rowId: string) => void
}): React.JSX.Element {
  if (rows.length === 0) {
    return (
      <TableBody>
        <TableRow>
          <TableCell colSpan={columns.length + 1} sx={{ py: 2, textAlign: 'center' }}>
            <Typography variant="caption" color="text.secondary">
              {chatCopy.a2uiEmptyTable}
            </Typography>
          </TableCell>
        </TableRow>
      </TableBody>
    )
  }

  return (
    <TableBody>
      {rows.map((row) => {
        const checked = selectedSet.has(row.id)
        const disabled = mode === 'readonly' || (!checked && reachedMax && !singleSelect)
        return (
          <TableRow
            key={row.id}
            hover={mode === 'interactive' && !disabled}
            selected={checked}
            onClick={() => {
              if (!disabled) onToggleRow(row.id)
            }}
            sx={{ cursor: mode === 'interactive' && !disabled ? 'pointer' : 'default' }}
          >
            <TableCell padding="checkbox" sx={{ pl: 0.75 }}>
              <Checkbox
                size="small"
                checked={checked}
                disabled={disabled}
                onClick={(event) => event.stopPropagation()}
                onChange={() => onToggleRow(row.id)}
                slotProps={{ input: { 'aria-label': chatCopy.a2uiSelectRowValue(row.id) } }}
              />
            </TableCell>
            {columns.map((column) => (
              <TableCell
                key={column.key}
                align={column.align ?? 'left'}
                sx={{
                  py: 0.65,
                  px: 1.25,
                  maxWidth: 280,
                  whiteSpace: 'normal',
                  overflowWrap: 'anywhere'
                }}
              >
                {displayCell(row[column.key])}
              </TableCell>
            ))}
          </TableRow>
        )
      })}
    </TableBody>
  )
}

type TableControllerInput = {
  node: A2UISelectableTableNode
  tableKey: string
  value: unknown
  mode: A2UIRenderMode
  sortState?: A2UITableSortState
  onSortChange?: (tableKey: string, columnKey: string) => void
  onChange: (bindPath: string, value: A2UIDataValue) => void
}

function resolveEffectiveSortState(
  columns: readonly A2UITableColumn[],
  controlledSort: A2UITableSortState | undefined,
  localSort: A2UITableSortState,
  isControlled: boolean
): { sortKey: string | null; direction: TableSortDirection } {
  const source = isControlled ? controlledSort : localSort
  const rawKey = source?.key ?? null
  const sortKey = rawKey && columns.some((col) => col.key === rawKey) ? rawKey : null
  return { sortKey, direction: source?.direction ?? 'asc' }
}

function useSelectableTableController(input: TableControllerInput): {
  sortKey: string | null
  direction: TableSortDirection
  selectedIds: string[]
  selectedSet: ReadonlySet<string>
  sortedRows: readonly A2UITableRow[]
  reachedMax: boolean
  canToggleAll: boolean
  handleSortBy: (key: string) => void
  toggleRow: (rowId: string) => void
  toggleAll: () => void
} {
  const { node, tableKey, value, mode, sortState, onSortChange, onChange } = input
  const [localSort, setLocalSort] = useState<A2UITableSortState>({ key: null, direction: 'asc' })
  const isSortControlled = onSortChange !== undefined
  const { sortKey, direction } = resolveEffectiveSortState(
    node.columns,
    sortState,
    localSort,
    isSortControlled
  )
  const allowedRowSet = useMemo(() => getCachedNodeAllowedSet(node), [node])
  const selectedIds = useMemo(
    () => sanitizeAllowedA2UIStringList(value, allowedRowSet, node.maxSelect),
    [allowedRowSet, node.maxSelect, value]
  )
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const sortedRows = useMemo(
    () => (sortKey ? sortSelectableRows(node.rows, sortKey, direction) : node.rows),
    [direction, node.rows, sortKey]
  )
  const reachedMax = node.maxSelect !== undefined && selectedIds.length >= node.maxSelect
  const canToggleAll =
    mode === 'interactive' &&
    node.rows.length > 0 &&
    (node.maxSelect === undefined || node.maxSelect >= node.rows.length)
  const handleSortBy = (key: string): void => {
    if (isSortControlled) return onSortChange(tableKey, key)
    setLocalSort((prev) =>
      prev.key === key
        ? { key, direction: prev.direction === 'asc' ? 'desc' : 'asc' }
        : { key, direction: 'asc' }
    )
  }
  const toggleRow = (rowId: string): void => {
    if (mode === 'readonly') return
    if (selectedSet.has(rowId)) {
      return onChange(
        node.bindPath,
        selectedIds.filter((id) => id !== rowId)
      )
    }
    if (node.maxSelect === 1) return onChange(node.bindPath, [rowId])
    if (!reachedMax) onChange(node.bindPath, [...selectedIds, rowId])
  }
  const toggleAll = (): void => {
    if (!canToggleAll) return
    onChange(
      node.bindPath,
      selectedIds.length === node.rows.length ? [] : node.rows.map((row) => row.id)
    )
  }
  return {
    sortKey,
    direction,
    selectedIds,
    selectedSet,
    sortedRows,
    reachedMax,
    canToggleAll,
    handleSortBy,
    toggleRow,
    toggleAll
  }
}

function SelectableTablePaperSurface({
  node,
  ctrl,
  mode,
  hasError
}: {
  node: A2UISelectableTableNode
  ctrl: ReturnType<typeof useSelectableTableController>
  mode: A2UIRenderMode
  hasError: boolean
}): React.JSX.Element {
  return (
    <Paper
      variant="outlined"
      sx={(theme) => ({
        borderRadius: 1.5,
        overflow: 'hidden',
        borderColor: hasError ? 'error.main' : 'divider',
        backgroundImage: `linear-gradient(${tableHeadColor(theme)} ${TABLE_HEAD_HEIGHT - 1}px, ${theme.palette.divider} ${TABLE_HEAD_HEIGHT - 1}px ${TABLE_HEAD_HEIGHT}px, transparent ${TABLE_HEAD_HEIGHT}px)`,
        backgroundRepeat: 'no-repeat'
      })}
    >
      <TableContainer sx={{ maxHeight: 260, overflow: 'auto', bgcolor: 'transparent' }}>
        <Table
          size="small"
          aria-label={node.title ?? chatCopy.structuredDataTable}
          sx={buildTableSx(node.columns.length)}
        >
          <SelectableTableHeadRow
            columns={node.columns}
            canToggleAll={ctrl.canToggleAll}
            selectedCount={ctrl.selectedIds.length}
            totalCount={node.rows.length}
            sortKey={ctrl.sortKey}
            direction={ctrl.direction}
            onToggleAll={ctrl.toggleAll}
            onSortBy={ctrl.handleSortBy}
          />
          <SelectableTableBodyRows
            columns={node.columns}
            rows={ctrl.sortedRows}
            selectedSet={ctrl.selectedSet}
            mode={mode}
            reachedMax={ctrl.reachedMax}
            singleSelect={node.maxSelect === 1}
            onToggleRow={ctrl.toggleRow}
          />
        </Table>
      </TableContainer>
    </Paper>
  )
}

export const A2UISelectableTable = memo(function A2UISelectableTable({
  node,
  tableKey,
  value,
  mode,
  error,
  sortState,
  onSortChange,
  onChange
}: {
  node: A2UISelectableTableNode
  tableKey?: string
  value: unknown
  mode: A2UIRenderMode
  error?: A2UIFieldError
  sortState?: A2UITableSortState
  onSortChange?: (tableKey: string, columnKey: string) => void
  onChange: (bindPath: string, value: A2UIDataValue) => void
}): React.JSX.Element {
  useUiLanguage()
  const ctrl = useSelectableTableController({
    node,
    tableKey: tableKey ?? node.bindPath,
    value,
    mode,
    sortState,
    onSortChange,
    onChange
  })
  const errorText = formatA2UIFieldError(error)

  return (
    <Box>
      <SelectableTableTitleBar
        title={node.title}
        required={node.required}
        selectedCount={ctrl.selectedIds.length}
        maxSelect={node.maxSelect}
      />
      <SelectableTablePaperSurface
        node={node}
        ctrl={ctrl}
        mode={mode}
        hasError={Boolean(errorText)}
      />
      {errorText || node.helperText ? (
        <FormHelperText error={Boolean(errorText)} sx={{ mx: 0.5, mt: 0.35 }}>
          {errorText ?? node.helperText}
        </FormHelperText>
      ) : null}
    </Box>
  )
})
