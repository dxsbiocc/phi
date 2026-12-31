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
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  A2UIDataValue,
  A2UISelectableTableNode,
  A2UITableCellValue,
  A2UITableColumn,
  A2UITableRow
} from '../../../../../../shared/a2uiTypes'
import { getUiLocale, useUiLanguage } from '../../../../lib/i18n'
import {
  tableCardSurfaceColor,
  tableHeadSurfaceColor,
  tableStickyHeadBackdropColor
} from '../../../../lib/tableSurface'
import {
  formatA2UIFieldError,
  getCachedNodeAllowedSet,
  sanitizeAllowedA2UIStringList,
  sortA2UISelectableRowsReadonly,
  type A2UIFieldError,
  type A2UITableSortState
} from '../../lib/a2uiModel'
import { chatCopy } from '../../lib/chatCopy'
import type { TableSortDirection } from '../../lib/uiBlocks'
import type { A2UIRenderMode } from './A2UIInputControls'

const TABLE_HEAD_HEIGHT = 40

const TITLE_BAR_SX = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 1.25,
  mb: 0.75,
  flexWrap: 'wrap'
} as const
const HEAD_CHECKBOX_CELL_SX = { width: 42, pl: 1 } as const
const HEAD_DATA_CELL_SX = {
  height: TABLE_HEAD_HEIGHT,
  py: 0,
  px: 1.5,
  fontWeight: 700,
  whiteSpace: 'nowrap'
} as const
const BODY_CHECKBOX_CELL_SX = { pl: 1 } as const
const BODY_DATA_CELL_SX = {
  py: 0.9,
  px: 1.5,
  maxWidth: 280,
  whiteSpace: 'normal',
  overflowWrap: 'anywhere'
} as const
const EMPTY_CELL_SX = { py: 2.5, textAlign: 'center' } as const
const TABLE_CONTAINER_SX = { maxHeight: 280, overflow: 'auto', bgcolor: 'transparent' } as const
const HELPER_TEXT_SX = { mx: 0.25, mt: 0.5, lineHeight: 1.4 } as const
const ROW_POINTER_SX = { cursor: 'pointer' } as const
const ROW_DEFAULT_SX = { cursor: 'default' } as const

const TABLE_SX_BY_COLUMNS = new Map<number, SxProps<Theme>>()

function getTableSx(columnCount: number): SxProps<Theme> {
  const cached = TABLE_SX_BY_COLUMNS.get(columnCount)
  if (cached) return cached
  const created: SxProps<Theme> = (theme) => ({
    minWidth: Math.max(240, columnCount * 105),
    borderCollapse: 'collapse',
    fontVariantNumeric: 'tabular-nums',
    '& .MuiTableCell-head': {
      position: 'sticky',
      top: 0,
      zIndex: 2,
      height: TABLE_HEAD_HEIGHT,
      py: 0,
      boxSizing: 'border-box',
      color: 'text.primary',
      bgcolor: tableStickyHeadBackdropColor(theme),
      backgroundImage: `linear-gradient(${tableHeadSurfaceColor(theme)}, ${tableHeadSurfaceColor(theme)})`,
      borderBottom: '1px solid',
      borderBottomColor: 'divider'
    },
    '& .MuiTableSortLabel-root': {
      color: 'inherit',
      '&:hover, &.Mui-active': { color: 'text.primary' }
    },
    '& .MuiTableBody-root .MuiTableCell-root': {
      borderBottom: '1px solid',
      borderBottomColor: 'divider'
    },
    '& .MuiTableBody-root .MuiTableRow-root:last-of-type .MuiTableCell-root': {
      borderBottom: 0
    }
  })
  TABLE_SX_BY_COLUMNS.set(columnCount, created)
  return created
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
): readonly A2UITableRow[] {
  return sortA2UISelectableRowsReadonly(rows, key, direction, getUiLocale())
}

const SelectableTableTitleBar = memo(function SelectableTableTitleBar({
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
    <Box sx={TITLE_BAR_SX}>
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
})

const SelectableTableHeadRow = memo(function SelectableTableHeadRow({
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
        <TableCell padding="checkbox" sx={HEAD_CHECKBOX_CELL_SX}>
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
            sx={HEAD_DATA_CELL_SX}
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
})

const SelectableTableDataRow = memo(function SelectableTableDataRow({
  row,
  columns,
  checked,
  disabled,
  interactive,
  onToggleRow
}: {
  row: A2UITableRow
  columns: readonly A2UITableColumn[]
  checked: boolean
  disabled: boolean
  interactive: boolean
  onToggleRow: (rowId: string) => void
}): React.JSX.Element {
  const canClick = interactive && !disabled
  return (
    <TableRow
      hover={canClick}
      selected={checked}
      onClick={() => {
        if (canClick) onToggleRow(row.id)
      }}
      sx={canClick ? ROW_POINTER_SX : ROW_DEFAULT_SX}
    >
      <TableCell padding="checkbox" sx={BODY_CHECKBOX_CELL_SX}>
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
        <TableCell key={column.key} align={column.align ?? 'left'} sx={BODY_DATA_CELL_SX}>
          {displayCell(row[column.key])}
        </TableCell>
      ))}
    </TableRow>
  )
})

const SelectableTableBodyRows = memo(function SelectableTableBodyRows({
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
          <TableCell colSpan={columns.length + 1} sx={EMPTY_CELL_SX}>
            <Typography variant="caption" color="text.secondary">
              {chatCopy.a2uiEmptyTable}
            </Typography>
          </TableCell>
        </TableRow>
      </TableBody>
    )
  }

  const interactive = mode === 'interactive'
  return (
    <TableBody>
      {rows.map((row) => {
        const checked = selectedSet.has(row.id)
        const disabled = !interactive || (!checked && reachedMax && !singleSelect)
        return (
          <SelectableTableDataRow
            key={row.id}
            row={row}
            columns={columns}
            checked={checked}
            disabled={disabled}
            interactive={interactive}
            onToggleRow={onToggleRow}
          />
        )
      })}
    </TableBody>
  )
})

type TableControllerInput = {
  node: A2UISelectableTableNode
  tableKey: string
  value: unknown
  mode: A2UIRenderMode
  sortState?: A2UITableSortState
  onSortChange?: (tableKey: string, columnKey: string) => void
  onChange: (bindPath: string, value: A2UIDataValue) => void
}

type TableLiveSnapshot = {
  node: A2UISelectableTableNode
  tableKey: string
  mode: A2UIRenderMode
  selectedIds: readonly string[]
  selectedSet: ReadonlySet<string>
  reachedMax: boolean
  canToggleAll: boolean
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

type TableActionHandlers = {
  handleSortBy: (key: string) => void
  toggleRow: (rowId: string) => void
  toggleAll: () => void
}

function useStableTableActions(
  latestRef: React.RefObject<TableLiveSnapshot>,
  setLocalSort: React.Dispatch<React.SetStateAction<A2UITableSortState>>
): TableActionHandlers {
  const handleSortBy = useCallback(
    (key: string): void => {
      const cur = latestRef.current
      if (cur.onSortChange) return cur.onSortChange(cur.tableKey, key)
      setLocalSort((prev) =>
        prev.key === key
          ? { key, direction: prev.direction === 'asc' ? 'desc' : 'asc' }
          : { key, direction: 'asc' }
      )
    },
    [latestRef, setLocalSort]
  )
  const toggleRow = useCallback(
    (rowId: string): void => {
      const cur = latestRef.current
      if (cur.mode === 'readonly') return
      if (cur.selectedSet.has(rowId)) {
        return cur.onChange(
          cur.node.bindPath,
          cur.selectedIds.filter((id) => id !== rowId)
        )
      }
      if (cur.node.maxSelect === 1) return cur.onChange(cur.node.bindPath, [rowId])
      if (!cur.reachedMax) cur.onChange(cur.node.bindPath, [...cur.selectedIds, rowId])
    },
    [latestRef]
  )
  const toggleAll = useCallback((): void => {
    const cur = latestRef.current
    if (!cur.canToggleAll) return
    cur.onChange(
      cur.node.bindPath,
      cur.selectedIds.length === cur.node.rows.length ? [] : cur.node.rows.map((row) => row.id)
    )
  }, [latestRef])
  return { handleSortBy, toggleRow, toggleAll }
}

type SelectableTableControllerResult = TableActionHandlers & {
  sortKey: string | null
  direction: TableSortDirection
  selectedIds: string[]
  selectedSet: ReadonlySet<string>
  sortedRows: readonly A2UITableRow[]
  reachedMax: boolean
  canToggleAll: boolean
}

function useSelectableTableController(
  input: TableControllerInput
): SelectableTableControllerResult {
  const { node, tableKey, value, mode, sortState, onSortChange, onChange } = input
  const [localSort, setLocalSort] = useState<A2UITableSortState>({ key: null, direction: 'asc' })
  const { sortKey, direction } = resolveEffectiveSortState(
    node.columns,
    sortState,
    localSort,
    onSortChange !== undefined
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

  const snapshot: TableLiveSnapshot = {
    node,
    tableKey,
    mode,
    selectedIds,
    selectedSet,
    reachedMax,
    canToggleAll,
    onSortChange,
    onChange
  }
  const latestRef = useRef<TableLiveSnapshot>(snapshot)
  useLayoutEffect(() => {
    latestRef.current = snapshot
  })

  const actions = useStableTableActions(latestRef, setLocalSort)
  return {
    sortKey,
    direction,
    selectedIds,
    selectedSet,
    sortedRows,
    reachedMax,
    canToggleAll,
    ...actions
  }
}

function buildTablePaperSx(borderColor: 'error.main' | 'divider'): SxProps<Theme> {
  return (theme) => ({
    borderRadius: 1.5,
    overflow: 'hidden',
    borderColor,
    bgcolor: tableCardSurfaceColor(theme),
    backgroundImage: `linear-gradient(${tableHeadSurfaceColor(theme)} ${TABLE_HEAD_HEIGHT - 1}px, ${theme.palette.divider} ${TABLE_HEAD_HEIGHT - 1}px ${TABLE_HEAD_HEIGHT}px, transparent ${TABLE_HEAD_HEIGHT}px)`,
    backgroundRepeat: 'no-repeat'
  })
}

const PAPER_DEFAULT_SX = buildTablePaperSx('divider')
const PAPER_ERROR_SX = buildTablePaperSx('error.main')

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
    <Paper variant="outlined" sx={hasError ? PAPER_ERROR_SX : PAPER_DEFAULT_SX}>
      <TableContainer sx={TABLE_CONTAINER_SX}>
        <Table
          size="small"
          aria-label={node.title ?? chatCopy.structuredDataTable}
          sx={getTableSx(node.columns.length)}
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
        <FormHelperText error={Boolean(errorText)} sx={HELPER_TEXT_SX}>
          {errorText ?? node.helperText}
        </FormHelperText>
      ) : null}
    </Box>
  )
})
